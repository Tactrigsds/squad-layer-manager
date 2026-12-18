---
audience: users
kind: changed
---

On the history page, the types of events that SLM records start with `SLM_`, such as `SLM_PLAYER_TIMED_OUT`. The
game server's own event types keep their names, so no type names both an SLM action and a server event.

A saved query keeps the results it had. A query that picked a type both had, such as `PLAYER_KICKED`, now lists
`PLAYER_KICKED` and `SLM_PLAYER_KICKED`. An older link picks the new name for an SLM event type. In an older link,
`PLAYER_KICKED`, `PLAYER_WARNED`, `MAP_SET`, `SQUAD_DISBANDED` and `SQUAD_RENAMED` now match only the server's event.
