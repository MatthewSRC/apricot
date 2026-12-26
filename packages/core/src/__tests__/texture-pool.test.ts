import * as THREE from "three/webgpu";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelCache, parseModel } from "../models";
import { contentKey, TexturePool } from "../texture-pool";
import { makeGlb } from "./glb";

const wood = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 5]);
const metal = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 6]);

describe("contentKey", () => {
  it("tells images apart by any byte and by length, wherever the bytes lie in memory", () => {
    const keys = [wood, metal, wood.slice(0, 8), new Uint8Array([...wood, 0])].map(contentKey);
    expect(new Set(keys).size).toBe(4);
    const longer = new Uint8Array(256).map((_, i) => i);
    for (let i = 0; i < longer.length; i++) {
      const other = longer.slice();
      other[i] ^= 1;
      expect(contentKey(other)).not.toBe(contentKey(longer));
    }
    for (const shift of [1, 2, 4]) {
      const moved = new Uint8Array(wood.length + shift);
      moved.set(wood, shift);
      expect(contentKey(moved.subarray(shift))).toBe(contentKey(wood));
    }
    expect(contentKey(wood.buffer)).toBe(contentKey(wood));
  });
});

describe("models that embed the same image", () => {
  afterEach(() => vi.unstubAllGlobals());

  const files: Record<string, ArrayBuffer> = {
    chair: makeGlb(["body"], { bytes: wood }),
    table: makeGlb(["body"], { bytes: wood }),
    clamped: makeGlb(["body"], { bytes: wood, sampler: { wrapS: 33071 } }),
    lamp: makeGlb(["body"], { bytes: metal }),
  };
  const decoding = () => {
    const decode = vi.fn(async () => ({ width: 1, height: 1, close() {} }));
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal("navigator", { product: "ReactNative" });
    return decode;
  };
  const mapOf = (model: Awaited<ReturnType<typeof parseModel>>) =>
    ((model.scene.getObjectByName("body") as THREE.Mesh).material as THREE.MeshStandardMaterial)
      .map as THREE.Texture;

  it("share one texture, decoded once, freed with the last of them", async () => {
    const decode = decoding();
    const cache = new ModelCache(async (key) => parseModel(files[key]));
    const [chair, table, clamped, lamp] = await Promise.all(
      ["chair", "table", "clamped", "lamp"].map((key) => cache.acquire(key)),
    );
    expect(mapOf(table)).toBe(mapOf(chair));
    expect(decode).toHaveBeenCalledTimes(2);
    // Laid another way it is another texture, of the same picture; another picture is its own.
    expect(mapOf(clamped)).not.toBe(mapOf(chair));
    expect(mapOf(clamped).image).toBe(mapOf(chair).image);
    expect(mapOf(lamp).image).not.toBe(mapOf(chair).image);

    const freed = vi.fn();
    mapOf(chair).addEventListener("dispose", freed);
    cache.release("chair");
    await Promise.resolve();
    expect(freed).not.toHaveBeenCalled();
    // One that comes later still finds it.
    const again = await cache.acquire("chair");
    expect(mapOf(again)).toBe(mapOf(table));
    cache.release("table");
    cache.release("chair");
    await Promise.resolve();
    expect(freed).toHaveBeenCalledTimes(1);
  });

  it("leaves textures it knows no content of alone", () => {
    const pool = new TexturePool();
    const map = new THREE.Texture();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), [new THREE.MeshStandardMaterial({ map })]);
    pool.share(mesh);
    expect((mesh.material as THREE.MeshStandardMaterial[])[0].map).toBe(map);
    expect(pool.size).toBe(0);
    expect(pool.release(mesh).size).toBe(0);
    expect(pool.release(new THREE.Group()).size).toBe(0);
  });

  it("tries again after an image that failed to decode", async () => {
    decoding();
    vi.stubGlobal("createImageBitmap", async () => {
      throw new Error("bad image");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bytes = new Uint8Array([9, 9, 9, 9]);
    await parseModel(makeGlb(["body"], { bytes })).catch(() => {});
    const decode = decoding();
    expect(mapOf(await parseModel(makeGlb(["body"], { bytes }))).image).toBeDefined();
    expect(decode).toHaveBeenCalledTimes(1);
  });
});
