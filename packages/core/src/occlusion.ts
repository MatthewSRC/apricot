import { boxBlur } from "three/addons/tsl/display/boxBlur.js";
import { ao } from "three/addons/tsl/display/GTAONode.js";
import { ssgi } from "three/addons/tsl/display/SSGINode.js";
import { ssr } from "three/addons/tsl/display/SSRNode.js";
import {
  colorToDirection,
  diffuseColor,
  directionToColor,
  float,
  int,
  metalness,
  mix,
  mrt,
  normalView,
  output,
  pass,
  roughness,
  sample,
  uniform,
  unpackRGBToNormal,
  vec4,
  velocity,
} from "three/tsl";
import * as THREE from "three/webgpu";
import { hasMirror } from "./mirror";
import { whiteGains } from "./pathtrace";
import { temporalSmoothing } from "./temporal";

export interface OcclusionOptions {
  /** How far a surface darkens what is near it, in metres (default 0.3). */
  radius?: number;
  /** How dark the occlusion gets, 0 to 1 (default 0.9). */
  strength?: number;
  /** Resolution of the occlusion pass relative to the screen (default 0.5, a quarter of the pixels). */
  resolution?: number;
  /** Directions sampled around each point (default 16). Fewer is faster and noisier. */
  samples?: number;
  /**
   * Global illumination instead of occlusion alone: light bounced between surfaces on screen (a white
   * wall lit by the window lights the floor and the sofa next to it, a red floor tints the wall) plus
   * the darkening where they meet, from three's SSGI on one pass that also keeps each surface's base
   * colour; the bounce is added onto those colours, the occlusion applied, and TRAA smooths both over
   * frames. `strength` scales the occlusion as above. `true` or GlobalIlluminationOptions.
   */
  gi?: boolean | GlobalIlluminationOptions;
}

export interface GlobalIlluminationOptions {
  /** How much bounced light is added (default 1). */
  bounce?: number;
  /** Slices x steps per pixel: quality against speed (defaults 2 x 8, three's "medium" with temporal filtering). */
  slices?: number;
  steps?: number;
  /** How far light is gathered, in screen pixels at 1080 p (default 12). */
  radius?: number;
  /** Smooths over frames (default true): steadier and cleaner while walking. */
  temporal?: boolean;
  /**
   * The screen-space work (bounce, occlusion, reflections, temporal smoothing), default true. False for a
   * scene whose light is BAKED into light maps: only the camera-like metering stays, so walking is as cheap
   * as plain drawing (the full pipeline is slow on a high-density laptop screen).
   */
  screenSpace?: boolean;
  /**
   * Multisampling of the plain pass when `screenSpace` is false (default 4): without the screen-space path
   * there is no temporal antialiasing, so thin bars (a lattice screen) shimmer while walking.
   */
  samples?: number;
  /**
   * Screen-space reflections (default true): surfaces reflect what is on screen by their own roughness
   * and metalness - a wood floor the chair legs, tiles a window - not only the environment map.
   */
  reflections?: boolean;
  /**
   * Meters the picture like a camera while walking (default true), as a path-traced still does: the
   * median of the frame's linear light sets the exposure (towards `key`), its bright band the white
   * balance (`whiteBalance`, 0 to 1), both adapting gently so walking does not flicker.
   */
  autoExposure?: boolean;
  /** The median brightness auto exposure aims for, display-linear (default 0.25). */
  key?: number;
  /** White balance strength, 0 (off) to 1 (default 0.5). */
  whiteBalance?: number;
  /** A pinned meter: exposure + white-balance gains [e, r, g, b], no adapting (A/B stills at one exposure). */
  fixedMeter?: [number, number, number, number];
}

/** The meter's grade has changed when it has by more than this share: less is not seen. */
const SEEN = 0.002;

/** What the scene needs from a renderer to draw occlusion (three's WebGPURenderer). */
type OcclusionRenderer = THREE.WebGPURenderer;

