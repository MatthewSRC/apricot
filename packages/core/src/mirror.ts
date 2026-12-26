import * as THREE from "three/webgpu";

/** Part of the picture, as shares of it: 0,0 is the bottom left corner, 1,1 the top right. */
export interface ScreenPart {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const MIRROR = "apricot:mirror";

/** Whether a mirror given to cropReflector is in `root`. */
export const hasMirror = (root: THREE.Object3D) => {
  let found = false;
  root.traverse((object) => {
    if (object.userData[MIRROR]) found = true;
  });
  return found;
};

const WHOLE: ScreenPart = { x0: 0, y0: 0, x1: 1, y1: 1 };
const point = new THREE.Vector4();
const view = new THREE.Matrix4();
const crop = new THREE.Matrix4();

/** The part of `camera`'s picture that a box, in the scene, is in; the whole when it reaches behind the camera. */
export const screenPart = (box: THREE.Box3, camera: THREE.Camera): ScreenPart | null => {
  view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  let [x0, y0, x1, y1] = [1, 1, 0, 0];
  for (let corner = 0; corner < 8; corner++) {
    point.set(
      corner & 1 ? box.max.x : box.min.x,
      corner & 2 ? box.max.y : box.min.y,
      corner & 4 ? box.max.z : box.min.z,
      1,
    );
    point.applyMatrix4(view);
    if (point.w <= 1e-3) return WHOLE;
    const x = point.x / point.w / 2 + 0.5;
    const y = point.y / point.w / 2 + 0.5;
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    y0 = Math.min(y0, y);
    y1 = Math.max(y1, y);
  }
  const part = { x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(1, x1), y1: Math.min(1, y1) };
  return part.x0 < part.x1 && part.y0 < part.y1 ? part : null;
};

/** Whole pixels of a `width` × `height` picture around `part`, one more on each side: x, y, width, height. */
const pixels = (part: ScreenPart, width: number, height: number) => {
  const x = Math.max(0, Math.floor(part.x0 * width) - 1);
  const y = Math.max(0, Math.floor(part.y0 * height) - 1);
  return {
    x,
    y,
    width: Math.min(width, Math.ceil(part.x1 * width) + 1) - x,
    height: Math.min(height, Math.ceil(part.y1 * height) + 1) - y,
  };
};

/** The bit of three's reflector (three/tsl `reflector`) this works on. */
type Reflecting = {
  updateBefore: (frame: { camera: THREE.Camera; renderer: { _precompilationState?: unknown } }) => unknown;
  _updateResolution: (target: THREE.RenderTarget, renderer: unknown) => void;
};

/**
 * Has a mirror draw only what shows in its glass. three's reflector draws the whole picture as seen in the mirror,
 * however small the glass is in it: the scene once more, at full size. With this it draws the part the glass (a box
 * around it, in the scene) covers: the pixels of that part only, and the objects in it only. The reflection itself
 * is the same. `mesh`, the mirror itself: with it, the shaders of what the mirror shows are compiled ahead with the
 * scene's own (see ApricotScene.requestWarmUp), so that the first sight of it does not hold a frame up. `reflector` is
 * what three's `reflector()` returns, or that node's own `reflector`.
 */
export const cropReflector = (reflector: unknown, glass: THREE.Box3, mesh?: THREE.Object3D) => {
  if (mesh) mesh.userData[MIRROR] = true;
  const base = ((reflector as { reflector?: unknown }).reflector ?? reflector) as Reflecting;
  const update = base.updateBefore.bind(base);
  const resize = base._updateResolution.bind(base);
  const whole = new THREE.Matrix4();
  let part = WHOLE;
  let mirrored: THREE.Camera | null = null;
  base._updateResolution = (target, renderer) => {
    resize(target, renderer);
    if (!mirrored) return;
    const area = pixels(part, target.width, target.height);
    // Seen in a mirror left is right: that is where three looks the glass's pixels up. From the top down.
    const left = target.width - area.x - area.width;
    const top = target.height - area.y - area.height;
    target.viewport.set(left, top, area.width, area.height);
    target.scissor.set(left, top, area.width, area.height);
    // three makes the mirrored camera from this one: seeing only that part, what is beside it is left out too.
    const wide = target.width / area.width;
    const high = target.height / area.height;
    const right = wide * (1 - (2 * area.x + area.width) / target.width);
    const up = high * (1 - (2 * area.y + area.height) / target.height);
    crop.set(wide, 0, 0, right, 0, high, 0, up, 0, 0, 1, 0, 0, 0, 0, 1);
    mirrored.projectionMatrix.premultiply(crop);
  };
  base.updateBefore = (frame) => {
    const { camera, renderer } = frame;
    // three brings a mirror up to date to compile it too: the scene drawn once more, for nobody to see.
    if (renderer._precompilationState) return;
    const seen = screenPart(glass, camera);
    // Out of the picture: nothing of it can be seen.
    if (!seen) return;
    part = seen;
    mirrored = camera;
    whole.copy(camera.projectionMatrix);
    try {
      return update(frame);
    } finally {
      camera.projectionMatrix.copy(whole);
      mirrored = null;
    }
  };
};
