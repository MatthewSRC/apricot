import * as THREE from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import { canPathTrace, ScenePathTracer, unshareIndices, whiteGains } from "../pathtrace";

// The tracer itself needs WebGPU compute: a stand-in that completes after three samples.
const traced: {
  samples: number;
  toCanvas: boolean[];
  scenes: number;
  background: THREE.Scene["background"];
} = {
  samples: 0,
  background: null,
  toCanvas: [],
  scenes: 0,
};
vi.mock("three-gpu-pathtracer/webgpu", () => ({
  WebGPUPathTracer: class {
    maxSamples = 0;
    maxBounces = 0;
    renderScale = 1;
    clampIndirect = 0;
    renderToCanvas = true;
    get complete() {
      return traced.samples >= 3;
    }
    setScene(scene: THREE.Scene) {
      traced.background = scene.background;
      traced.scenes++;
    }
    setDenoiser() {}
    addEventListener() {}
    updateCamera() {}
    updateLights() {}
    updateEnvironment() {}
    renderSample() {
      traced.samples++;
      traced.toCanvas.push(this.renderToCanvas);
    }
    reset() {
      traced.samples = 0;
    }
    dispose() {}
  },
  OIDNDenoiser: class {},
}));

const setUp = () => {
  traced.samples = 0;
  traced.toCanvas = [];
  traced.scenes = 0;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  const door = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  scene.add(door);
  const beam = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  beam.userData.realtimeOnly = true;
  scene.add(beam);
  const windowLight = new THREE.RectAreaLight();
  const renderer = { toneMappingExposure: 1 } as unknown as THREE.WebGPURenderer;
  const invalidate = vi.fn();
  const tracer = new ScenePathTracer(
    renderer,
    scene,
    camera,
    { delay: 100, lights: [windowLight], autoExposure: false, doubleSided: true },
    invalidate,
  );
  return { scene, camera, door, beam, windowLight, tracer, invalidate };
};

describe("ScenePathTracer", () => {
  it("draws in real time while moving, traces once still, and puts everything back on moving", async () => {
    const { scene, camera, door, beam, windowLight, tracer } = setUp();
    expect(tracer.frame(0)).toBe(false); // just arrived: real time
    expect(tracer.frame(50)).toBe(false); // not still long enough
    expect(tracer.frame(150)).toBe(false); // still: the tracer starts loading
    await vi.waitFor(() => expect(tracer.frame(200)).toBe(true));
    expect(beam.visible).toBe(false); // real-time stand-ins hidden
    expect(windowLight.parent).toBe(scene); // the tracer's own lights added
    expect((door.material as THREE.Material).side).toBe(THREE.DoubleSide); // traced from both sides
    while (traced.samples < 3) tracer.frame(300);
    tracer.frame(300);
    // samples accumulate off screen; only the finished still reaches the canvas
    expect(traced.toCanvas.slice(0, 3)).toEqual([false, false, false]);
    expect(traced.toCanvas.at(-1)).toBe(true);

    camera.position.x += 1;
    expect(tracer.frame(400)).toBe(false);
    expect(beam.visible).toBe(true);
    expect(windowLight.parent).toBe(null);
    expect((door.material as THREE.Material).side).toBe(THREE.FrontSide);
  });

  it("builds the scene once while only the camera moves, again when a model is added", async () => {
    const { scene, camera, tracer } = setUp();
    tracer.frame(0);
    tracer.frame(150);
    await vi.waitFor(() => expect(tracer.frame(200)).toBe(true));
    camera.position.x += 1;
    tracer.frame(300);
    expect(tracer.frame(450)).toBe(true);
    expect(traced.scenes).toBe(1);
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    expect(tracer.frame(500)).toBe(false);
    expect(tracer.frame(650)).toBe(true);
    expect(traced.scenes).toBe(2);
  });

  it("gives the tracer a background colour brighter than 1 whole, and leaves the scene its own", async () => {
    const { scene, tracer } = setUp();
    const sky = new THREE.Color(0.6, 1.25, 2);
    scene.background = sky;
    tracer.frame(0);
    tracer.frame(150);
    await vi.waitFor(() => expect(tracer.frame(200)).toBe(true));
    const { data } = (traced.background as THREE.DataTexture).image;
    const [r, g, b, a] = Array.from(data as Uint16Array, THREE.DataUtils.fromHalfFloat);
    expect(r).toBeCloseTo(0.6, 3);
    expect([g, b, a]).toEqual([1.25, 2, 1]);
    expect(scene.background).toBe(sky);
    tracer.dispose();
  });

  it("needs three's WebGPU renderer on its WebGPU backend", () => {
    expect(canPathTrace({ isWebGPURenderer: true, backend: { isWebGPUBackend: true } })).toBe(true);
    expect(canPathTrace({ isWebGPURenderer: true, backend: { isWebGLBackend: true } })).toBe(false);
    expect(canPathTrace(null)).toBe(false);
  });
});

