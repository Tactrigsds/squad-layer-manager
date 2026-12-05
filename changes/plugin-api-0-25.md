---
audience: operators
kind: breaking
---

A plugin of your own does not load until its manifest declares plugin API 0.25. Set `apiVersion` to `^0.25` and repack it with `pnpm plugin:pack`. The commands settings that `slm/systems/settings` returns gained a `fogOff` entry, and nothing else in the plugin API changed. The tt-slm-plugins set ships an updated release alongside this one.
