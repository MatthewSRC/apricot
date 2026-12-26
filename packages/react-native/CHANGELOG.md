# @apricotjs/react-native

## 0.2.1

### Patch Changes

- Updated dependencies [2a75c8b]
- Updated dependencies [2a75c8b]
- Updated dependencies [54e7f99]
  - @apricotjs/core@0.2.1

## 0.2.0

### Minor Changes

- `pathTrace` on `<Scene>`: a still view is path traced and denoised, like an offline render (WebGPU only).
- `occlusion={{ gi: … }}`: bounced light and reflections on screen, and a meter that sets exposure and white balance.
- `ease`: draws a little coarser while the camera moves where frames would come late. `maxFps` (default 60) caps a 120 Hz display: pass `Infinity` for the behaviour of 0.1.0.
- `cropReflector`, `setUnseen` and `keepUnclipped`: mirrors draw only their glass, hidden objects are left out, and a clipping group switches without compiling again.
- Models that embed the same image share one texture. Changing a loaded model's texture in place now changes it for all of them.
- `scene.compileAhead()` and `scene.settle()`: big changes compile in the background, without a frame that stalls.
- Needs react-native-webgpu 0.30 or newer, and works with Expo 58. The `android` prop of `<Scene>` now takes `backingView` in place of `surfaceType`, as react-native-webgpu does.

### Patch Changes

- Updated dependencies
  - @apricotjs/core@0.2.0

## 0.1.0

### Minor Changes

- First release: scenes, shapes and material presets, models with parts, joints and animations, cameras with views, framing and orbit, lights, daylight, lamps and shadows, instances, particles, paths and trips, vehicles, ground and water, placement with saved layouts, pictures of a scene, and a Jest mock. Documentation: https://matthiasbrandolin.dev/apricot

### Patch Changes

- Updated dependencies
  - @apricotjs/core@0.1.0
