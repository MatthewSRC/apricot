import type * as THREE from "three/webgpu";

// Which image a texture's source was decoded from: a hash of its encoded bytes. Clones of a texture share the source.
const contents = new WeakMap<object, string>();

/** A hash of encoded image bytes: 64 bits and the length, over every byte. */
export const contentKey = (bytes: ArrayBuffer | ArrayBufferView) => {
  const [buffer, offset, length] = ArrayBuffer.isView(bytes)
    ? [bytes.buffer, bytes.byteOffset, bytes.byteLength]
    : [bytes, 0, bytes.byteLength];
  // A word at a time: Hermes has no compiler, and a flat has tens of megabytes of images.
  const aligned = offset % 4 === 0 ? buffer : buffer.slice(offset, offset + length);
  const start = aligned === buffer ? offset : 0;
  const words = new Uint32Array(aligned, start, length >> 2);
  let a = 0x9e3779b9 | 0;
  let b = 0x85ebca6b | 0;
  for (let i = 0; i < words.length; i++) {
    a = Math.imul(a ^ words[i], 0x01000193);
    a ^= a >>> 15;
    b = Math.imul(b + words[i], 0xcc9e2d51 | 0);
    b = (b << 13) | (b >>> 19);
  }
  const rest = new Uint8Array(aligned, start + words.length * 4, length % 4);
  for (const byte of rest) {
    a = Math.imul(a ^ byte, 0x01000193);
    b = Math.imul(b + byte, 0xcc9e2d51 | 0);
  }
  return `${length}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
};

/** Notes which image `texture` shows, so that the pool can tell it is the same as another's. */
export const noteContent = (texture: THREE.Texture, key: string) => {
  contents.set(texture.source, key);
};

// Decoded images by content, for as long as something shows them.
const decoded = new Map<string, WeakRef<object>>();
const decoding = new Map<string, Promise<object>>();

/** The image `decode` makes, decoded once for all that have the same content. */
export const decodeOnce = async <T extends object>(key: string, decode: () => Promise<T>): Promise<T> => {
  const known = decoded.get(key)?.deref() ?? decoding.get(key);
  if (known) return (await known) as T;
  const image = decode();
  decoding.set(key, image);
  try {
    const done = await image;
    if (typeof WeakRef !== "undefined") decoded.set(key, new WeakRef(done));
    return done;
  } finally {
    decoding.delete(key);
  }
};

/** Everything about a texture but its image: two that agree in it, and show one image, are one texture. */
const settings = (t: THREE.Texture) =>
  [
    t.mapping,
    t.channel,
    t.wrapS,
    t.wrapT,
    t.magFilter,
    t.minFilter,
    t.anisotropy,
    t.format,
    t.type,
    t.colorSpace,
    t.flipY,
    t.premultiplyAlpha,
    t.generateMipmaps,
    t.unpackAlignment,
    t.rotation,
    ...t.offset.toArray(),
    ...t.repeat.toArray(),
    ...t.center.toArray(),
  ].join();

const materialsOf = (root: THREE.Object3D) => {
  const found = new Set<THREE.Material>();
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material])
      if (material) found.add(material);
  });
  return found;
};

/**
 * One texture for all the models that carry the same image. Model files each embed their own copy of the images
 * they use, and every texture object is its own memory on the GPU: a flat of a hundred models, most in the same
 * few woods and metals, held the same images hundreds of times over. Counts users, so a texture is freed with
 * the last model that shows it.
 */
export class TexturePool {
  private readonly entries = new Map<string, { texture: THREE.Texture; users: number }>();
  private readonly held = new WeakMap<THREE.Object3D, Set<string>>();

  /** How many different textures are shared out. */
  get size() {
    return this.entries.size;
  }

  /** Gives the materials under `root` the pool's textures in place of their own, before they are first drawn. */
  share(root: THREE.Object3D) {
    const mine = new Set<string>();
    for (const material of materialsOf(root)) {
      const slots = material as unknown as Record<string, unknown>;
      for (const [slot, value] of Object.entries(slots)) {
        const texture = value as THREE.Texture | null;
        const content = texture?.isTexture ? contents.get(texture.source) : undefined;
        if (!texture || content === undefined) continue;
        const key = `${content}|${settings(texture)}`;
        const entry = this.entries.get(key) ?? { texture, users: 0 };
        this.entries.set(key, entry);
        if (!mine.has(key)) entry.users++;
        mine.add(key);
        slots[slot] = entry.texture;
      }
    }
    this.held.set(root, mine);
  }

  /** Gives back what `root` shares. Returns the textures others still show: not to be disposed of with it. */
  release(root: THREE.Object3D): ReadonlySet<THREE.Texture> {
    const others = new Set<THREE.Texture>();
    for (const key of this.held.get(root) ?? []) {
      const entry = this.entries.get(key);
      if (!entry) continue;
      entry.users--;
      if (entry.users > 0) others.add(entry.texture);
      else this.entries.delete(key);
    }
    this.held.delete(root);
    return others;
  }
}
