---
audience: operators
kind: breaking
---

A plugin or script of your own that matches the `SLM_PLAYER_TIMED_OUT` app event must match `SLM_PLAYER_KICKED`
instead. A timeout is now a kick with a `timeout` property, holding `timeoutId`, `durationMs` and `expiresAt`, and its
one player is in `targets`. The upgrade converts the timeouts SLM has already recorded. A saved history query that
named the timeout event now names the kick event, so it also lists plain kicks.
