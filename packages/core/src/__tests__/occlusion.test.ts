import * as THREE from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cropReflector } from "../mirror";
import { canOcclude, SceneOcclusion } from "../occlusion";
import { ApricotScene } from "../scene";
import { fakeContext, fakeRenderer, manualScheduler } from "./helpers";

/** Enough of a WebGPURenderer for the occlusion: its render target and compiling. */
const occludingRenderer = () => {
  const base = fakeRenderer();
  let target: THREE.RenderTarget | null = null;
  const seen: {
    compiling: (THREE.RenderTarget | null)[];
    drawing: (THREE.RenderTarget | null)[];
    args: unknown[][];
  } = { compiling: [], drawing: [], args: [] };
  let finish: () => void = () => {};
  const renderer = Object.assign(base, {
    isWebGPURenderer: true,
    samples: 4,
    transparent: true,
    outputColorSpace: THREE.SRGBColorSpace,
    getRenderTarget: () => target,
    setRenderTarget: (next: THREE.RenderTarget | null) => {
      target = next;
    },
    getMRT: () => null,
    setMRT: () => {},
    getOutputBufferType: () => THREE.HalfFloatType,
    compileAsync: (...args: unknown[]) => {
      seen.compiling.push(target);
      seen.args.push(args);
      return new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
  });
  return { renderer, seen, finish: () => finish(), target: () => target };
};

afterEach(() => vi.restoreAllMocks());

describe("SceneOcclusion", () => {
  it("is for three's WebGPU renderer only", () => {
    expect(canOcclude({ isWebGPURenderer: true })).toBe(true);
    expect(canOcclude(fakeRenderer())).toBe(false);
    expect(canOcclude(null)).toBe(false);
  });

  it("compiles each pass into its own target, and draws to the screen meanwhile", async () => {
    const { renderer, seen, finish, target } = occludingRenderer();
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial());
    scene.add(mesh);
    const occlusion = new SceneOcclusion(renderer as never, scene, new THREE.PerspectiveCamera(), {
      strength: 0.5,
    });
    const drawn = vi.spyOn(THREE.RenderPipeline.prototype, "render").mockImplementation(() => {
      seen.drawing.push(target());
    });

    const compiled = occlusion.compileAsync();
    // The normals pass first: drawn with one plain material, without see-through things.
    expect(seen.compiling).toHaveLength(1);
    expect(seen.compiling[0]).not.toBeNull();
    expect(scene.overrideMaterial).toBeNull();
    expect(renderer.transparent).toBe(true);
    // A frame while it compiles goes to the screen, and the pass's target is put back after.
    occlusion.render();
    expect(seen.drawing).toEqual([null]);
    expect(target()).toBe(seen.compiling[0]);
    finish();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    // Then the scene pass, multisampled like the screen.
    expect(seen.compiling).toHaveLength(2);
    expect(seen.compiling[1]?.samples).toBe(4);
    finish();
    await compiled;
    expect(target()).toBeNull();
    occlusion.render();
    expect(drawn).toHaveBeenCalledTimes(2);
    occlusion.dispose();
  });

  it("compiles parts of the scene with its lights", async () => {
    const { renderer, seen, finish } = occludingRenderer();
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const part = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial());
    scene.add(part);
    const occlusion = new SceneOcclusion(renderer as never, scene, camera);
    const compiled = occlusion.compileAsync([part]);
    finish();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    finish();
    await compiled;
    expect(seen.args).toEqual([
      [part, camera, scene],
      [part, camera, scene],
    ]);
    occlusion.dispose();
  });

  it("puts things back when compiling fails", async () => {
    const { renderer, target } = occludingRenderer();
    renderer.compileAsync = () => Promise.reject(new Error("no"));
    const occlusion = new SceneOcclusion(renderer as never, new THREE.Scene(), new THREE.PerspectiveCamera());
    await expect(occlusion.compileAsync()).rejects.toThrow("no");
    expect(target()).toBeNull();
  });

  it("is what a scene with `occlusion` draws with, and what it warms up", async () => {
    const s = manualScheduler();
    const { renderer } = occludingRenderer();
    renderer.compileAsync = () => Promise.resolve();
    const scene = new ApricotScene({
      scheduler: s.scheduler,
      createRenderer: () => renderer as never,
      occlusion: { radius: 0.5 },
    });
    const draw = vi.spyOn(SceneOcclusion.prototype, "render").mockImplementation(() => {});
    const compile = vi.spyOn(SceneOcclusion.prototype, "compileAsync");
    await scene.attach(fakeContext() as never, { width: 100, height: 100, devicePixelRatio: 1 });
    scene.scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial()));
    await scene.warmUp();
    expect(compile).toHaveBeenCalled();
    s.step();
    expect(draw).toHaveBeenCalled();
    expect(renderer.calls).not.toContain("render");
    expect(scene.report().options).toMatchObject({ occlusion: true });
    const dispose = vi.spyOn(SceneOcclusion.prototype, "dispose");
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    scene.detach();
    vi.advanceTimersByTime(1000);
    vi.useRealTimers();
    expect(dispose).toHaveBeenCalled();
  });

  it("compiles several parts one after another, and as they will be drawn", async () => {
    const { renderer, seen, finish } = occludingRenderer();
    const scene = new THREE.Scene();
    const parts = [new THREE.Group(), new THREE.Group()];
    scene.add(...parts);
    const occlusion = new SceneOcclusion(renderer as never, scene, new THREE.PerspectiveCamera(), {
      gi: { screenSpace: false },
    });
    const shown: boolean[] = [];
    const compile = renderer.compileAsync;
    renderer.compileAsync = (...args: unknown[]) => {
      shown.push(parts[0].visible);
      return compile(...args);
    };
    const compiled = occlusion.compileAsync(parts, () => {
      parts[0].visible = false;
      return () => {
        parts[0].visible = true;
      };
    });
    expect(seen.args).toHaveLength(1);
    // Put back at once: frames go on being drawn while it compiles.
    expect(parts[0].visible).toBe(true);
    finish();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(seen.args).toHaveLength(2);
    finish();
    await compiled;
    expect(shown).toEqual([false, false]);
    occlusion.dispose();
  });

  it("compiles for the depth the frames are drawn at, whatever three asks for", async () => {
    const { renderer } = occludingRenderer();
    const get = vi.fn();
    Object.assign(renderer, { _renderContexts: { get } });
    renderer.compileAsync = (_: unknown, eye: unknown) => {
      (renderer as unknown as { _renderContexts: { get: (...args: unknown[]) => void } })._renderContexts.get(
        "target",
        null,
        0,
        eye,
      );
      return Promise.resolve();
    };
    const camera = new THREE.PerspectiveCamera();
    const occlusion = new SceneOcclusion(renderer as never, new THREE.Scene(), camera, {
      gi: { screenSpace: false },
    });
    await occlusion.compileAsync();
    expect(get.mock.calls).toEqual([["target", null, 1, camera]]);
    occlusion.dispose();
  });

  it("compiles what a mirror shows as well, for its own picture", async () => {
    const { renderer, seen } = occludingRenderer();
    const compile = renderer.compileAsync;
    renderer.compileAsync = (...args: unknown[]) => {
      void compile(...args);
      return Promise.resolve();
    };
    const scene = new THREE.Scene();
    const mirror = new THREE.Mesh();
    scene.add(mirror);
    const occlusion = new SceneOcclusion(renderer as never, scene, new THREE.PerspectiveCamera(), {
      gi: { screenSpace: false },
    });
    await occlusion.compileAsync();
    expect(seen.compiling).toHaveLength(1);
    cropReflector({ updateBefore() {}, _updateResolution() {} }, new THREE.Box3(), mirror);
    await occlusion.compileAsync();
    expect(seen.compiling.map((target) => target?.samples)).toEqual([4, 4, 0]);
    occlusion.dispose();
  });

  it("keeps the samples of the picture only once something reads it halfway through", () => {
    const { renderer } = occludingRenderer();
    const copy = vi.fn();
    Object.assign(renderer, { copyFramebufferToTexture: copy });
    const invalidate = vi.fn();
    const occlusion = new SceneOcclusion(
      renderer as never,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      { gi: { screenSpace: false, autoExposure: false } },
      invalidate,
    );
    const target = (occlusion as unknown as { scenePass: { renderTarget: THREE.RenderTarget } }).scenePass
      .renderTarget;
    const glass = (on: THREE.RenderTarget | null) => () => {
      renderer.setRenderTarget(on);
      (renderer as unknown as { copyFramebufferToTexture: () => void }).copyFramebufferToTexture();
      renderer.setRenderTarget(null);
    };
    const drawn = vi.spyOn(THREE.RenderPipeline.prototype, "render");
    // Read from another picture (a mirror's): nothing changes.
    drawn.mockImplementation(glass(new THREE.RenderTarget(1, 1)));
    occlusion.render();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(target.storeMultisampledColorBuffer).toBe(false);
    drawn.mockImplementation(glass(target));
    occlusion.render();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(target.storeMultisampledColorBuffer).toBe(true);
    expect(invalidate).toHaveBeenCalledTimes(1);
    // The next frame reads it.
    occlusion.render();
    expect(copy).toHaveBeenCalledTimes(2);
    expect((renderer as unknown as { copyFramebufferToTexture: unknown }).copyFramebufferToTexture).toBe(
      copy,
    );
    occlusion.dispose();
  });

  it("draws coarser while the camera moves too slowly, and sharp once it rests", async () => {
    const s = manualScheduler();
    const { renderer } = occludingRenderer();
    renderer.compileAsync = () => Promise.resolve();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const scales: number[] = [];
    vi.spyOn(SceneOcclusion.prototype, "render").mockImplementation(function (this: SceneOcclusion) {
      scales.push(this.scale);
    });
    const scene = new ApricotScene({
      scheduler: s.scheduler,
      createRenderer: () => renderer as never,
      occlusion: { gi: { screenSpace: false, autoExposure: false } },
      ease: true,
    });
    await scene.attach(fakeContext() as never, { width: 100, height: 100, devicePixelRatio: 1 });
    scene.scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial()));
    await scene.warmUp();
    const frames = (count: number, move: boolean) => {
      for (let i = 0; i < count; i++) {
        now += 35;
        if (move) scene.camera.position.x += 0.01;
        scene.camera.updateMatrixWorld();
        scene.invalidate();
        s.step(35);
      }
    };
    frames(5, false);
    expect(new Set(scales)).toEqual(new Set([1]));
    frames(30, true);
    expect(scales.at(-1)).toBeLessThan(1);
    frames(8, false);
    expect(scales.at(-1)).toBe(1);
    scene.detach();
  });

  it("meters the picture that stays, and lets the scene rest once nothing changes", async () => {
    const { renderer } = occludingRenderer();
    let light = 0.5;
    let answer: (() => void)[] = [];
    Object.assign(renderer, {
      readRenderTargetPixelsAsync: () =>
        new Promise((resolve) => {
          const px = new Float32Array(64 * 36 * 4).fill(light);
          answer.push(() => resolve(px));
        }),
    });
    vi.spyOn(THREE.RenderPipeline.prototype, "render").mockImplementation(() => {});
    vi.spyOn(THREE.QuadMesh.prototype, "render").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const invalidate = vi.fn();
    const occlusion = new SceneOcclusion(
      renderer as never,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      { gi: { screenSpace: false, key: 0.25 } },
      invalidate,
    );
    const answered = async () => {
      for (const give of answer) give();
      answer = [];
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    /** Frames stop: how many readings it takes until no more frames are asked for. */
    const settle = async () => {
      for (let n = 1; n < 20; n++) {
        invalidate.mockClear();
        occlusion.rest();
        await answered();
        if (!invalidate.mock.calls.length) return n;
        for (let i = 0; i < 15; i++) occlusion.render();
        await answered();
      }
      return Number.POSITIVE_INFINITY;
    };
    occlusion.render();
    await answered();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(await settle()).toBeLessThan(3);
    // What is seen changes in the last frame before the scene rests: it is read all the same.
    light = 0.1;
    invalidate.mockClear();
    occlusion.rest();
    await answered();
    expect(invalidate).toHaveBeenCalled();
    expect(await settle()).toBeLessThan(3);
    // Frames stop while a reading is on its way: the last one is read after it, and drawn again only if it differs.
    occlusion.rest();
    occlusion.rest();
    invalidate.mockClear();
    await answered();
    expect(answer).toHaveLength(1);
    await answered();
    expect(answer).toHaveLength(0);
    expect(invalidate).not.toHaveBeenCalled();
    occlusion.rest();
    light = 0.5;
    occlusion.rest();
    await answered();
    expect(invalidate).not.toHaveBeenCalled();
    await answered();
    expect(invalidate).toHaveBeenCalledTimes(1);
    // Nothing is read once it is gone.
    occlusion.rest();
    occlusion.rest();
    occlusion.dispose();
    await answered();
    expect(answer).toHaveLength(0);
    // Without the meter there is nothing to read.
    const plain = new SceneOcclusion(renderer as never, new THREE.Scene(), new THREE.PerspectiveCamera(), {
      gi: { screenSpace: false, autoExposure: false },
    });
    plain.rest();
    expect(answer).toHaveLength(0);
    plain.dispose();
  });

  it("is skipped with a renderer that cannot do it", async () => {
    const s = manualScheduler();
    const renderer = fakeRenderer();
    const scene = new ApricotScene({
      scheduler: s.scheduler,
      createRenderer: () => renderer,
      occlusion: true,
    });
    await scene.attach(fakeContext() as never, { width: 100, height: 100, devicePixelRatio: 1 });
    scene.scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicNodeMaterial()));
    s.step();
    expect(renderer.calls).toContain("render");
    expect(scene.report().options).toMatchObject({ occlusion: false });
  });
});
