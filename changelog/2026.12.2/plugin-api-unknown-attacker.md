---
audience: operators
kind: breaking
---

A plugin of your own needs `apiVersion: '^3.0'` in its manifest, or SLM refuses to start it. Plugin API 2.0 sends
`PLAYER_DIED` and `PLAYER_WOUNDED` events with no `attacker` when the server log names none, so a plugin that reads
`attacker` on those events must handle it being absent.

In plugin API 3.0, `getMatchEvents` can name a player who is not on a team: a squad's creator or an attacker who has
left the server, or a player who is kicked or chats before joining a team. That player's `teamId` is `null`. The
`creator` of a `SQUAD_CREATED` event is absent when SLM never recorded the creator, such as a squad whose creator
left before SLM saw the match.
