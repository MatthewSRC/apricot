import { reflector } from "three/tsl";
import * as THREE from "three/webgpu";
import { describe, expect, it } from "vitest";
import { cropReflector, screenPart } from "../mirror";

const camera = () => {
  const eye = new THREE.PerspectiveCamera(60, 2, 0.05, 50);
  eye.coordinateSystem = THREE.WebGPUCoordinateSystem;
  eye.updateProjectionMatrix();
  return eye;
};

/** A mirror on the wall z = 0, seen from the room (z > 0), and what three's reflector asked the renderer to draw. */
const mirrored = (crop: boolean, place: (eye: THREE.PerspectiveCamera) => void) => {
  const eye = camera();
  place(eye);
  eye.updateMatrixWorld();
  const node = reflector();
  node.target.updateMatrixWorld();
  const glass = new THREE.Box3(new THREE.Vector3(0.4, 1, -0.01), new THREE.Vector3(1, 1.8, 0));
  if (crop) cropReflector(node.reflector, glass);
  const drawn: { camera: THREE.PerspectiveCamera; target: THREE.RenderTarget }[] = [];
  let target: THREE.RenderTarget | null = null;
  const renderer = {
    coordinateSystem: THREE.WebGPUCoordinateSystem,
    getDrawingBufferSize: (size: THREE.Vector2) => size.set(1000, 500),
    getRenderTarget: () => target,
    setRenderTarget: (next: THREE.RenderTarget | null) => {
      target = next;
    },
    getMRT: () => null,
    setMRT: () => {},
    render: (_: unknown, by: THREE.PerspectiveCamera) => {
      if (target) drawn.push({ camera: by, target });
    },
  };
  const before = eye.projectionMatrix.clone();
  (node.reflector as unknown as { updateBefore: (frame: unknown) => void }).updateBefore({
    scene: new THREE.Scene(),
    camera: eye,
    renderer,
    material: new THREE.Material(),
  });
  expect(eye.projectionMatrix.equals(before)).toBe(true);
  return { eye, drawn };
};

/** Where in the target's pixels a point of the room is drawn. */
const pixel = (
  { camera: by, target }: { camera: THREE.PerspectiveCamera; target: THREE.RenderTarget },
  p: THREE.Vector3,
) => {
  const at = p.clone().applyMatrix4(by.matrixWorldInverse).applyMatrix4(by.projectionMatrix);
  const { x, y, z: width, w: height } = target.viewport;
  return [x + (at.x / 2 + 0.5) * width, y + (0.5 - at.y / 2) * height];
};

describe("cropReflector", () => {
  const places: [string, (eye: THREE.PerspectiveCamera) => void][] = [
    ["straight on", (eye) => eye.position.set(0.7, 1.5, 3)],
    [
      "from aside, looking down",
      (eye) => {
        eye.position.set(-1.5, 1.7, 2);
        eye.lookAt(0.6, 1.2, 0);
      },
    ],
    [
      "tilted",
      (eye) => {
        eye.position.set(2, 1.2, 1.5);
        eye.up.set(0.2, 1, 0).normalize();
        eye.lookAt(0.5, 1.6, 0);
      },
    ],
  ];
  for (const [name, place] of places)
    it(`draws the same reflection, only the glass's part of it: ${name}`, () => {
      const whole = mirrored(false, place).drawn[0];
      const part = mirrored(true, place).drawn[0];
      const area = (t: THREE.RenderTarget) => t.viewport.z * t.viewport.w;
      expect(part.target.width).toBe(whole.target.width);
      expect(area(part.target)).toBeLessThan(area(whole.target) / 3);
      for (const p of [
        new THREE.Vector3(0.3, 1.4, 2),
        new THREE.Vector3(-1, 0.2, 4),
        new THREE.Vector3(1.4, 2.2, 1),
      ]) {
        const [x, y] = pixel(whole, p);
        const [u, v] = pixel(part, p);
        expect(u).toBeCloseTo(x, 3);
        expect(v).toBeCloseTo(y, 3);
      }
    });

  it("leaves out what is not in the glass", () => {
    const { camera: by } = mirrored(true, (eye) => eye.position.set(0.7, 1.4, 3)).drawn[0];
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(by.projectionMatrix, by.matrixWorldInverse),
      THREE.WebGPUCoordinateSystem,
    );
    expect(frustum.containsPoint(new THREE.Vector3(0.7, 1.4, 2))).toBe(true);
    expect(frustum.containsPoint(new THREE.Vector3(-2, 1.4, 2))).toBe(false);
  });

  it("draws nothing for a mirror that is out of the picture", () => {
    const { drawn } = mirrored(true, (eye) => {
      eye.position.set(0.7, 1.4, 3);
      eye.lookAt(8, 1.4, 2);
    });
    expect(drawn).toHaveLength(0);
  });
});

describe("screenPart", () => {
  it("is the whole picture when the box reaches behind the camera", () => {
    const eye = camera();
    eye.updateMatrixWorld();
    const box = new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    expect(screenPart(box, eye)).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
  });
});
