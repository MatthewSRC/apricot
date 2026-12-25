import * as THREE from "three/webgpu";
import { describe, expect, it } from "vitest";
import { ApricotScene } from "../scene";
import { SceneShadows, setShadow } from "../shadows";
import { setUnseen } from "../unseen";
import { manualScheduler } from "./helpers";

describe("setUnseen", () => {
  it("takes a mesh from the scene's camera, not from its copies (mirrors) nor from shadows", () => {
    const scene = new ApricotScene({ scheduler: manualScheduler().scheduler });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardNodeMaterial());
    const sun = new THREE.DirectionalLight();
    sun.position.set(1, 3, 1);
    // (The scene has lights of its own.)
    setShadow(sun, { cast: true });
    scene.scene.add(mesh, sun);
    const shadows = new SceneShadows(scene.scene);
    shadows.update(scene.camera);
    const redraws = shadows.redraws;
    const mirror = scene.camera.clone();
    expect(mirror).toBeInstanceOf(THREE.PerspectiveCamera);
    const drawnBy = (camera: THREE.Camera) => mesh.layers.test(camera.layers);
    expect([scene.camera, mirror, sun.shadow.camera].map(drawnBy)).toEqual([true, true, true]);
    expect(setUnseen(mesh, true)).toBe(true);
    expect([scene.camera, mirror, sun.shadow.camera].map(drawnBy)).toEqual([false, true, true]);
    // Its shadow is as it was: nothing to redraw.
    shadows.update(scene.camera);
    expect(shadows.redraws).toBe(redraws);
    expect(setUnseen(mesh, false)).toBe(false);
    expect(drawnBy(scene.camera)).toBe(true);
  });

  it("leaves what has a layer of its own alone", () => {
    const roof = new THREE.Mesh();
    setShadow(roof, { only: true });
    const mask = roof.layers.mask;
    expect(setUnseen(roof, true)).toBe(false);
    setUnseen(roof, false);
    expect(roof.layers.mask).toBe(mask);
  });
});
