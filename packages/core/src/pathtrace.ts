import { texture, uniform, vec4 } from "three/tsl";
import * as THREE from "three/webgpu";

export interface PathTraceOptions {
  /** How long the camera and scene must stay still before tracing starts, in ms (default 350). */
  delay?: number;
  /** Samples per pixel; the denoiser runs and tracing stops once every pixel has them (default 64). */
  samples?: number;
  /** Light bounces per path (default 6). More reaches deeper into rooms, slower. */
  bounces?: number;
  /**
   * URL of Open Image Denoise weights for the guided model ("rt_hdr_alb_nrm.tza" from the
   * oidn-weights repository). Without it the image stays grainy until enough samples land.
   */
  denoiser?: string;
  /** Resolution of the traced image relative to the canvas (default 1). */
  scale?: number;
  /**
   * Lights that exist only while tracing, such as an area light in each window: the real-time
   * renderer fakes them with other lights.
   */
  lights?: THREE.Object3D[];
  /** The environment that lights the scene while tracing, such as a bright sky seen through windows. */
  environment?: THREE.Texture | null;
  /**
   * The background while tracing (default: the scene's own). A bright sky as background also shows
   * through every small gap in a model, as glowing seams; light it with `environment` instead.
   */
  background?: THREE.Scene["background"];
  /**
   * Exposes each still like a photographer (default true): after a few samples the traced image's
   * median brightness is measured and the exposure set so it lands at `key`.
   */
  autoExposure?: boolean;
  /** The median brightness auto exposure aims for, display-linear (default 0.25, a bright listing photo). */
  key?: number;
  /**
   * White balance of the finished still, 0 (off) to 1 (default 0.5): the colour of its bright, unclipped
   * areas (white walls and ceilings in a room) is pulled towards neutral, as a photographer would, so a
   * warm sun or a red floor's bounce does not tint everything. Below 1 some warmth stays, as in listing photos.
   */
  whiteBalance?: number;
  /**
   * Traces every surface from both sides (default false: as real time draws them). For models whose
   * faces point the wrong way; it also shows faces real time hides, such as a door leaf seen from behind.
   */
  doubleSided?: boolean;
  /** Multiplies every emissive material while tracing (lamps switched on). Default 1. */
  emissive?: number;
}

/** What a still frame needs from the renderer: three's WebGPU backend (the tracer runs compute shaders). */
export const canPathTrace = (renderer: unknown): renderer is THREE.WebGPURenderer =>
  (renderer as { isWebGPURenderer?: boolean } | null)?.isWebGPURenderer === true &&
  (renderer as { backend?: { isWebGPUBackend?: boolean } }).backend?.isWebGPUBackend === true;

// three-gpu-pathtracer's WebGPUPathTracer, typed as far as it is used here.
interface Tracer {
  maxSamples: number;
  maxBounces: number;
  renderScale: number;
  clampIndirect: number;
  complete: boolean;
  setScene(scene: THREE.Scene, camera: THREE.Camera): void;
  setDenoiser(denoiser: unknown): void;
  updateCamera(): void;
  updateEnvironment(): void;
  updateLights(): void;
  renderSample(): void;
  renderToCanvas: boolean;
  reset(): void;
  dispose(): void;
  addEventListener(type: string, listener: () => void): void;
}

/**
 * Path traces a still view: while the camera moves the scene draws in real time; once camera and
 * scene have kept still for `delay`, three-gpu-pathtracer accumulates samples of the same scene into
 * the canvas (bounced light, soft shadows, colour bleeding, as an offline renderer), runs the
 * denoiser and stops. Any change goes back to real time. Objects whose `userData.realtimeOnly` is
 * true (light beams, glowing window panes: real-time stand-ins for light) are hidden while tracing.
 */
export class ScenePathTracer {
  private tracer: Tracer | null = null;
  private loading: Promise<void> | null = null;
  private failed = false;
  private cameraKey = "";
  private sceneKey = "";
  private builtKey = "";
  private stillSince = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private tracing = false;
  // What entering changed, to undo on leaving.
  private hidden: THREE.Object3D[] = [];
  private emissive = new Map<THREE.Material & { emissiveIntensity: number }, number>();
  private sides = new Map<THREE.Material, THREE.Side>();
  private saved: { environment: THREE.Texture | null; background: THREE.Scene["background"] } | null = null;
  // Auto exposure: the renderer's own exposure, the still's factor once metered, reads tried.
  private baseExposure = 1;
  private metered: number | null = null;
  private metering = false;
  private tries = 0;
  private readonly gains = uniform(new THREE.Vector3(1, 1, 1));
  private presentQuad: THREE.QuadMesh | null = null;
  private presentImage: ReturnType<typeof texture> | null = null;
  private denoiser: { texture?: THREE.Texture | null } | null = null;
  // A plain background colour for the tracer (see backdropFor).
  private backdrop: THREE.DataTexture | null = null;
  private readonly meterTarget = new THREE.RenderTarget(64, 36, {
    type: THREE.FloatType,
    depthBuffer: false,
  });
  private meterQuad: THREE.QuadMesh | null = null;
  private meterImage: ReturnType<typeof texture> | null = null;
  private visit = 0;

