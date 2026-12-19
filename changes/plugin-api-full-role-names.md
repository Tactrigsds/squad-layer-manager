---
audience: operators
kind: breaking
---

A plugin of your own needs `apiVersion: '^7.0'` in its manifest, or SLM refuses to start it. In this plugin API, a
player's `role` is the full name Squad reports, such as `USA_Rifleman_01`, rather than the short name `Rifleman`.
Events SLM recorded before this version keep the short name, so a plugin that reads `role` from past events must
handle both forms.
