# Server console

The server console displays a Squad server's raw traffic as SLM receives it, and runs RCON commands on the server. Use
the console when the dashboard does not match what is happening on the server.

Open it from **Server Actions -> Server Console**.

To keep the console open beside the game or another tab, click the popout button at the top of the console window. The
console moves to a browser window of its own, which can be moved to another screen.

![the console, showing a switch-request trade as RCON commands and log lines](../../images/operations/server_console.png)

## Channels

- **RCON**: RCON commands and the server's responses.
- **Logs**: the server's log lines.
- **Player Commands**: every chat message.
- **Connection**: SLM's attempts to connect to the server, with the error behind each failure.

## Running commands

Type an RCON command into the box at the bottom of the RCON tab and press Enter. Press Up and Down to step through
earlier commands. SLM records every command run from the console in the audit log and in the server's activity feed.

## From a terminal

The console can be used from a terminal with `curl`. The commands read a token from the `SLM_TOKEN` environment
variable.

Click the terminal button at the top of the console window to list the commands for this server. Pick your shell: bash
or zsh, fish, or PowerShell on Windows. SLM remembers the choice in this browser.

A temporary token opens only this server's console, acts as you, and expires after 2 hours. A session opened before
then keeps running. The first command sets `SLM_TOKEN` to a temporary token. Its preview hides the token, and the copy
holds it. The other commands each have two copy buttons:

- **Copy** copies the command as shown. It needs `SLM_TOKEN` set, either by the first command or to an access token.
  [MCP and the REST API](../connecting/mcp_and_rest.md) describes how to create an access token.
- **Copy with a temporary token** puts a line before the command that sets `SLM_TOKEN` to a temporary token.

The examples below are for bash and zsh.

To run commands interactively, start a session and type one RCON command per line:

```sh
curl --no-progress-meter -N -T . -H "Authorization: Bearer slm_pat_..." \
	https://slm.example.com/api/v1/servers/my-server/console/session
```

SLM prints each command after a `>`, followed by the server's response. A refused command is printed after a `!`. Press
Ctrl-D to end the session. To keep a history of earlier commands, put `rlwrap` in front of `curl`.

To run commands from a script, pipe them in. The session ends once every command has answered:

```sh
printf 'ListPlayers\nListSquads\n' | curl --no-progress-meter -N -T . -H "Authorization: Bearer slm_pat_..." \
	https://slm.example.com/api/v1/servers/my-server/console/session
```

To stream the server's log lines, request `/console/logs`:

```sh
curl --no-progress-meter -N -H "Authorization: Bearer slm_pat_..." \
	https://slm.example.com/api/v1/servers/my-server/console/logs | grep --line-buffered 'Join succeeded'
```

The session and the log stream take these options in the query string:

| Option                 | Effect                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| `format=json`          | Prints one JSON object per line instead of text.                                                               |
| `backlog=false`        | Skips the recent lines and prints only new output.                                                             |
| `channels=log,command` | Session only. Streams these [channels](#channels) alongside the responses: `rcon`, `log`, `command` and `slm`. |
| `follow=true`          | Session only. Keeps streaming the channels after the input ends.                                               |

`curl` sends each command as soon as it is typed. A reverse proxy in front of SLM that buffers request bodies holds
every command back until the session ends. On nginx, set `proxy_request_buffering off` and `proxy_http_version 1.1`
for `/api/v1/`.

## Permissions

| Permission                   | Grants                                        |
| ---------------------------- | --------------------------------------------- |
| `squad-server:view-console`  | Reading the console                           |
| `squad-server:write-console` | Reading the console and running RCON commands |

Raw log lines carry player IPs, Steam and EOS ids, and admin chat. Grant `squad-server:view-console` only to people who
debug the server.

A command run from the console bypasses every other SLM permission. Grant `squad-server:write-console` only to people
who could be trusted with the RCON password.

No role holds either permission until an admin grants it.
