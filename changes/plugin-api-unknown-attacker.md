---
audience: operators
kind: breaking
---

A plugin of your own needs `apiVersion: '^2.1'` in its manifest, or SLM refuses to start it. Plugin API 2.0 sends
`PLAYER_DIED` and `PLAYER_WOUNDED` events with no `attacker` when the server log names none, so a plugin that reads
`attacker` on those events must handle it being absent.