  constructor(
    private readonly renderer: THREE.WebGPURenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    private readonly options: PathTraceOptions,
    private readonly invalidate: () => void,
  ) {}

  /** Whether the tracer is drawing the current view. */
  get active() {
    return this.tracing;
  }

  /**
   * Called before each frame. Returns true when this frame is the tracer's: it has drawn into the
   * canvas, and the real-time render must be skipped.
   */
  frame(now: number): boolean {
    if (this.failed) return false;
    const cameraKey = keyOfCamera(this.camera);
    const sceneKey = keyOfScene(this.scene, this.options.lights);
    if (cameraKey !== this.cameraKey || sceneKey !== this.sceneKey) {
      this.cameraKey = cameraKey;
      this.sceneKey = sceneKey;
      this.stillSince = now;
      this.leave();
    }
    if (!this.tracing) {
      const wait = (this.options.delay ?? 350) - (now - this.stillSince);
      if (wait > 0) {
        this.wake(wait);
        return false;
      }
      if (!this.tracer) {
        this.load();
        return false;
      }
      this.enter();
    }
    const tracer = this.tracer as Tracer;
    const auto = this.options.autoExposure !== false;
    // Samples accumulate off screen while the canvas keeps the last real-time frame (no grain, no
    // exposure jump); the denoised, metered still then replaces it at once.
    const ready = tracer.complete && (!auto || this.metered !== null || this.tries >= 3);
    // Set each frame: a shared renderer gets the scene's exposure back at the start of every frame.
    if (this.metered !== null) this.renderer.toneMappingExposure = this.baseExposure * this.metered;
    const still = ready ? this.finalImage(tracer) : null;
    if (still) {
      this.present(still);
      return true;
    }
    tracer.renderToCanvas = ready;
    this.guarded(() => tracer.renderSample());
    if (!tracer.complete) this.invalidate();
    else if (!ready && !this.metering) this.meter(tracer);
    return true;
  }

  // The tracer's work inside a WebGPU error scope: on a device it does not fit (a limit it exceeds, out of
  // memory), the first error stops tracing for the session, said once, and the scene goes on in real time -
  // otherwise every later compute submit fails again ("invalid due to a previous error").
  private guarded(work: () => void) {
    const device = (this.renderer.backend as unknown as { device?: GPUDevice } | undefined)?.device;
    if (!device) return work();
    device.pushErrorScope("out-of-memory");
    device.pushErrorScope("validation");
    try {
      work();
    } finally {
      for (let i = 0; i < 2; i++)
        device
          .popErrorScope()
          .then((error) => error && this.fail(error.message))
          .catch(() => {});
    }
  }

  private fail(message: string) {
    if (this.failed) return;
    this.failed = true;
    console.warn(`[apricot] path tracing stopped on this device, real time continues: ${message}`);
    this.leave();
    this.invalidate();
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.leave();
    this.tracer?.dispose();
    this.tracer = null;
    this.meterTarget.dispose();
    this.backdrop?.dispose();
    (this.presentQuad?.material as THREE.Material | undefined)?.dispose();
    (this.meterQuad?.material as THREE.Material | undefined)?.dispose();
  }

