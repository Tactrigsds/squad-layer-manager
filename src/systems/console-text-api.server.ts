// The server console as plain text, for a terminal with curl as the client.
//
// A session takes RCON commands one per line in the request body and answers each on the response while the body
// is still arriving, so `curl -T .` reading from a terminal works as a REPL and reading from a pipe works as a script.
// Commands run one at a time, in order. A reverse proxy that buffers request bodies holds every command back until
// the body ends.
//
// The log tail streams the server's log lines and nothing else.
//
// Both accept an access token, or a terminal token minted for the server (terminal-tokens.server.ts). Both run the
// same procedures as the console window, through ExposedApi.invoke, so access, validation and the
// SLM_RCON_COMMAND_RUN app event are the same as there. Both count against the token's stream limit.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ServerResponse } from 'node:http'

import * as Prom from '@/lib/promise-utils'
import { assertNever } from '@/lib/type-guards'
import type * as CS from '@/models/context-shared.models'
import * as EXP from '@/models/procedure-exposure.models'
import * as SC from '@/models/server-console.models'
import * as SM from '@/models/squad.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context'
import { initModule } from '@/server/logger'
import * as ApiTokens from '@/systems/api-tokens.server'
import * as ExposedApi from '@/systems/exposed-api.server'
import * as Rbac from '@/systems/rbac.server'
import * as RestApi from '@/systems/rest-api.server'
import * as Settings from '@/systems/settings.server'
import * as TerminalTokens from '@/systems/terminal-tokens.server'

const module = initModule('console-text-api')
let log!: CS.Logger

export function setup() {
	log = module.getLogger()
}

const FORMATS = ['text', 'json'] as const
type Format = (typeof FORMATS)[number]

// A client that stops reading while a busy server keeps logging would otherwise grow the response buffer forever
const MAX_UNSENT_BYTES = 4 * 1024 * 1024

type Opened = {
	ctx: C.OrpcBase
	serverId: string
	format: Format
	res: ServerResponse
	end: (reason?: string) => void
}

export function register(instance: FastifyInstance, requestCtx: (req: FastifyRequest) => C.FastifyRequestFull) {
	instance.route({
		method: ['PUT', 'POST'],
		url: `${EXP.REST_PREFIX}/servers/:serverId/console/session`,
		handler: (req, reply) => session(requestCtx(req), req, reply),
	})
	instance.get(`${EXP.REST_PREFIX}/servers/:serverId/console/logs`, (req, reply) => logs(requestCtx(req), req, reply))
	describeOperations()
}

// adds the console endpoints to the OpenAPI description, which the docs build publishes too
export function describeOperations() {
	const serverId = { name: 'serverId', in: 'path', required: true, schema: { type: 'string' } }
	const format = { name: 'format', in: 'query', required: false, schema: { type: 'string', enum: FORMATS, default: 'text' } }
	const backlog = {
		name: 'backlog',
		in: 'query',
		required: false,
		description: 'Start with the recent tail.',
		schema: { type: 'boolean', default: true },
	}
	const textStream = (description: string) => ({
		200: { description, content: { 'text/plain': {}, 'application/x-ndjson': {} } },
		'4XX': { description: 'Refused, with an err:* code in the body' },
	})
	const sessionOperation = {
		operationId: 'serverConsole.session',
		description:
			'Run RCON commands, one per line of the request body, while the response streams each answer back. Send the body as it is typed, as `curl -T .` does, to use it interactively. The response ends once the body has ended and every command has answered, unless follow is set.',
		parameters: [
			serverId,
			format,
			{
				name: 'channels',
				in: 'query',
				required: false,
				description: 'Console channels to stream alongside the answers, comma-separated.',
				schema: { type: 'array', items: { type: 'string', enum: SC.CONSOLE_CHANNEL.options } },
				style: 'form',
				explode: false,
			},
			backlog,
			{
				name: 'follow',
				in: 'query',
				required: false,
				description: 'Keep streaming the channels after the body ends.',
				schema: { type: 'boolean', default: false },
			},
		],
		requestBody: { required: true, content: { 'text/plain': {} } },
		responses: textStream('Each command followed by its answer, and the events of the channels asked for'),
	}
	RestApi.addOpenApiOperations('/servers/{serverId}/console/session', {
		put: sessionOperation,
		post: { ...sessionOperation, operationId: 'serverConsole.session__2' },
	})
	RestApi.addOpenApiOperations('/servers/{serverId}/console/logs', {
		get: {
			operationId: 'serverConsole.logs',
			description: "Stream the server's log lines.",
			parameters: [serverId, format, backlog],
			responses: textStream('One log line per line'),
		},
	})
}

