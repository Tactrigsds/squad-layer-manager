---
audience: operators
kind: changed
---

The upgrade rewrites the recorded player names and cannot be undone. Back up the database before upgrading.

The migration splits each player's clan tag from their name, and deletes the name history entries that only put a
tag on, took it off or changed its spacing. Expect it to remove most of that history. In the `players` table, the
`usernameNoTag` column is replaced by `name` and `tag`, so a script of your own that reads `usernameNoTag` must read
`name` instead.
