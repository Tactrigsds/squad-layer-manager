---
audience: operators
kind: breaking
---

A plugin of your own that reads `RESET` server events or calls `getCurrTeams` must change for plugin API 8.0. SLM no
longer emits `RESET`. Each roster change arrives as its own event, such as `PLAYER_CONNECTED` or `SQUAD_CREATED`.

- A `NEW_GAME` lists the players a match starts with. After a roll these are the players who stayed connected, with
  no team or squad.
- A change that SLM finds when it checks the roster after a roll or an RCON reconnect carries `resync: true`. A
  `ROSTER_SYNCED` event follows these changes.
- `getCurrTeams` returns `{ teams, settled }`. `settled` is false from a roll or a reconnect until `ROSTER_SYNCED`.

Matches recorded before this version still hold `RESET` events. A plugin that reads past matches must handle both
forms.