async function session(reqCtx: C.FastifyRequestFull, req: FastifyRequest, reply: FastifyReply) {
	const query = req.query as Record<string, string | undefined>
	const channels = parseChannels(query.channels)
	if (channels === 'invalid') {
		return RestApi.sendError(reply, 400, { code: 'err:bad-channels', allowed: SC.CONSOLE_CHANNEL.options })
	}
	const opened = await open(reqCtx, req, reply, channels.length > 0)
	if (!opened) return
	const { ctx, serverId } = opened

	const execute = ExposedApi.byPath('serverConsole.execute')!
	const watched =
		channels.length > 0
			? pump(opened, { serverId, channels, backlog: query.backlog !== 'false' }, (event) =>
					// the session prints its own commands' responses itself
					event.type === 'rcon' && event.issuer === ctx.user.displayName ? null : event,
				)
			: null

	const run = async (command: string) => {
		let outcome: ExposedApi.Outcome
		try {
			outcome = ExposedApi.outcomeOf(await ExposedApi.invoke(ctx, execute, { serverId, command }, 'snapshot'))
		} catch (err) {
			outcome = ExposedApi.outcomeOfThrown(err)
		}
		if (opened.format === 'json') {
			const result = outcome.ok
				? { ok: true, response: (outcome.value as { response: string }).response }
				: { ok: false, error: outcome.body }
			return write(opened, JSON.stringify({ type: 'response', command, ...result }) + '\n')
		}
		if (!outcome.ok) return write(opened, `> ${command}\n! ${describeError(outcome.body)}\n`)
		const response = (outcome.value as { response: string }).response.replace(/\n+$/, '')
		write(opened, `> ${command}\n${response}\n`)
	}

	const readCommands = async () => {
		req.raw.setEncoding('utf8')
		let partial = ''
		for await (const chunk of req.raw as AsyncIterable<string>) {
			const split = SC.splitChunk(partial, chunk)
			partial = split.partial
			if (partial.length > SM.RCON_MAX_BUF_LEN) return opened.end(`command longer than ${SM.RCON_MAX_BUF_LEN} bytes`)
			for (const line of split.lines) {
				if (ctx.signal.aborted) return
				await run(line.trim())
			}
		}
		if (partial.trim() && !ctx.signal.aborted) await run(partial.trim())
	}

	try {
		await readCommands()
	} catch (err) {
		if (!ctx.signal.aborted) {
			log.error({ err }, 'console session failed')
			opened.end('internal error')
		}
	}

	if (watched && query.follow === 'true') await watched
	opened.end()
	await watched
}

async function logs(reqCtx: C.FastifyRequestFull, req: FastifyRequest, reply: FastifyReply) {
	const query = req.query as Record<string, string | undefined>
	const opened = await open(reqCtx, req, reply, true)
	if (!opened) return
	await pump(opened, { serverId: opened.serverId, channels: ['log'], backlog: query.backlog !== 'false' }, (event) => event)
	opened.end()
}

// Authenticates the request, checks the server and the query, and starts the response. Answers the request itself and
// returns null when it refuses.
async function open(reqCtx: C.FastifyRequestFull, req: FastifyRequest, reply: FastifyReply, watches: boolean): Promise<Opened | null> {
	const { serverId } = req.params as { serverId: string }
	const auth = await authenticate(reqCtx, serverId)
	if (auth.code !== 'ok') {
		RestApi.sendUnauthorized(reply, auth)
		return null
	}
	const query = req.query as Record<string, string | undefined>
	const format = (query.format ?? 'text') as Format
	if (!FORMATS.includes(format)) {
		RestApi.sendError(reply, 400, { code: 'err:bad-format', allowed: FORMATS })
		return null
	}
	if (!Settings.listServerEntries().some((entry) => entry.id === serverId)) {
		RestApi.sendError(reply, 404, { code: 'err:server-not-found', serverId })
		return null
	}
	if (watches) {
		const denied = await Rbac.tryDenyProcedureAccess(auth.ctx, 'serverConsole.watch', { serverId })
		if (denied) {
			RestApi.sendError(reply, 403, denied)
			return null
		}
	}
	const release = RestApi.acquireStream(auth.streamKey)
	if (!release) {
		RestApi.sendTooManyStreams(reply)
		return null
	}

	const closed = new AbortController()
	const ctx: C.OrpcBase = { ...auth.ctx, signal: Prom.anySignal(auth.ctx.signal, closed.signal)! }
	reply.hijack()
	const res = reply.raw
	res.writeHead(200, {
		'Content-Type': format === 'json' ? 'application/x-ndjson; charset=utf-8' : 'text/plain; charset=utf-8',
		'Cache-Control': 'no-cache',
		'X-Accel-Buffering': 'no',
	})
	// writeHead holds the headers back until the first write, and a session writes nothing until a command answers
	res.flushHeaders()
	// The request ending is not the client leaving: a session's request ends when its input does
	res.once('close', () => closed.abort(new DOMException('client disconnected', 'AbortError')))

	let ended = false
	const opened: Opened = {
		ctx,
		serverId,
		format,
		res,
		end: (reason) => {
			if (ended) return
			ended = true
			if (reason && !res.writableEnded && !res.destroyed) {
				res.write(format === 'json' ? JSON.stringify({ type: 'end', reason }) + '\n' : `! ${reason}\n`)
			}
			release()
			closed.abort(new DOMException('response ended', 'AbortError'))
			res.end()
		},
	}
	ctx.signal.addEventListener('abort', () => opened.end(), { once: true })
	return opened
}

