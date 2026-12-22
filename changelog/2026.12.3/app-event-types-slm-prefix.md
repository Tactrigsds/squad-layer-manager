---
audience: operators
kind: breaking
---

A plugin or script of your own that matches an SLM app event by its `type` must use the new names. Every app event
type starts with `SLM_`, such as `SLM_QUEUE_UPDATED` for `QUEUE_UPDATED`, and no app event shares a name with a server
event. The upgrade renames the events SLM has already recorded.

`PLAYER_KICKED`, `PLAYER_WARNED`, `MAP_SET`, `SQUAD_DISBANDED` and `SQUAD_RENAMED` now name only the server event. The
app event that SLM records for the same action is `SLM_PLAYER_KICKED`, and so on.
