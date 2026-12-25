import * as THREE from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import { keepUnclipped } from "../unclipped";

const draw = (
  renderer: { _renderObjectDirect: (...args: unknown[]) => unknown },
  clipping: unknown,
  pass: unknown,
) => renderer._renderObjectDirect({}, {}, {}, {}, {}, null, clipping, pass);

describe("keepUnclipped", () => {
  const made = () => {
    const direct = vi.fn();
    const compile = vi.fn();
    const renderer = {
      _renderObjectDirect: direct,
      _createObjectPipeline: compile,
      _handleObjectFunction: direct,
    };
    keepUnclipped(renderer);
    return { renderer, direct, compile };
  };

  it("draws the same thing cut and not cut under two names, so three keeps both", () => {
    const { renderer, direct } = made();
    draw(renderer, { cacheKey: "3:4:9" }, null);
    draw(renderer, { cacheKey: "" }, null);
    draw(renderer, null, null);
    draw(renderer, { cacheKey: "" }, "backSide");
    const passes = direct.mock.calls.map((args) => args[7]);
    expect(passes[0]).toBeNull();
    expect(passes[1]).toBe(passes[2]);
    expect(new Set(passes).size).toBe(3);
  });

  it("compiles under the same names, and is applied once", () => {
    const { renderer, direct, compile } = made();
    expect(renderer._handleObjectFunction).toBe(renderer._renderObjectDirect);
    const once = renderer._renderObjectDirect;
    keepUnclipped(renderer);
    expect(renderer._renderObjectDirect).toBe(once);
    draw(renderer, null, null);
    draw({ _renderObjectDirect: renderer._createObjectPipeline } as never, null, null);
    expect(compile.mock.calls[0][7]).toBe(direct.mock.calls[0][7]);
  });

  it("finds in three what it relies on", () => {
    const renderer = THREE.Renderer.prototype as unknown as Record<string, unknown>;
    expect(typeof renderer._renderObjectDirect).toBe("function");
    expect(typeof renderer._createObjectPipeline).toBe("function");
    expect(() => keepUnclipped({})).not.toThrow();
  });
});
