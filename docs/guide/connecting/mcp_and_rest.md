# MCP and the REST API

An MCP client such as Claude Desktop or Claude Code can read and change SLM through SLM's MCP server. Scripts can do
the same through the REST API. Both act as the user who created the access token, with the permissions that user's
roles grant.

## Creating an access token

1. Open the user menu and choose _MCP/API Access_.
2. Enter a name for the client the token is for, such as `Claude Desktop`, and press _Create Token_.
3. Copy the token and store it where the client can read it. SLM shows the whole token only once.

After a token is created, _MCP/API Access_ shows a Claude Code command and an MCP client config with the token and your
SLM address filled in. Copy either one into your client.

Every token starts with `slm_pat_`. The list in _MCP/API Access_ shows the first 16 characters of each token, so a token
in a config file can be matched to its row. A user can hold up to 25 tokens.

A token can do anything its user can do in SLM. Keep it as secret as a password.

To revoke a token, press _Revoke_ on its row, then _Confirm Revoke_. SLM refuses every request made with a revoked
token from that moment, and ends its open streams.

## Connecting an MCP client

The MCP server's URL is your SLM address followed by `/mcp`, for example `https://slm.example.com/mcp`. The client
sends the token in an `Authorization: Bearer` header.

With Claude Code:

```sh
claude mcp add --transport http slm https://slm.example.com/mcp --header "Authorization: Bearer slm_pat_..."
```

With a client configured by JSON:

```json
{
	"mcpServers": {
		"slm": {
			"type": "http",
			"url": "https://slm.example.com/mcp",
			"headers": { "Authorization": "Bearer slm_pat_..." }
		}
	}
}
```

`/mcp/tools.json` lists every tool with its description and input schema, and can be opened in a browser without a
token. The _Connecting a client_ section of _MCP/API Access_ links to it.

Each tool's description names the permissions the tool requires. A tool that reads a live value, such as a server's
status or the next layer, answers with the value at the time of the call.

## Using the REST API

The REST API is served under `/api/v1`. Send the token in an `Authorization: Bearer` header.
`/api/v1/openapi.json` describes every endpoint, and can be loaded into an OpenAPI client or code generator. It can be
opened in a browser without a token, and _MCP/API Access_ links to it.

```sh
curl -H "Authorization: Bearer slm_pat_..." https://slm.example.com/api/v1/servers/my-server/queue
```

### Input

A `GET` or `DELETE` request takes its input from the path and the query string. Any other request takes it from the
path and a JSON body. In the query string, numbers and booleans are written as text (`?limit=5`), a list as a JSON
array or as comma-separated values, and an object as JSON. A body field may not repeat a field of the path.

### Live values

An endpoint over a live value, such as `/servers/{serverId}` or `/servers/{serverId}/console`, answers with
server-sent events. The first event carries the current value, and each later event carries a change. To get only the
current value as JSON, add `?snapshot` or send `Accept: application/json`.

A token may hold 8 streams open at once. SLM refuses a ninth with status 429.

### Editing the queue without overwriting other edits

`GET /servers/{serverId}/queue` returns an `ETag` header naming the queue's version. Send that value as `If-Match` on a
queue write. SLM refuses the write with status 412 if the queue has changed since it was read. Read the queue again and
retry. A write without `If-Match` applies to the queue as it is.

```sh
curl -X POST https://slm.example.com/api/v1/servers/my-server/queue/items \
	-H "Authorization: Bearer slm_pat_..." -H 'If-Match: "5f2a91c0-12"' \
	-H 'Content-Type: application/json' -d '{"layerIds": ["Gorodok_RAAS_v1:USA+CombinedArms:RGF+Armored"]}'
```

### Status codes

| Status        | Meaning                                                              |
| ------------- | -------------------------------------------------------------------- |
| 200, 201, 204 | success                                                              |
| 304           | `If-None-Match` matches the current `ETag`                           |
| 400           | the input is invalid; the body lists each problem                    |
| 401           | the token is missing, malformed or revoked                           |
| 403           | the user lacks a permission; the body names it                       |
| 404           | no such endpoint, or the request names something that does not exist |
| 409           | the request conflicts with the current state, such as a running vote |
| 412           | `If-Match` names an old version                                      |
| 422           | SLM refused the request; the body's `code` names the reason          |
| 429           | the token holds too many open streams                                |

## Layers

Tools and endpoints name each layer by its text, the layer followed by each team's faction and unit:
`Gorodok_RAAS_v1:USA+CombinedArms:RGF+Armored`. Input accepts layer text everywhere.

The web app names layers by numbers instead. A REST request can ask for those numbers with `?layerIds=dense`. A number
names a layer only within the layer data SLM has loaded, and changes when SLM loads new layer data.
