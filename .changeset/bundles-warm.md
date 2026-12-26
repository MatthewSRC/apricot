---
"@apricotjs/core": patch
---

- With three r187 the shaders of what is in a `<Bundle>` are compiled in the background again. They were left for the first frame, which stopped everything until they were ready.