// An access token, or a terminal token minted for this server. `streamKey` is what the stream limit counts against.
async function authenticate(
	reqCtx: C.FastifyRequestFull,
	serverId: string,
): Promise<{ code: 'ok'; ctx: C.OrpcBase; streamKey: string } | ExposedApi.Unauthorized> {
	const bearer = /^Bearer\s+(\S+)$/i.exec(reqCtx.req.headers.authorization ?? '')?.[1]
	if (!bearer || !TerminalTokens.isTerminalToken(bearer)) {
		const auth = await ExposedApi.authenticate(reqCtx)
		return auth.code === 'ok' ? { code: 'ok', ctx: auth.ctx, streamKey: auth.credentialId } : auth
	}
	const minted = TerminalTokens.verify(bearer, serverId)
	if (!minted) return { code: 'unauthorized:not-found' }
	const owner = await ApiTokens.tokenOwner(reqCtx, minted.userId)
	if (owner.code !== 'ok') return owner
	const caller = `terminal-token:${minted.userId}`
	return { code: 'ok', ctx: ExposedApi.callContext(reqCtx, owner.user, caller), streamKey: caller }
}

// Writes the console's events to the response until the client leaves, the user loses access, or the console's
// channel closes because the server was deleted. `map` drops an event by returning null.
async function pump(
	opened: Opened,
	input: { serverId: string; channels: SC.ConsoleChannel[]; backlog: boolean },
	map: (event: SC.ConsoleEvent) => SC.ConsoleEvent | null,
) {
	const watch = ExposedApi.byPath('serverConsole.watch')!
	const iterator = (await ExposedApi.invoke(opened.ctx, watch, input, 'stream')) as AsyncIterator<unknown>
	try {
		while (!opened.ctx.signal.aborted) {
			const next = await iterator.next()
			if (next.done) return opened.end('the server was removed')
			if (RBAC.isPermissionDenied(next.value)) return opened.end('access to the console was revoked')
			const batch = next.value as { events: SC.ConsoleEvent[] }
			let out = ''
			for (const raw of batch.events) {
				const event = map(raw)
				if (event) out += formatEvent(event, opened.format, input.channels) + '\n'
			}
			if (out) write(opened, out)
		}
	} catch (err) {
		if (!opened.ctx.signal.aborted) {
			log.error({ err }, 'console stream failed')
			opened.end('internal error')
		}
	} finally {
		await iterator.return?.()
	}
}

function write(opened: Opened, text: string) {
	if (opened.res.writableEnded || opened.res.destroyed) return
	if (opened.res.writableLength > MAX_UNSENT_BYTES) return opened.end('the client fell too far behind')
	opened.res.write(text)
}

// A log tail prints the bare lines, so its output reads like the log file. Anything mixing channels tags each event
// with the channel it came from.
function formatEvent(event: SC.ConsoleEvent, format: Format, channels: SC.ConsoleChannel[]): string {
	if (format === 'json') return JSON.stringify(event)
	switch (event.type) {
		case 'log':
			return channels.length === 1 ? event.line : `[log] ${event.line}`
		case 'command':
			return `[${event.channel}] ${event.player}: ${event.message}`
		case 'slm':
			return `[slm ${event.level}] ${event.message}${event.detail ? `: ${event.detail}` : ''}`
		case 'rcon': {
			const arrow = event.dir === 'recv' ? '>' : '<'
			return `[rcon ${arrow}${event.issuer ? ` ${event.issuer}` : ''}] ${event.body.replace(/\n+$/, '')}`
		}
		default:
			return assertNever(event)
	}
}

function parseChannels(raw: string | undefined): SC.ConsoleChannel[] | 'invalid' {
	if (!raw) return []
	const parsed = SC.CONSOLE_CHANNEL.array().safeParse(raw.split(','))
	return parsed.success ? parsed.data : 'invalid'
}

function describeError(body: { code: string; msg?: unknown }) {
	return typeof body.msg === 'string' ? `${body.code}: ${body.msg}` : body.code
}