type Contexts = { get: (target?: unknown, mrt?: unknown, depth?: number, camera?: unknown) => unknown };

type Pass = ReturnType<typeof pass> & { renderTarget: THREE.RenderTarget; options: { samples?: number } };

/** The samples of an antialiased pass are not kept (see SceneOcclusion.keepingSamples): nothing reads its depth. */
const dropSamples = (scenePass: Pass) => {
  scenePass.renderTarget.storeMultisampledColorBuffer = false;
  scenePass.renderTarget.storeMultisampledDepthBuffer = false;
};

/**
 * Ambient occlusion for a scene: soft darkening where surfaces meet or come
 * close, which makes a render look solid. A first pass draws everything with
 * one plain material for depth and normals. three's GTAO computes the
 * occlusion from them at reduced resolution. The result is blurred and
 * multiplied into the scene, which a second pass draws as usual with
 * antialiasing.
 */
export class SceneOcclusion {
  private readonly pipeline: THREE.RenderPipeline;
  // null in GI mode: one pass gives depth, normals and colour
  private readonly prePass: Pass | null;
  private readonly scenePass: Pass;
  // GI with its screen-space work: the scene pass draws into several targets (see compileAsync)
  private readonly manyTargets: boolean;
  private readonly occlusion: { dispose(): void };
  private readonly normals = new THREE.MeshNormalNodeMaterial();
  // Like the targets of three's reflectors, to compile for them.
  private readonly mirrored = {
    renderTarget: new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 0 }),
    options: { samples: 0 },
  };
  // While compileAsync points the renderer at a pass's target, the target frames should use instead.
  // Undefined when nothing is compiling.
  private compiling: THREE.RenderTarget | null | undefined;
  private reflections: { dispose(): void } | null = null;
  private smoothing: ReturnType<typeof temporalSmoothing> | null = null;
  // GI mode's camera-like metering (see measure)
  private meter: {
    quad: THREE.QuadMesh;
    target: THREE.RenderTarget;
    exposure: { value: number };
    gains: { value: THREE.Vector3 };
    key: number;
    whiteBalance: number;
    frames: number;
    busy: boolean;
    /** Frames stopped while a reading was on its way: the last frame is read after it (see rest). */
    due: boolean;
    first: boolean;
    last: number; // time of the last frame (ms)
    state: string; // "moving" | "settled": logged on every change, headless stills wait for "settled"
    fixed: boolean;
    view: THREE.Matrix4; // the camera at the last reading
  } | null = null;

  constructor(
    private readonly renderer: OcclusionRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
    { radius = 0.3, strength = 0.9, resolution = 0.5, samples = 16, gi }: OcclusionOptions = {},
    // asks for a frame (the metered exposure lands on the next one)
    private readonly invalidate: () => void = () => {},
  ) {
    this.manyTargets =
      Boolean(gi) && (gi === true || (gi as GlobalIlluminationOptions).screenSpace !== false);
    if (gi) {
      const g = gi === true ? {} : gi;
      if (g.screenSpace === false) {
        const scenePass = pass(scene, camera, { samples: g.samples ?? 4 }) as Pass;
        dropSamples(scenePass);
        const color = scenePass.getTextureNode();
        this.meter = g.autoExposure === false ? null : this.makeMeter(color, g);
        const graded = this.meter ? vec4(color.rgb.mul(meterGain(this.meter)), color.a) : color;
        this.pipeline = new THREE.RenderPipeline(renderer, graded as unknown as THREE.Node<"vec4">);
        this.prePass = null;
        this.scenePass = scenePass;
        this.occlusion = { dispose() {} };
        return;
      }
      // single-sampled: SSGI and TRAA read its depth as a plain texture, and TRAA does the antialiasing
      const scenePass = pass(scene, camera, { samples: 0 }) as Pass;
      // Four targets: WebGPU's default budget is 32 bytes a pixel and counts every RGBA target as 8, whatever
      // its precision (a fifth one fails). Metalness rides in the base colour's alpha, roughness in the
      // normal's.
      scenePass.setMRT(
        mrt({
          output,
          diffuseColor: vec4(diffuseColor.rgb, metalness),
          normal: vec4(directionToColor(normalView), roughness),
          velocity,
        }),
      );
      for (const name of ["diffuseColor", "normal"]) scenePass.getTexture(name).type = THREE.UnsignedByteType;
      const color = scenePass.getTextureNode("output");
      const base = scenePass.getTextureNode("diffuseColor");
      const depth = scenePass.getTextureNode("depth");
      const packed = scenePass.getTextureNode("normal");
      const normal = sample((uv) => colorToDirection(packed.sample(uv).rgb));
      const light = ssgi(color, depth, normal, camera as THREE.PerspectiveCamera);
      light.sliceCount.value = g.slices ?? 2;
      light.stepCount.value = g.steps ?? 8;
      light.radius.value = g.radius ?? 12;
      light.useTemporalFiltering = g.temporal !== false;
      const shade = mix(float(1), light.a, float(strength));
      const bounced = vec4(color.rgb.mul(shade).add(base.rgb.mul(light.rgb).mul(g.bounce ?? 1)), color.a);
      const reflected =
        g.reflections === false
          ? null
          : ssr(color, depth, normal, {
              metalnessNode: base.a,
              roughnessNode: packed.a,
              reflectNonMetals: true,
              diffuseNode: vec4(base.rgb, 1),
              camera,
            });
      // SSR's colour is already weighted (Fresnel, roughness) and its alpha is the hit DISTANCE, not a blend
      // weight: added, not blended (blending by that alpha smears black)
      const lit = reflected ? vec4(bounced.rgb.add(reflected.rgb), bounced.a) : bounced;
      this.meter = g.autoExposure === false ? null : this.makeMeter(lit, g);
      const graded = this.meter ? vec4(lit.rgb.mul(meterGain(this.meter)), lit.a) : lit;
      this.smoothing =
        g.temporal === false
          ? null
          : temporalSmoothing(graded, depth, scenePass.getTextureNode("velocity"), camera);
      const final = this.smoothing?.node ?? graded;
      this.pipeline = new THREE.RenderPipeline(renderer, final as unknown as THREE.Node<"vec4">);
      this.prePass = null;
      this.scenePass = scenePass;
      this.occlusion = light;
      this.reflections = reflected;
      return;
    }
    // Depth and normals only, with one unlit material for everything, so it needs few shaders.
    const prePass = pass(scene, camera, { samples: 0 }) as Pass;
    prePass.overrideMaterial = this.normals;
    prePass.transparent = false;
    const packed = prePass.getTextureNode();
    const normal = sample((uv) => unpackRGBToNormal(packed.sample(uv)));
    const occlusion = ao(prePass.getTextureNode("depth"), normal, camera);
    occlusion.resolutionScale = resolution;
    occlusion.radius.value = radius;
    occlusion.samples.value = samples;
    // Blurs away GTAO's 4×4 noise pattern. Temporal filtering does not suit frames drawn on demand.
    const smooth = boxBlur(occlusion.getTextureNode(), { size: int(2), separation: int(1) }).r;
    const shade = mix(float(1), smooth, float(strength));
    const scenePass = pass(scene, camera) as Pass;
    dropSamples(scenePass);
    const color = scenePass.getTextureNode();
    this.pipeline = new THREE.RenderPipeline(renderer, vec4(color.rgb.mul(shade), color.a));
    this.prePass = prePass;
    this.scenePass = scenePass;
    this.occlusion = occlusion;
  }

  /** Draws a frame with occlusion (instead of renderer.render). */
  render() {
    this.toScreen(() => this.keepingSamples(() => this.pipeline.render()));
    this.measure();
  }

  /**
   * The share of the full width and height the scene is drawn at (default 1), stretched to the screen after. Every
   * pass follows: a scene that costs too much per pixel is drawn in less time.
   */
  get scale() {
    return this.scenePass.getResolutionScale();
  }

  set scale(scale: number) {
    this.scenePass.setResolutionScale(scale);
    this.prePass?.setResolutionScale(scale);
    this.smoothing?.scaleTo(scale);
  }

  /**
   * Draws without keeping every sample of the antialiased picture: only the finished pixels leave the GPU. The
   * samples are eight times as much, 240 MB a frame on a laptop's screen, which a phone has neither the memory nor
   * the bandwidth for. Glass that shows what is behind it reads the picture halfway through, and then they are
   * needed: from the first time that happens on.
   */
  private keepingSamples(draw: () => void) {
    const { renderer } = this;
    const target = this.scenePass.renderTarget;
    if (target.storeMultisampledColorBuffer) return draw();
    const own = Object.hasOwn(renderer, "copyFramebufferToTexture");
    const copy = renderer.copyFramebufferToTexture;
    let needed = false;
    renderer.copyFramebufferToTexture = (...args) => {
      if (renderer.getRenderTarget() !== target) return copy.apply(renderer, args);
      // Not in this frame: there is nothing to go on from.
      needed = true;
    };
    try {
      draw();
    } finally {
      if (own) renderer.copyFramebufferToTexture = copy;
      else delete (renderer as { copyFramebufferToTexture?: unknown }).copyFramebufferToTexture;
    }
    if (!needed) return;
    target.storeMultisampledColorBuffer = true;
    target.storeMultisampledDepthBuffer = true;
    target.dispose();
    this.invalidate();
  }

  /**
   * Runs `draw` with the renderer pointed at the screen, even while
   * compileAsync has it pointed at a pass's target.
   */
  toScreen(draw: () => void) {
    const { compiling, renderer } = this;
    if (compiling === undefined) return draw();
    const target = renderer.getRenderTarget();
    renderer.setRenderTarget(compiling);
    try {
      draw();
    } finally {
      renderer.setRenderTarget(target);
    }
  }

  /**
   * Compiles shaders the way the occlusion draws them: plain normals for the
   * first pass's target and the scene's own materials for the second's.
   * Compiles the whole scene, or only `roots` lit by the scene's lights.
   * As with renderer.compileAsync, objects are collected synchronously, so
   * call it while they are set up. Shaders are built later, so each pass's
   * target stays set until it is done, and frames drawn meanwhile go through
   * toScreen.
   *
   * `change` runs just before objects are collected, and what it returns just after, for each pass: it can show
   * them as they will be drawn later, without a frame showing it.
   */
  async compileAsync(roots: readonly THREE.Object3D[] = [this.scene], change?: () => () => void) {
    const { scene, renderer } = this;
    // The first pass is drawn inside the occlusion node's draw, which is inside the pipeline's (depth 2).
    if (this.prePass)
      await this.compileInto(roots, this.prePass, 2, () => {
        const override = scene.overrideMaterial;
        const transparent = renderer.transparent;
        scene.overrideMaterial = this.normals;
        renderer.transparent = false;
        const restore = change?.();
        return () => {
          restore?.();
          scene.overrideMaterial = override;
          renderer.transparent = transparent;
        };
      });
    // GI mode: the scene pass draws into several targets (colour, base colour, normals, motion); compiling it here
    // without its MRT built pipelines with one output for four targets - invalid. Its first frame builds them.
    if (this.manyTargets) return;
    await this.compileInto(roots, this.scenePass, 1, change);
    // What a mirror shows is drawn again inside the scene's draw, into a plain picture of its own.
    if (hasMirror(scene)) await this.compileInto(roots, this.mirrored, 2, change);
  }

  /**
   * Compiles `roots` for `node`'s pass. `depth` is how deeply the pass's
   * draw is nested, the pipeline's own draw being 0. three keys render
   * contexts by that depth, so compiling at another depth would build
   * pipelines that are never used.
   */
  private async compileInto(
    roots: readonly THREE.Object3D[],
    node: { renderTarget: THREE.RenderTarget; options: { samples?: number } },
    depth: number,
    collect?: () => () => void,
  ) {
    const { renderer, scene, camera } = this;
    const target = node.renderTarget;
    // The formats the pass sets on its first frame, so the compiled shaders match.
    target.texture.type = renderer.getOutputBufferType();
    target.samples = node.options.samples ?? renderer.samples;
    const before = renderer.getRenderTarget();
    this.compiling = before;
    renderer.setRenderTarget(target);
    const contexts = (renderer as unknown as { _renderContexts?: Contexts })._renderContexts;
    const get = contexts?.get;
    const compile = (root: THREE.Object3D) => {
      const restore = collect?.();
      if (contexts && get)
        contexts.get = (target, mrt, _, eye) => get.call(contexts, target, mrt, depth, eye);
      try {
        return root === scene
          ? renderer.compileAsync(scene, camera)
          : renderer.compileAsync(root, camera, scene);
      } finally {
        if (contexts && get) contexts.get = get;
        restore?.();
      }
    };
    try {
      // One after another: three r187 keeps what it is compiling for in one place, and two at once lose it.
      for (const root of roots) await compile(root);
    } finally {
      renderer.setRenderTarget(before);
      this.compiling = undefined;
    }
  }

  // The camera-like meter: reads `light` (linear, before grading) at 64 x 36; its exposure and gains uniforms grade it.
  private makeMeter(light: THREE.Node, g: GlobalIlluminationOptions) {
    const f = g.fixedMeter;
    // "metered" first: a headless still knows to wait for a settled line (a reading that never came back would log
    // nothing, and the view passed as one without the meter)
    console.info("exposure: metered");
    if (f)
      console.info(
        `exposure: settled ${f[0].toFixed(4)} gains ${f
          .slice(1)
          .map((x) => x.toFixed(4))
          .join(",")} (fixed)`,
      );
    return {
      quad: new THREE.QuadMesh(new THREE.MeshBasicNodeMaterial({ colorNode: light as THREE.Node<"vec4"> })),
      target: new THREE.RenderTarget(64, 36, { type: THREE.FloatType, depthBuffer: false }),
      exposure: uniform(f ? f[0] : 1),
      gains: uniform(f ? new THREE.Vector3(f[1], f[2], f[3]) : new THREE.Vector3(1, 1, 1)),
      key: g.key ?? 0.25,
      whiteBalance: g.whiteBalance ?? 0.5,
      frames: 0,
      busy: false,
      due: false,
      first: true,
      last: 0,
      view: new THREE.Matrix4(),
      state: "",
      fixed: !!f,
    };
  }

  // Every 12th frame, and the first frame after a pause: the frame's linear light (before grading) drawn at
  // 64 x 36, read back, and the exposure and white balance moved a third of the way to what it asks for (the
  // first reading at once). A frame after a pause shows new content (a model or light map that finished loading):
  // without its own reading, one taken while the scene was still unlit (baked light, maps not yet in) set exposure
  // to its maximum and frames stopped before the next one (the picture came out white).
  private measure() {
    const m = this.meter;
    if (!m || m.fixed) return;
    const now = performance.now();
    const paused = now - m.last > 250;
    m.last = now;
    if (m.busy || (!paused && m.frames++ % 12 !== 0)) return;
    if (paused) m.frames = 1;
    this.read(m, paused);
  }

  /**
   * Call when frames stop: the last one is read, so that the picture that stays is metered as it is. Asks for more
   * frames only if that changes how it is shown. (Every reading used to ask for one, and the frames that linger after
   * it took the next: a scene with the meter never rested, and a phone drew 60 frames a second of a still room.)
   */
  rest() {
    const m = this.meter;
    if (!m || m.fixed) return;
    if (m.busy) m.due = true;
    else this.read(m, false);
  }

  private read(m: NonNullable<SceneOcclusion["meter"]>, paused: boolean) {
    // the camera stood still since the last reading: nothing to smooth, the new reading is new content (a light map
    // came in while frames ran - no pause), so it is taken whole
    const still = m.view.equals(this.camera.matrixWorld);
    m.view.copy(this.camera.matrixWorld);
    const { renderer } = this;
    const before = renderer.getRenderTarget();
    renderer.setRenderTarget(m.target);
    m.quad.render(renderer);
    renderer.setRenderTarget(before);
    m.busy = true;
    renderer
      .readRenderTargetPixelsAsync(m.target, 0, 0, 64, 36)
      .then((px) => {
        const v = px as Float32Array;
        const lum: number[] = [];
        for (let i = 0; i < v.length; i += 4) lum.push(0.2126 * v[i] + 0.7152 * v[i + 1] + 0.0722 * v[i + 2]);
        const median = [...lum].sort((a, b) => a - b)[lum.length >> 1] ?? 0;
        if (!(median > 1e-5)) return;
        const exposure = Math.min(16, Math.max(1 / 8, m.key / median));
        const gains = whiteGains(v, lum, m.whiteBalance);
        // only readings while the camera moves adapt gently (no flicker on a walk); the first, the first after a pause
        // and any with the camera at rest set the exposure at once: the first reading comes from the unlit scene,
        // many times too bright, and small steps back from it would show the first seconds blown out
        const a = m.first || paused || still ? 1 : 0.35;
        const moving = Math.abs(exposure - m.exposure.value) > 0.03 * m.exposure.value;
        const before = [m.exposure.value, ...m.gains.value.toArray()];
        m.exposure.value += (exposure - m.exposure.value) * a;
        m.gains.value.lerp(gains, a);
        const after = [m.exposure.value, ...m.gains.value.toArray()];
        const differs = after.some((v, i) => Math.abs(v - before[i]) > SEEN * before[i]);
        m.first = false;
        // still adapting: measure again on the very next frame and ask for it - frames stop once the camera
        // rests, and a reading taken mid-flight must not stay (the picture would stay over-exposed)
        if (moving) m.frames = 0;
        // headless stills wait for "settled": one taken mid-adaptation comes out too bright or too dark
        const state = moving ? "moving" : "settled";
        if (state !== m.state) {
          m.state = state;
          const gn = m.gains.value;
          console.info(
            moving
              ? "exposure: moving"
              : `exposure: settled ${m.exposure.value.toFixed(4)} gains ${[gn.x, gn.y, gn.z].map((x) => x.toFixed(4)).join(",")}`,
          );
        }
        if (differs) this.invalidate();
      })
      .catch(() => {})
      .finally(() => {
        m.busy = false;
        if (!m.due) return;
        m.due = false;
        // Read as it is, without a new frame: the frames that linger after one end in the middle of a reading again
        // where readings take long, and the scene never rested.
        this.read(m, false);
      });
  }

  dispose() {
    if (this.meter) this.meter.due = false;
    this.meter?.target.dispose();
    (this.meter?.quad.material as THREE.Material | undefined)?.dispose();
    this.pipeline.dispose();
    this.occlusion.dispose();
    this.reflections?.dispose();
    this.smoothing?.node.dispose();
    this.prePass?.dispose();
    this.scenePass.dispose();
    this.mirrored.renderTarget.dispose();
    this.normals.dispose();
  }
}

// The meter's grade as a node: white-balance gains times exposure (its uniforms carry plain values for the readback).
const meterGain = (m: { exposure: { value: number }; gains: { value: THREE.Vector3 } }) =>
  (m.gains as unknown as THREE.Node<"vec3">).mul(m.exposure as unknown as THREE.Node<"float">);

/** Whether `renderer` can draw occlusion (three's WebGPURenderer, not a test double). */
export const canOcclude = (renderer: unknown): renderer is OcclusionRenderer =>
  (renderer as { isWebGPURenderer?: boolean } | null)?.isWebGPURenderer === true;
