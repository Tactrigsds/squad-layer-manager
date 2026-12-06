---
audience: operators
kind: added
minor: true
---

Plugin API 1.2 lets plugins react to SLM's app events as they are recorded, such as queue saves and votes, through
`AppEvents.events$`, and to saves of their own settings through `PluginConfig.changes`.
