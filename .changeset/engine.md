---
"@apricotjs/react-native": minor
"@apricotjs/core": minor
---

- `pathTrace` on `<Scene>`: a still view is path traced and denoised, like an offline render (WebGPU only).
- `occlusion={{ gi: … }}`: bounced light and reflections on screen, and a meter that sets exposure and white balance.
- `ease`: draws a little coarser while the camera moves where frames would come late. `maxFps` (default 60) caps a 120 Hz display: pass `Infinity` for the behaviour of 0.1.0.
- `cropReflector`, `setUnseen` and `keepUnclipped`: mirrors draw only their glass, hidden objects are left out, and a clipping group switches without compiling again.
- Models that embed the same image share one texture. Changing a loaded model's texture in place now changes it for all of them.
- `scene.compileAhead()` and `scene.settle()`: big changes compile in the background, without a frame that stalls.
