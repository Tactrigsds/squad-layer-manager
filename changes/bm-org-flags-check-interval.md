---
audience: operators
kind: changed
minor: true
---

SLM checks your BattleMetrics organization's list of flags every 15 minutes instead of every two. A flag created or deleted on BattleMetrics now reaches SLM within 17 minutes, and SLM spends about half as many BattleMetrics requests on flags.