describe("unshareIndices", () => {
  it("gives meshes that share one index attribute their own copies, and leaves one geometry used twice alone", () => {
    const index = new THREE.BufferAttribute(new Uint32Array([0, 1, 2]), 1);
    const a = new THREE.BufferGeometry();
    const b = new THREE.BufferGeometry();
    a.setIndex(index);
    b.setIndex(index);
    const scene = new THREE.Scene();
    const material = new THREE.MeshStandardMaterial();
    scene.add(new THREE.Mesh(a, material), new THREE.Mesh(b, material), new THREE.Mesh(a, material));
    unshareIndices(scene);
    expect(a.index).toBe(index);
    expect(b.index).not.toBe(index);
    expect(Array.from(b.index?.array ?? [])).toEqual([0, 1, 2]);
  });
});

describe("whiteGains", () => {
  it("neutralises the colour of the bright band at unchanged brightness, leaves a grey image alone", () => {
    // 100 pixels: warm walls (bright), a few clipped windows, darker red floor
    const px: number[] = [];
    for (let i = 0; i < 100; i++) {
      const c = i < 60 ? [0.3, 0.1, 0.05] : i < 97 ? [0.9, 0.75, 0.55] : [4, 4, 4.5];
      px.push(c[0], c[1], c[2], 1);
    }
    const lum = Array.from(
      { length: 100 },
      (_, i) => 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2],
    );
    const g = whiteGains(px, lum, 1);
    const wall = [0.9 * g.x, 0.75 * g.y, 0.55 * g.z];
    expect(Math.max(...wall) / Math.min(...wall)).toBeLessThan(1.02); // the walls come out neutral
    expect(0.2126 * g.x + 0.7152 * g.y + 0.0722 * g.z).toBeCloseTo(1, 5); // brightness kept
    const grey = new Array(400).fill(0.5);
    expect(whiteGains(grey, new Array(100).fill(0.5), 1).toArray()).toEqual([1, 1, 1]);
    expect(whiteGains(px, lum, 0).toArray()).toEqual([1, 1, 1]);
  });
});

describe("ScenePathTracer on a device it does not fit", () => {
  it("stops tracing on the first GPU error and leaves the scene to real time", async () => {
    traced.samples = 0;
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial()));
    const camera = new THREE.PerspectiveCamera();
    const device = {
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(async () => ({ message: "Binding size exceeds maxStorageBufferBindingSize" })),
    };
    const renderer = { toneMappingExposure: 1, backend: { device } } as unknown as THREE.WebGPURenderer;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tracer = new ScenePathTracer(renderer, scene, camera, { delay: 100, autoExposure: false }, vi.fn());
    tracer.frame(0);
    tracer.frame(150);
    await vi.waitFor(() => expect(tracer.frame(200)).toBe(true)); // traced once, inside an error scope
    await vi.waitFor(() => expect(tracer.frame(300)).toBe(false)); // the error stopped it: real time
    expect(tracer.active).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("maxStorageBufferBindingSize");
    warn.mockRestore();
  });
});
