---
audience: operators
kind: added
---

Plugin API 8.0 adds the `SLM_API_TOKEN_CHANGED` app event, recorded when a user creates an access token, changes its access or revokes it, and
`SLM_OAUTH_GRANT_CHANGED`, recorded when a user connects an app over OAuth, changes its access or disconnects it. A plugin of
your own that switches over an app event's `type` needs a default branch rather than `assertNever()`, since later
versions may add event types without a major version. `editSaved` in `slm/systems/layer-queue` now also returns the
queue's new `version` when it succeeds.
