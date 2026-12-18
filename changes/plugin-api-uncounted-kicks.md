---
audience: operators
kind: breaking
---

A plugin of your own that kicks players with `kickPlayers` or `tryKickPlayers` must pass `{ counted, reason }` in
place of the reason. `counted: false` leaves the kick out of the players' admin incident counts.

Every kick, warn and other action against players now records whether it counts against them, and actions by plugins
appear on the player's timeline. The upgrade marks every earlier action by a plugin or by SLM as uncounted, and every
earlier action by an admin as counted.
