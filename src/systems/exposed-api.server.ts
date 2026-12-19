// The procedures PROCEDURE_EXPOSURE exposes, resolved against the router once at startup, and the one way the MCP
// server and the REST API call them. A call goes through oRPC's `call` with the procedure's path, so it runs the
// procedure's own middleware: the layer data check, PROCEDURE_ACCESS, and the denial app event. Inputs are validated by
// the procedure's own schema.

import { call, isProcedure, ORPCError } from '@orpc/server'
import type { AnyProcedure } from '@orpc/server'

import { createId } from '@/lib/id'
import * as Prom from '@/lib/promise-utils'
import { z } from '@/lib/zod'
import type * as CS from '@/models/context-shared.models'
import * as PA from '@/models/procedure-access.models'
import { Expose, PROCEDURE_EXPOSURE } from '@/models/procedure-exposure.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context'
import { initModule } from '@/server/logger'
import { orpcAppRouter } from '@/server/orpc-app-router'
import * as ApiTokens from '@/systems/api-tokens.server'

const module = initModule('exposed-api')
let log!: CS.Logger

const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor

export type Call = {
	path: PA.ProcedurePath
	pathSegments: string[]
	procedure: AnyProcedure
	name: string
	description: string
	kind: Expose.Kind
	destructive: boolean
	stream: boolean
	inputSchema: Record<string, unknown>
	snapshot: (first: unknown) => unknown
	mcp: boolean
}

let calls: Call[] = []
const callsByPath = new Map<string, Call>()
const callsByName = new Map<string, Call>()

export function setup() {
	log = module.getLogger()
	calls = []
	for (const [path, entry] of Object.entries(PROCEDURE_EXPOSURE) as [PA.ProcedurePath, Expose.Entry<any>][]) {
		if (Expose.isExcluded(entry)) continue
		const resolved = resolve(path, entry)
		calls.push(resolved)
		callsByPath.set(path, resolved)
		if (callsByName.has(resolved.name)) throw new Error(`two exposed procedures share the tool name ${resolved.name}`)
		callsByName.set(resolved.name, resolved)
	}
	log.info('exposing %d procedures', calls.length)
}

export function list(): readonly Call[] {
	return calls
}

export function byName(name: string) {
	return callsByName.get(name)
}

export function byPath(path: string) {
	return callsByPath.get(path)
}

function resolve(path: PA.ProcedurePath, entry: Exclude<Expose.Entry<any>, Expose.Excluded>): Call {
	const options = typeof entry === 'string' ? { description: entry } : entry
	const pathSegments = path.split('.')
	const procedure = procedureAt(pathSegments)
	const def = procedure['~orpc']
	const stream = def.handler instanceof AsyncGeneratorFunction
	const kind = options.kind ?? (def.meta?.type === 'mutation' ? 'write' : 'read')
	const requirement = describeAccess(path)
	const permissions = requirement ? `\n\n${requirement}` : ''
	return {
		path,
		pathSegments,
		procedure,
		name: options.name ?? defaultToolName(pathSegments),
		description: options.description + permissions,
		kind,
		destructive: options.destructive ?? false,
		stream,
		inputSchema: inputJsonSchema(def.inputSchema),
		snapshot: (options.snapshot as ((first: unknown) => unknown) | undefined) ?? ((first) => first),
		mcp: options.mcp !== false,
	}
}

function procedureAt(segments: string[]): AnyProcedure {
	let node: unknown = orpcAppRouter
	for (const segment of segments) node = (node as Record<string, unknown>)[segment]
	if (!isProcedure(node)) throw new Error(`no procedure at ${segments.join('.')}`)
	return node
}

// squadServer.kickPlayers -> squad_server__kick_players
export function defaultToolName(segments: string[]) {
	return segments.map((s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)).join('__')
}

