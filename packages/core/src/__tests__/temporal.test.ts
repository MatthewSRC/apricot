import { texture, vec4 } from "three/tsl";
import * as THREE from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import { temporalSmoothing } from "../temporal";

/** The smoothing of a pass drawn at `width` × `height`, its history kept at `kept`, with three's own work stubbed. */
const setUp = (width: number, kept: number) => {
  const depth = new THREE.DepthTexture(width, width);
  const picture = texture(new THREE.Texture());
  const { node, scaleTo } = temporalSmoothing(
    vec4(1) as never,
    texture(depth) as never,
    picture as never,
    new THREE.PerspectiveCamera(),
  );
  const inside = node as unknown as {
    updateBefore(frame: unknown): void;
    beautyNode: { getResolutionScale(): number };
    _historyRenderTarget: THREE.RenderTarget;
    setSize(width: number, height: number): void;
  };
  inside.setSize(kept, kept);
  // three draws what it smooths, and then copies the depth if the history is as large as the screen.
  vi.spyOn(THREE.QuadMesh.prototype, "render").mockImplementation(() => {});
  inside.setSize = () => {};
  const beauty = (inside.beautyNode as unknown as { renderTarget: THREE.RenderTarget }).renderTarget;
  beauty.setSize(kept, kept);
  const copied: [unknown, unknown][] = [];
  const renderer = new Proxy(
    {
      getDrawingBufferSize: (size: THREE.Vector2) => size.set(kept, kept),
      copyTextureToTexture: (from: unknown, to: unknown) => copied.push([from, to]),
      getRenderTarget: () => null,
      getClearColor: (color: THREE.Color) => color,
    } as Record<string, unknown>,
    { get: (own, name) => own[name as string] ?? (() => null) },
  );
  inside.updateBefore({ renderer });
  const history = inside._historyRenderTarget.depthTexture;
  return { copies: copied.filter(([, to]) => to === history), depth, history, scaleTo, inside };
};

describe("temporalSmoothing", () => {
  it("keeps the depth of a frame once, at the size it was drawn", () => {
    const { copies, depth, history } = setUp(64, 64);
    expect(copies).toEqual([[depth, history]]);
  });

  it("does not copy a smaller depth into a larger texture, which WebGPU refuses", () => {
    expect(setUp(42, 64).copies).toEqual([]);
  });

  it("draws the picture it smooths as large as the scene pass", () => {
    const { scaleTo, inside } = setUp(64, 64);
    scaleTo(0.66);
    expect(inside.beautyNode.getResolutionScale()).toBe(0.66);
  });
});
