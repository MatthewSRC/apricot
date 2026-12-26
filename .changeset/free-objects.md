---
"@apricotjs/core": patch
---

- A scene that leaves the screen frees what the shared renderer kept to draw its objects. With models that stay loaded, each scene that showed them left hundreds of GPU buffers behind.
