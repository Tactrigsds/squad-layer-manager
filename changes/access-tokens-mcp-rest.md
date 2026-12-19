---
audience: users
kind: added
---

AI assistants and scripts can use SLM through access tokens. An MCP client such as Claude Desktop or Claude Code
connects to `/mcp`, and a script calls the REST API under `/api/v1`. Both act as the user who created the token, with
the permissions that user's roles grant.

Open the user menu and choose _Access Tokens_ to create, list and revoke tokens. SLM shows a new token once, when it is
created. The list shows the first characters of each token, so a token in a config file can be matched to its row.
The _MCP and the REST API_ page of the guide describes how to connect a client.
