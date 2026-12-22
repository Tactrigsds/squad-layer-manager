# MCP and the REST API

An MCP client such as Claude Desktop or Claude Code can read and change SLM through SLM's MCP server. Scripts can do
the same through the REST API. Both act as a user of SLM. A client connects in one of two ways:

- over OAuth: the client sends you to SLM to sign in and approve it. Use this for an MCP client that supports it.
- with an access token that you create in SLM and paste into the client's config. Use this for scripts and for MCP
  clients without OAuth support.

## Choosing what a client can do

When you approve a client or create a token, choose its access:

- _Full access_ allows everything your roles grant.
- _Read only_ allows reading anything your roles let you see, and changes nothing.
- _Custom_ allows only the permissions and servers you tick. Tick _Read only_ as well to refuse every change.

A client never gets more than your roles grant. If you lose a role, every client you connected loses it too. The
server list limits the permissions that act on a server, such as editing a queue or kicking a player. Permissions that
act on no server, such as querying history, are unaffected by it.

_Full access_ and _Read only_ include permissions that a later version of SLM adds, and servers added later. A
_Custom_ client includes them only while every permission, or every server, is ticked.

## Connecting an MCP client over OAuth

1. Add SLM's MCP URL to the client, without a token. The URL is your SLM address followed by `/mcp`, for example
   `https://slm.example.com/mcp`. With Claude Code:

   ```sh
   claude mcp add --transport http slm https://slm.example.com/mcp
   ```

2. The client opens SLM's _Connect an app_ page in your browser. Sign in if SLM asks you to.
3. Choose the client's access and press _Allow_.

The client renews its access on its own. A connection that goes unused for 30 days ends, and the client asks you to
approve it again.

The _MCP/API Access_ dialog in the user menu lists every connected client and token under _Clients_. Press _Edit
access_ on a row to change what the client can do, or _Revoke_ and then _Confirm Revoke_ to disconnect it. A client's
open streams end when its access changes, and it reconnects with the new access.

## Creating an access token

1. Open the user menu and choose _MCP/API Access_.
2. On the _MCP client_ tab, press _Create an access token_. On the _REST API_ tab, press _Create access token_.
3. Enter a name for the client the token is for, such as `deploy script`.
4. Choose the token's access and press _Create Token_.
5. Copy the token and store it where the client can read it. SLM shows the whole token only once.

Created from the _MCP client_ tab, the token comes with a Claude Code command and an MCP client config, with the token
and your SLM address filled in. Created from the _REST API_ tab, it comes with an example `curl` request.

Every token starts with `slm_pat_`. The _Clients_ list in _MCP/API Access_ shows the first 16 characters of each token and its
access, so a token in a config file can be matched to its row. A user can hold up to 25 tokens.

A token can do everything its access allows until it is revoked. Keep it as secret as a password.

To revoke a token, press _Revoke_ on its row under _Clients_, then _Confirm Revoke_. SLM refuses every request made with a revoked
token from that moment, and ends its open streams.

## Connecting an MCP client with a token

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
token. _MCP/API Access_ links to it. The [tool list for this version of
SLM](../../api/mcp-tools.json) can also be read here, without a server.

Each tool's description names the permissions the tool requires. A tool that reads a live value, such as a server's
status or the next layer, answers with the value at the time of the call.

## Using the REST API

The REST API is served under `/api/v1`. Send an access token, or an OAuth client's token, in an `Authorization: Bearer`
header.
`/api/v1/openapi.json` describes every endpoint, and can be loaded into an OpenAPI client or code generator. It can be
opened in a browser without a token, and _MCP/API Access_ links to it. `/api/v1/version` returns the version of SLM,
of the SLM API and of the plugin API. The [OpenAPI description for this version of SLM](../../api/openapi.json) can
also be read here, without a server.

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

| Status        | Meaning                                                                   |
| ------------- | ------------------------------------------------------------------------- |
| 200, 201, 204 | success                                                                   |
| 304           | `If-None-Match` matches the current `ETag`                                |
| 400           | the input is invalid; the body lists each problem                         |
| 401           | the token is missing, malformed, expired or revoked                       |
| 403           | the token's access lacks a permission, or is read only; the body names it |
| 404           | no such endpoint, or the request names something that does not exist      |
| 409           | the request conflicts with the current state, such as a running vote      |
| 412           | `If-Match` names an old version                                           |
| 422           | SLM refused the request; the body's `code` names the reason               |
| 429           | the token holds too many open streams                                     |

## API versions

The MCP server and the REST API are versioned together as the SLM API, with a version such as `1.2.0`. That version is
separate from the version of SLM and from the version of the plugin API. Every response from `/mcp` and `/api/v1` carries
it in an `SLM-API-Version` header. The `slm_version` tool and `GET /api/v1/version` return it as `apiVersion`, and the
OpenAPI description gives it as `info.version`.

The version follows [semver](https://semver.org):

- The major version moves when a change can break a client: a tool, endpoint or field is removed or renamed, an input
  becomes required or accepts less, a field of a response becomes optional or changes type, or a call needs a new
  permission.
- The minor version moves when something is added: a tool, an endpoint, an optional input, a field in a response, or a
  new `err:*` code.
- The patch version moves when a call is fixed to do what its description says.

A script written against `1.2.0` works with every later `1.x` version. Check the major version to detect a breaking
upgrade. Treat an `err:*` code the script does not recognise as a refusal, since a minor version can add one.

## Layers

Tools and endpoints name each layer by its text, the layer followed by each team's faction and unit:
`Gorodok_RAAS_v1:USA+CombinedArms:RGF+Armored`. Input accepts layer text everywhere.

The web app names layers by numbers instead. A REST request can ask for those numbers with `?layerIds=dense`. A number
names a layer only within the layer data SLM has loaded, and changes when SLM loads new layer data.
