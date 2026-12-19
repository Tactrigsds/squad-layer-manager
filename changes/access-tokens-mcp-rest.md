---
audience: users
kind: added
---

AI assistants and scripts can use SLM through access tokens. An MCP client such as Claude Desktop or Claude Code
connects to `/mcp`, and a script calls the REST API under `/api/v1`. Both act as the user who created the token, with
the permissions that user's roles grant.

Open the user menu and choose _MCP/API Access_ to create, list and revoke tokens. SLM shows a new token once, when it is
created. The list shows the first characters of each token, so a token in a config file can be matched to its row.
After a token is created, the dialog shows a Claude Code command and an MCP client config with the token filled in.
The dialog also links to `/mcp/tools.json`, which lists the MCP tools, and to the REST API's OpenAPI description. The
_MCP and the REST API_ page of the guide describes how to connect a client.

A token also opens a server's console from a terminal with `curl`, to run RCON commands interactively or from a script,
or to stream the server's log lines. The terminal button in the console window lists the commands for bash, zsh, fish
and PowerShell, and can copy them with a temporary token that expires after 2 hours. The _Server console_ page of
the guide describes how.
