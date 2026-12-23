---
audience: operators
kind: fixed
---

Deleting a server, which also happens when someone exits a tutorial, no longer stops SLM for up to half a minute.

The first boot after the upgrade builds four new database indexes before SLM starts. On a 2.4 GB database this
took 13 seconds and added 440 MB, about a fifth of the database's size.
