import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'

// What a squad server is doing, as the server itself sees it, plus what SLM is doing to reach it. Four channels
// rather than one stream because they answer different questions: what SLM asked of it (rcon), what the game
// reported (log), what a player typed (command), and how SLM's own connections to it are faring (slm).
//
// `reqId` pairs a response with the command that asked for it. Commands are in flight concurrently and their
// responses do not come back in send order, so adjacency in the stream is not correlation.
//
// `dir` is always from the SERVER's point of view rather than ours: 'recv' is a command arriving at the game
// server and 'send' is the game server talking back. SLM reads this off its own rcon client, at the opposite end,
// and flips it -- so an emulated server and a real one read the same way.
//
// `issuer` is the display name of the user who ran the command from a console, set on the command and its response.
//
// The slm channel is the only one that says anything while a server is down, and the only one that can explain
// why. It never carries a password or an agent token: the endpoint an admin has to check is in `message`, and
// `detail` is the underlying failure, so neither has to quote a credential to be useful.
export type ConsoleEventInput =
	| { type: 'rcon'; dir: 'recv' | 'send'; body: string; time: number; reqId?: number; issuer?: string }
	| { type: 'log'; line: string; time: number }
	| { type: 'command'; player: string; channel: string; message: string; time: number }
	| { type: 'slm'; level: SlmLevel; message: string; detail?: string; time: number }

export const SLM_LEVEL = z.enum(['info', 'warn', 'error'])
export type SlmLevel = z.infer<typeof SLM_LEVEL>

// seq is stamped by the console system on the way into the buffer. It gives the client a stable key per event and
// lets a late subscriber tell backlog from live.
export type ConsoleEvent = ConsoleEventInput & { seq: number }

export const CONSOLE_CHANNEL = z.enum(['rcon', 'log', 'command', 'slm'])
export type ConsoleChannel = z.infer<typeof CONSOLE_CHANNEL>

// A console is a tail, not a transcript: a busy server produces log lines indefinitely and none of this is
// persisted, so old entries are dropped rather than growing the buffer forever. This is also the backlog a window
// opened mid-match starts from.
//
// Bounded by bytes as well as by count because the two limits catch different things: a ListPlayers response on a
// full server is tens of kilobytes, so 500 of those would be megabytes held per server whether or not anyone ever
// opens a console.
export const BUFFER_SIZE = 500

export const COMMAND_HISTORY_SIZE = 100
export const BUFFER_BYTES = 512 * 1024

// What the rcon tab can show besides commands run from a console. A request is SLM's own traffic: a command it
// sent, or the response to one. An event is a packet the server pushed unprompted, such as chat.
export type RconKind = 'user' | 'request' | 'event'
export function rconKind(event: Extract<ConsoleEvent, { type: 'rcon' }>): RconKind {
	if (event.issuer !== undefined) return 'user'
	return event.reqId === undefined ? 'event' : 'request'
}

export function eventSize(event: ConsoleEventInput): number {
	switch (event.type) {
		case 'rcon':
			return event.body.length
		case 'log':
			return event.line.length
		case 'command':
			return event.message.length + event.player.length
		case 'slm':
			return event.message.length + (event.detail?.length ?? 0)
	}
}

// The tick rate heartbeat, which every server emits on a timer and which never says anything. Named here rather
// than in the client because it describes the log format, not the presentation.
export const TICK_RATE_LINE = /Server Tick Rate:/

// A log chunk is not line-aligned: an sftp poll or a socket read can split a line anywhere. Whatever follows the
// last newline is the start of a line that has not finished arriving, so it is carried into the next chunk rather
// than printed as if it were whole.
export function splitChunk(partial: string, chunk: string): { lines: string[]; partial: string } {
	const parts = (partial + chunk).split('\n')
	const rest = parts.pop() ?? ''
	const lines: string[] = []
	for (const part of parts) {
		const line = part.replace(/\r$/, '')
		if (line.trim()) lines.push(line)
	}
	return { lines, partial: rest }
}

// The shells the console window writes terminal commands for. bash and zsh take the same commands.
export const TERMINAL_SHELL = z.enum(['posix', 'fish', 'powershell'])
export type TerminalShell = z.infer<typeof TERMINAL_SHELL>

export const TOKEN_VARIABLE = 'SLM_TOKEN'

// Shell commands that reach a server's console over the REST API with curl, reading the token from $SLM_TOKEN.
// `--no-progress-meter` rather than `-s`: curl draws its meter for `-T .` even under `-s`. PowerShell names
// `curl.exe` because Windows PowerShell aliases `curl` to Invoke-WebRequest.
export function terminalCommands(shell: TerminalShell, origin: string, serverId: string) {
	const base = `${origin}/api/v1/servers/${encodeURIComponent(serverId)}/console`
	const token = shell === 'powershell' ? `$env:${TOKEN_VARIABLE}` : `$${TOKEN_VARIABLE}`
	const curl = `${shell === 'powershell' ? 'curl.exe' : 'curl'} --no-progress-meter -N -H "Authorization: Bearer ${token}"`
	const commands = shell === 'powershell' ? `'ListPlayers', 'ListSquads'` : `printf 'ListPlayers\\nListSquads\\n'`
	return {
		session: `${curl} -T . ${base}/session`,
		script: `${commands} | ${curl} -T . ${base}/session`,
		logs: `${curl} ${base}/logs`,
	}
}

// stands in for a terminal token where one is shown rather than copied
export const REDACTED_TERMINAL_TOKEN = 'slm_tmp_••••••••'

// the statement that sets $SLM_TOKEN in this shell and the ones it starts
export function setTokenCommand(shell: TerminalShell, token: string) {
	switch (shell) {
		case 'posix':
			return `export ${TOKEN_VARIABLE}=${token}`
		case 'fish':
			return `set -gx ${TOKEN_VARIABLE} ${token}`
		case 'powershell':
			return `$env:${TOKEN_VARIABLE} = "${token}"`
		default:
			return assertNever(shell)
	}
}

// `command`, preceded by setting $SLM_TOKEN to `token`
export function withToken(shell: TerminalShell, token: string, command: string) {
	return `${setTokenCommand(shell, token)}; ${command}`
}
