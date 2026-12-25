import type * as THREE from "three/webgpu";

/** Disposes the geometries, materials and textures of `root` and everything under it, but for the textures in `keep`. */
export const disposeObject = (root: THREE.Object3D, keep?: ReadonlySet<THREE.Texture>) => {
  root.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) {
      if (!material) continue;
      // Textures are material properties (map, normalMap, …).
      for (const value of Object.values(material)) {
        const texture = value as THREE.Texture | null;
        if (texture?.isTexture && !keep?.has(texture)) texture.dispose();
      }
      material.dispose();
    }
    (mesh as unknown as THREE.InstancedMesh).dispose?.();
  });
};