  private wake(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.invalidate();
    }, ms + 5);
  }

  // The tracer and the denoiser are loaded on first use, so scenes that never trace never download them.
  private load() {
    this.loading ??= (async () => {
      try {
        const { WebGPUPathTracer, OIDNDenoiser } = await import("three-gpu-pathtracer/webgpu");
        const tracer = new WebGPUPathTracer(this.renderer) as unknown as Tracer;
        tracer.maxSamples = this.options.samples ?? 64;
        tracer.maxBounces = this.options.bounces ?? 6;
        tracer.renderScale = this.options.scale ?? 1;
        tracer.clampIndirect = 4;
        if (this.options.denoiser) {
          const { initUNetFromURL } = await import("oidn-webgpu");
          this.denoiser = new OIDNDenoiser({ initUNetFromURL, auxWeightsUrl: this.options.denoiser }) as {
            texture?: THREE.Texture | null;
          };
          tracer.setDenoiser(this.denoiser);
        }
        tracer.addEventListener("complete", () => this.invalidate());
        this.tracer = tracer;
      } catch (error) {
        this.failed = true;
        console.warn("[apricot] path tracing unavailable:", error);
      }
      this.invalidate();
    })();
  }

  // What the canvas will show: the denoised image when there is one, else the accumulated one.
  private finalImage(tracer: Tracer) {
    return this.denoiser?.texture ?? (tracer as unknown as { target?: THREE.Texture | null }).target ?? null;
  }

  // Draws the finished still with the white balance (the tracer's own blit has no colour correction).
  private present(image: THREE.Texture) {
    if (!this.presentQuad) {
      this.presentImage = texture(image);
      const color = vec4((this.presentImage as unknown as THREE.Node<"vec4">).rgb.mul(this.gains), 1);
      this.presentQuad = new THREE.QuadMesh(
        new THREE.MeshBasicNodeMaterial({ colorNode: color as unknown as THREE.Node<"vec4"> }),
      );
    } else if (this.presentImage) this.presentImage.value = image;
    this.presentQuad.render(this.renderer);
  }

  // Meters the finished still like a camera: the accumulated (linear) image drawn into a 64 x 36
  // float target, read back, its median brightness against `key` and its white against neutral.
  private meter(tracer: Tracer) {
    const image = this.finalImage(tracer);
    if (!image) {
      this.tries = 3;
      return;
    }
    if (!this.meterQuad) {
      this.meterImage = texture(image);
      this.meterQuad = new THREE.QuadMesh(
        new THREE.MeshBasicNodeMaterial({ colorNode: this.meterImage as unknown as THREE.Node<"vec4"> }),
      );
    } else if (this.meterImage) this.meterImage.value = image;
    const { renderer } = this;
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(this.meterTarget);
    this.meterQuad.render(renderer);
    renderer.setRenderTarget(previous);
    this.metering = true;
    const visit = this.visit;
    renderer
      .readRenderTargetPixelsAsync(this.meterTarget, 0, 0, 64, 36)
      .then((px) => {
        if (visit !== this.visit || !this.tracing) return;
        const v = px as Float32Array;
        const lum: number[] = [];
        for (let i = 0; i < v.length; i += 4) lum.push(0.2126 * v[i] + 0.7152 * v[i + 1] + 0.0722 * v[i + 2]);
        lum.sort((x, y) => x - y);
        const median = lum[lum.length >> 1];
        // an image not written yet reads black: measured again next frame (three tries, then shown as is)
        this.tries++;
        if (median > 1e-5) this.metered = Math.min(16, Math.max(1 / 8, (this.options.key ?? 0.25) / median));
        this.gains.value.copy(whiteGains(v, lum, this.options.whiteBalance ?? 0.5));
        this.invalidate();
      })
      .catch((error) => {
        console.warn("[apricot] path tracing: auto exposure failed", error);
        this.tries = 3;
        this.invalidate();
      })
      .finally(() => {
        this.metering = false;
      });
  }

  private enter() {
    const tracer = this.tracer as Tracer;
    const { scene, options } = this;
    this.visit++;
    this.baseExposure = this.renderer.toneMappingExposure;
    this.metered = null;
    this.gains.value.set(1, 1, 1);
    this.tries = 0;
    this.hidden = [];
    scene.traverse((o) => {
      if (o.userData.realtimeOnly === true && o.visible) {
        o.visible = false;
        this.hidden.push(o);
      }
    });
    if (options.lights?.length) scene.add(...options.lights);
    if (options.environment || options.background !== undefined) {
      this.saved = { environment: scene.environment, background: scene.background };
      if (options.environment) scene.environment = options.environment;
      if (options.background !== undefined) scene.background = options.background;
    }
    unshareIndices(scene);
    const k = options.emissive ?? 1;
    const twoSided = options.doubleSided === true;
    scene.traverseVisible((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        if (twoSided && m.side !== THREE.DoubleSide && !this.sides.has(m)) {
          this.sides.set(m, m.side);
          m.side = THREE.DoubleSide;
        }
        const lit = m as THREE.MeshStandardMaterial;
        if (k === 1 || !lit.emissive || this.emissive.has(lit) || lit.emissiveIntensity <= 0) continue;
        if (Math.max(lit.emissive.r, lit.emissive.g, lit.emissive.b) < 0.05 && !lit.emissiveMap) continue;
        this.emissive.set(lit, lit.emissiveIntensity);
        lit.emissiveIntensity *= k;
      }
    });
    scene.updateMatrixWorld(true);
    const { background } = scene;
    if (background instanceof THREE.Color) scene.background = this.backdropFor(background);
    if (this.builtKey !== this.sceneKey) {
      // shortcut: material edits (colours) keep the scene key; a scene that recolours while still
      // keeps the old colours in the traced view until something is added or the camera moves.
      tracer.setScene(scene, this.camera);
      this.builtKey = this.sceneKey;
    } else {
      tracer.updateCamera();
      tracer.updateLights();
      tracer.updateEnvironment();
    }
    scene.background = background;
    tracer.reset();
    this.tracing = true;
  }

  /**
   * A colour as a texture of one pixel. The tracer keeps a plain colour in 8 bits, where anything brighter than 1
   * wraps round to a dark value, and a background that is to show as written after tone mapping is brighter.
   */
  private backdropFor(color: THREE.Color) {
    this.backdrop ??= new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
    const pixel = [color.r, color.g, color.b, 1].map((value) => THREE.DataUtils.toHalfFloat(value));
    (this.backdrop.image.data as Uint16Array).set(pixel);
    this.backdrop.needsUpdate = true;
    return this.backdrop;
  }

  private leave() {
    if (!this.tracing) return;
    const { scene, options } = this;
    for (const o of this.hidden) o.visible = true;
    this.hidden = [];
    for (const light of options.lights ?? []) scene.remove(light);
    if (this.saved) {
      scene.environment = this.saved.environment;
      scene.background = this.saved.background;
      this.saved = null;
    }
    for (const [m, intensity] of this.emissive) m.emissiveIntensity = intensity;
    this.emissive.clear();
    for (const [m, side] of this.sides) m.side = side;
    this.sides.clear();
    this.renderer.toneMappingExposure = this.baseExposure;
    this.metered = null;
    this.tracer?.reset();
    this.tracing = false;
  }
}

