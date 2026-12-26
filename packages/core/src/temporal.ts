import { traa } from "three/addons/tsl/display/TRAANode.js";
import type * as THREE from "three/webgpu";

/** The bit of three's TRAANode this works on. */
type Smoothing = {
  updateBefore: (frame: { renderer: Pick<THREE.WebGPURenderer, "copyTextureToTexture"> }) => unknown;
  beautyNode: { setResolutionScale: (scale: number) => unknown };
  depthNode: { value: THREE.Texture };
  _historyRenderTarget: THREE.RenderTarget;
};

/**
 * three's temporal antialiasing (`node`) for a scene pass that is drawn smaller than the screen at times. three takes
 * the picture, depth and velocity to be equally large, and copies each frame's depth into a texture as large as the
 * screen, which WebGPU refuses from a smaller one. `scaleTo` has the picture follow the pass, and the depth is kept
 * whenever the two are equally large: they are not in the frame in which the size changes.
 */
export const temporalSmoothing = (...inputs: Parameters<typeof traa>) => {
  const node = traa(...inputs);
  const smoothing = node as unknown as Smoothing;
  const update = smoothing.updateBefore.bind(smoothing);
  smoothing.updateBefore = (frame) => {
    const { renderer } = frame;
    const own = Object.hasOwn(renderer, "copyTextureToTexture");
    const copy = renderer.copyTextureToTexture;
    renderer.copyTextureToTexture = (from, ...rest) => {
      if (from !== smoothing.depthNode.value) copy.call(renderer, from, ...rest);
    };
    try {
      update(frame);
    } finally {
      if (own) renderer.copyTextureToTexture = copy;
      else delete (renderer as { copyTextureToTexture?: unknown }).copyTextureToTexture;
    }
    const depth = smoothing.depthNode.value;
    // Its depth texture has no size of its own until something is copied into it.
    const { depthTexture, width, height } = smoothing._historyRenderTarget;
    if (depthTexture && depth.width === width && depth.height === height)
      renderer.copyTextureToTexture(depth, depthTexture);
  };
  return { node, scaleTo: (scale: number) => void smoothing.beautyNode.setResolutionScale(scale) };
};
