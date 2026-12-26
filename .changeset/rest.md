---
"@apricotjs/core": patch
---

- A scene with the meter (`occlusion={{ gi: … }}`) rests as soon as its picture stays the same. Where reading the picture back takes long, as on some phones, it kept drawing for seconds without anything moving.