/**
 * Per-channel gains that turn the colour of an image's bright, unclipped band (the 70th to 95th
 * brightness percentile: white walls and ceilings in a room; the brightest few percent are windows and
 * lamps) towards neutral, by `strength` (0 to 1), at unchanged brightness. `rgba` is linear RGBA.
 */
export const whiteGains = (rgba: ArrayLike<number>, luminance: number[], strength: number) => {
  const sorted = [...luminance].sort((a, b) => a - b);
  const lo = sorted[Math.floor(sorted.length * 0.7)] ?? 0;
  const hi = sorted[Math.floor(sorted.length * 0.95)] ?? Infinity;
  const sum = [0, 0, 0];
  for (let i = 0, k = 0; i < rgba.length; i += 4, k++)
    if (luminance[k] >= lo && luminance[k] <= hi) for (let c = 0; c < 3; c++) sum[c] += rgba[i + c];
  const l = 0.2126 * sum[0] + 0.7152 * sum[1] + 0.0722 * sum[2];
  const out = new THREE.Vector3(1, 1, 1);
  if (!(l > 0) || strength <= 0 || sum.some((x) => x <= 0)) return out;
  const g = sum.map((x) => Math.min(1.6, Math.max(0.6, (l / x) ** Math.min(1, strength))));
  const norm = 0.2126 * g[0] + 0.7152 * g[1] + 0.0722 * g[2];
  return out.set(g[0] / norm, g[1] / norm, g[2] / norm);
};

/**
 * Gives every geometry its own index buffer. glTF exporters share one index accessor between meshes
 * with the same triangle order (every 24-vertex box: 0..35), three loads it as one attribute, and the
 * tracer's BVH build reorders a geometry's index in place: the first box scrambled the others, whose
 * faces then went missing (tabletops, cabinet sides). Real-time drawing never
 * changes an index, so sharing was harmless there.
 */
export const unshareIndices = (scene: THREE.Object3D) => {
  const owner = new Map<THREE.BufferAttribute, THREE.BufferGeometry>();
  scene.traverse((o) => {
    const geometry = (o as THREE.Mesh).isMesh ? (o as THREE.Mesh).geometry : null;
    const index = geometry?.index;
    if (!geometry || !index) return;
    const first = owner.get(index);
    if (first === undefined) owner.set(index, geometry);
    else if (first !== geometry) geometry.setIndex(index.clone());
  });
};

const keyOfCamera = (c: THREE.PerspectiveCamera) =>
  [...c.position.toArray(), ...c.quaternion.toArray(), c.fov, c.aspect, c.zoom]
    .map((v) => v.toFixed(5))
    .join(",");

// The visible meshes and lights: a model loading, appearing or disappearing changes it. What the
// tracer itself toggles (real-time stand-ins, its own lights) is left out, so entering keeps it.
const keyOfScene = (scene: THREE.Scene, own: THREE.Object3D[] = []) => {
  let count = 0;
  let sum = 0;
  const visit = (o: THREE.Object3D) => {
    if (o.userData.realtimeOnly === true || own.includes(o) || (!o.visible && o !== scene)) return;
    if ((o as THREE.Mesh).isMesh || (o as THREE.Light).isLight) {
      count++;
      sum += o.id;
    }
    for (const child of o.children) visit(child);
  };
  visit(scene);
  return `${count}:${sum}`;
};
