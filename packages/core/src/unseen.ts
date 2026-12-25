import type * as THREE from "three/webgpu";

/**
 * The layer of what the scene's camera cannot see from where it is. That camera leaves it out; a light's shadow
 * camera and a mirror's, which see things from elsewhere, still draw it.
 */
export const UNSEEN_LAYER = 29;

/**
 * Leaves `object` out of what the scene's camera draws, or puts it back. For what is known to be hidden, such as
 * the furniture behind a wall: drawing it costs as much as if it were seen. Its shadow and its reflections stay.
 * Objects on layers of their own are left alone. Returns whether it is unseen now.
 */
export const setUnseen = (object: THREE.Object3D, unseen: boolean) => {
  if (unseen && object.layers.mask === 1) object.layers.set(UNSEEN_LAYER);
  else if (!unseen && object.layers.mask === 1 << UNSEEN_LAYER) object.layers.set(0);
  return object.layers.mask === 1 << UNSEEN_LAYER;
};

/** Makes the copies of `camera` see the unseen: three's mirrors draw through a copy of the camera that looks at them. */
export const copiesSeeAll = <C extends THREE.Camera>(camera: C): C => {
  const clone = camera.clone as (this: C, recursive?: boolean) => C;
  const seeing = function (this: C, recursive?: boolean) {
    const copy = clone.call(this, recursive);
    copy.layers.enable(UNSEEN_LAYER);
    return copy;
  };
  camera.clone = seeing as typeof camera.clone;
  return camera;
};
