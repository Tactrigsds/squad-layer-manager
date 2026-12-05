---
audience: operators
kind: breaking
---

A plugin of your own does not load until its manifest declares plugin API 1.0. Set `apiVersion` to `^1.0` and repack it
with `pnpm plugin:pack`. Plugin API 1.0 adds a `fogOff` entry to the commands settings that `slm/systems/settings`
returns, and the `QUEUE_CHANGED` server event. Nothing else in the plugin API changed.

From 1.0 on, the plugin API version follows semver: a breaking change moves the major, an addition the minor, and a fix
the patch. A plugin that declares `^1.0` keeps loading on every later 1.x release.