function inputJsonSchema(schema: unknown): Record<string, unknown> {
	if (!schema) return { type: 'object', properties: {} }
	try {
		const json = z.toJSONSchema(schema as z.ZodType, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>
		delete json.$schema
		return json
	} catch (err) {
		log.warn({ err }, 'no JSON schema for an exposed procedure input')
		return { type: 'object' }
	}
}

// The permissions a procedure's PROCEDURE_ACCESS entry requires, as a sentence. An entry that reads its input is
// resolved against placeholder values, which is enough to name the permission.
function describeAccess(path: PA.ProcedurePath): string | null {
	const access = PA.getAccess(path)
	if (!access || access.kind === 'none') return null
	const placeholder: unknown = new Proxy([], {
		get: (_, key) => (key === 'length' ? 1 : typeof key === 'string' ? `{${key}}` : undefined),
	})
	let req: RBAC.Req | null
	try {
		req = RBAC.Access.resolve(access, placeholder)
	} catch {
		req = null
	}
	const upFront = req ? `Requires ${describeReq(req)}.` : null
	if (access.kind !== 'in-handler') return upFront
	const further = 'Further permissions are checked against the input.'
	return upFront ? `${upFront} ${further}` : further
}

function describeReq(req: RBAC.Req): string {
	switch (req.kind) {
		case 'perm':
			return req.perm.type
		case 'holds':
			return `${req.type} on any server`
		case 'view-server':
			return 'squad-server:view'
		case 'view-any-server':
			return 'squad-server:view on any server'
		case 'timeout':
			return 'a timeout grant covering the duration'
		case 'layer-request':
			return 'queue:write or a layer request grant'
		case 'settings-write':
			return req.serverId === null ? 'global-settings:write for the changed settings' : 'server-settings:write for the changed settings'
		case 'any':
			return req.reqs.map(describeReq).join(' or ')
		case 'all':
			return req.reqs.map(describeReq).join(' and ')
	}
}

export type Mode = 'snapshot' | 'stream'

export async function invoke(ctx: C.OrpcBase, target: Call, input: unknown, mode: Mode): Promise<unknown> {
	const out = await call(target.procedure, input, { context: ctx, path: target.pathSegments, signal: ctx.signal })
	if (!target.stream) return out
	const iterator = out as AsyncIterator<unknown>
	if (mode === 'stream') return iterator
	try {
		const first = await iterator.next()
		return first.done ? null : target.snapshot(first.value)
	} finally {
		await iterator.return?.()
	}
}

// what an API call is refused with before any procedure runs
export type Unauthorized =
	| { code: 'unauthorized:no-token' | 'unauthorized:malformed' | 'unauthorized:not-found' }
	| RBAC.PermissionDeniedResponse

// The context an API call runs with: the token owner's, as a websocket connection's would be, without a websocket.
// It aborts when the request ends or the token is revoked.
export async function authenticate(ctx: C.FastifyRequestFull): Promise<{ code: 'ok'; ctx: C.OrpcBase; tokenId: string } | Unauthorized> {
	const auth = await ApiTokens.authenticate(ctx, ctx.req.headers.authorization)
	if (auth.code !== 'ok') return auth
	const callCtx: C.OrpcBase = {
		...ctx,
		// names this call in logs and in the streams it opens; it is never registered as a connected client
		wsClientId: `api:${auth.tokenId}:${createId(12)}`,
		user: auth.user,
		sessionId: `api-token:${auth.tokenId}`,
		expiresAt: NO_EXPIRY,
		layerData: 'current',
		signal: Prom.anySignal(ctx.signal, ApiTokens.revocationSignal(auth.tokenId))!,
	}
	return { code: 'ok', ctx: callCtx, tokenId: auth.tokenId }
}

// never expires on its own: revoking the token is what ends it
const NO_EXPIRY = new Date(8_640_000_000_000_000)

// What a call came to, in the form both the MCP server and the REST API answer with. A procedure refuses by
// returning an `err:*` code rather than throwing, so the code decides the status.
export type Outcome = { ok: true; value: unknown } | { ok: false; status: number; body: { code: string; [key: string]: unknown } }

export function outcomeOf(value: unknown): Outcome {
	const code = (value as { code?: unknown } | null)?.code
	if (typeof code !== 'string' || !code.startsWith('err:')) return { ok: true, value }
	return { ok: false, status: statusOfErrCode(code), body: value as { code: string } }
}

function statusOfErrCode(code: string) {
	if (code === 'err:permission-denied') return 403
	if (code === 'err:not-found' || code.startsWith('err:unknown-') || code.endsWith('-not-found')) return 404
	if (code === 'err:stale-version') return 412
	if (code === 'err:unsaved-edits' || code.startsWith('err:conflict') || code.endsWith('-exists')) return 409
	if (code.startsWith('err:rate-limit') || code === 'err:too-many-streams') return 429
	return 422
}

export function outcomeOfThrown(err: unknown): Outcome {
	if (err instanceof ORPCError) {
		const body: { code: string; [key: string]: unknown } = {
			code: `err:${err.code.toLowerCase().replaceAll('_', '-')}`,
			msg: err.message,
		}
		if (err.code === 'BAD_REQUEST') body.issues = (err.cause as { issues?: unknown } | undefined)?.issues ?? err.data
		return { ok: false, status: err.status, body }
	}
	if (err instanceof Error && err.name === 'AbortError') return { ok: false, status: 499, body: { code: 'err:aborted' } }
	log.error({ err }, 'an exposed procedure failed')
	return { ok: false, status: 500, body: { code: 'err:internal' } }
}

// JSON for a procedure's output. Discord ids are bigints, and some outputs carry Maps and Sets.
export function toJson(value: unknown, space?: number) {
	return JSON.stringify(value, jsonReplacer, space)
}

function jsonReplacer(_key: string, value: unknown) {
	if (typeof value === 'bigint') return value.toString()
	if (value instanceof Map) return Object.fromEntries(value)
	if (value instanceof Set) return [...value]
	return value
}
