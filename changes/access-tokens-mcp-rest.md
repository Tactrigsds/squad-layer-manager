---
audience: users
kind: added
---

AI assistants and scripts can use SLM. An MCP client such as Claude Desktop or Claude Code connects to `/mcp`, and a
script calls the REST API under `/api/v1`. Each acts as the user who connected it.

An MCP client that supports OAuth sends you to SLM to sign in and approve it. Other clients and scripts use an access
token, created from _MCP/API Access_ in the user menu. A new token comes with a Claude Code command and an MCP client
config, or an example `curl` request, with the token filled in. The dialog links to `/mcp/tools.json` and the REST
API's OpenAPI description.

Each connection can be limited to read only, or to chosen permissions and servers. It never gets more than its user's
roles grant. _MCP/API Access_ lists your tokens and connected apps, and changes their access or revokes them. The _MCP and the REST API_ page of
the guide describes how to connect a client.

A token also opens a server's console from a terminal with `curl`, to run RCON commands interactively or from a script,
or to stream the server's log lines. The terminal button in the console window lists the commands for bash, zsh, fish
and PowerShell, and can copy them with a temporary token that expires after 2 hours. The _Server console_ page of
the guide describes how.
