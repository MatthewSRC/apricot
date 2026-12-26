import type * as THREE from "three/webgpu";

type Clipping = { cacheKey: string } | null;
type Draw = (
  object: THREE.Object3D,
  material: THREE.Material,
  scene: THREE.Scene,
  camera: THREE.Camera,
  lights: unknown,
  group: unknown,
  clipping: Clipping,
  passId: string | null,
) => unknown;
type Drawing = {
  _renderObjectDirect: Draw;
  _createObjectPipeline: Draw;
  _handleObjectFunction: unknown;
  __keepsUnclipped?: true;
};

const UNCLIPPED = "unclipped";

/** Whether what is drawn with `clipping`, three's clipping context, is cut by no plane. */
export const isUnclipped = (clipping: { cacheKey: string } | null | undefined) =>
  clipping === null || clipping === undefined || clipping.cacheKey === "";

/**
 * Keeps what three made to draw an object inside a clipping group, and what it made to draw it with the group
 * switched off (`enabled` false), side by side. three keeps one per object, and throws it away when the group is
 * switched: every shader under it is built again each time. Cutting planes cost: a shader that may drop a pixel
 * keeps the GPU from skipping what is hidden, so a group that cuts nothing for a while is better off, and with
 * this going back and forth builds nothing. Does nothing to a renderer without these, such as a test double.
 */
export const keepUnclipped = (renderer: unknown) => {
  const drawing = renderer as Drawing;
  if (
    typeof drawing?._renderObjectDirect !== "function" ||
    typeof drawing._createObjectPipeline !== "function" ||
    drawing.__keepsUnclipped
  )
    return;
  const apart = (draw: Draw): Draw =>
    function (this: unknown, object, material, scene, camera, lights, group, clipping, passId) {
      // The two are told apart by the name of the pass they are drawn in.
      const pass = isUnclipped(clipping) ? (passId ? `${UNCLIPPED}:${passId}` : UNCLIPPED) : passId;
      return draw.call(this, object, material, scene, camera, lights, group, clipping, pass);
    };
  const direct = drawing._renderObjectDirect;
  drawing._renderObjectDirect = apart(direct);
  drawing._createObjectPipeline = apart(drawing._createObjectPipeline);
  if (drawing._handleObjectFunction === direct) drawing._handleObjectFunction = drawing._renderObjectDirect;
  drawing.__keepsUnclipped = true;
};
