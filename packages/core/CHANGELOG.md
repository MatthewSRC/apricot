# @apricotjs/core

## 0.2.1

### Patch Changes

- With three r187 the shaders of what is in a `<Bundle>` are compiled in the background again. They were left for the first frame, which stopped everything until they were ready.
- A scene that leaves the screen frees what the shared renderer kept to draw its objects. With models that stay loaded, each scene that showed them left hundreds of GPU buffers behind.
- A scene with the meter (`occlusion={{ gi: … }}`) rests as soon as its picture stays the same. Where reading the picture back takes long, as on some phones, it kept drawing for seconds without anything moving.
- Shadows look at what is in a group marked `static` once, instead of before every frame. Take the mark off for a frame after changing something in it.

## 0.2.0

### Minor Changes

- `pathTrace` on `<Scene>`: a still view is path traced and denoised, like an offline render (WebGPU only).
- `occlusion={{ gi: … }}`: bounced light and reflections on screen, and a meter that sets exposure and white balance.
- `ease`: draws a little coarser while the camera moves where frames would come late. `maxFps` (default 60) caps a 120 Hz display: pass `Infinity` for the behaviour of 0.1.0.
- `cropReflector`, `setUnseen` and `keepUnclipped`: mirrors draw only their glass, hidden objects are left out, and a clipping group switches without compiling again.
- Models that embed the same image share one texture. Changing a loaded model's texture in place now changes it for all of them.
- `scene.compileAhead()` and `scene.settle()`: big changes compile in the background, without a frame that stalls.
- Needs react-native-webgpu 0.30 or newer, and works with Expo 58. The `android` prop of `<Scene>` now takes `backingView` in place of `surfaceType`, as react-native-webgpu does.

## 0.1.0

### Minor Changes

- First release: scenes, shapes and material presets, models with parts, joints and animations, cameras with views, framing and orbit, lights, daylight, lamps and shadows, instances, particles, paths and trips, vehicles, ground and water, placement with saved layouts, pictures of a scene, and a Jest mock. Documentation: https://matthiasbrandolin.dev/apricot
