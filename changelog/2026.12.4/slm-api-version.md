---
audience: users
kind: added
---

The MCP server and the REST API have a version of their own, starting at 1.0.0.

Every response from `/mcp` and `/api/v1` carries it in an `SLM-API-Version` header, and the `slm_version` tool and
`GET /api/v1/version` return it as `apiVersion`. A change that can break a client moves the major version. The OpenAPI
description's `info.version` is now this version instead of the version of SLM. The _MCP and the REST API_ guide
describes when each part of the version moves.
