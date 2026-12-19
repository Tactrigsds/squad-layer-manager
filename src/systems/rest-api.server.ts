// The REST API at /api/v1. It serves the procedures PROCEDURE_EXPOSURE exposes, placed on resources by RESOURCES, and
// runs each as the user whose access token authenticated the request, through ExposedApi.invoke as the MCP server does.
//
// A procedure over a stream answers a GET with server-sent events: the stream's values as `data:` lines, a comment
// every few seconds to keep proxies from closing it, and an `event: denied` value if the user loses access. `?snapshot`,
// or an Accept header asking for JSON and not for event streams, answers with the stream's current value instead.
//
// A response whose value carries a numeric `version` (the layer queue) gets it in a strong ETag, and If-Match on a
// write is passed to the procedure as `expectedVersion`, which refuses a stale write with 412. Any other GET gets a
// weak ETag hashed from the response, for If-None-Match.
//
// Responses name layers by layer text unless `?layerIds=dense` asks for the web app's numeric ids (see
// api-json.models.ts).

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import * as Crypto from 'node:crypto'

import * as Prom from '@/lib/promise-utils'
import * as ApiJson from '@/models/api-json.models'
import * as EXP from '@/models/procedure-exposure.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context'
import * as Changelog from '@/systems/changelog.server'
import * as ExposedApi from '@/systems/exposed-api.server'
import * as OAuth from '@/systems/oauth.server'

export const MAX_STREAMS_PER_TOKEN = 8
const KEEPALIVE_INTERVAL_MS = 5_000
// Versions count from 0 again when SLM restarts, so a version ETag names the process that issued it
const BOOT_ID = Crypto.randomBytes(4).toString('hex')

type Route = {
	template: string
	verb: EXP.Rest.Verb
	method: (typeof EXP.Rest.METHOD)[EXP.Rest.Verb]
	call: ExposedApi.Call
	params: string[]
	input?: EXP.Rest.InputFn
	operationId: string
}

let routes: Route[] = []
const openStreams = new Map<string, number>()

function buildRoutes(): Route[] {
	const out: Route[] = []
	const bound = new Map<string, number>()
	for (const [template, verbs] of Object.entries(EXP.RESOURCES) as [string, Partial<Record<EXP.Rest.Verb, EXP.Rest.Binding>>][]) {
		for (const [verb, binding] of Object.entries(verbs) as [EXP.Rest.Verb, EXP.Rest.Binding][]) {
			const path = EXP.Rest.procedureOf(binding)
			const call = ExposedApi.byPath(path)
			if (!call) throw new Error(`RESOURCES binds ${template} ${verb} to ${path}, which is not exposed`)
			const times = (bound.get(path) ?? 0) + 1
			bound.set(path, times)
			out.push({
				template,
				verb,
				method: EXP.Rest.METHOD[verb],
				call,
				params: [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]),
				input: typeof binding === 'string' ? undefined : binding.input,
				operationId: times === 1 ? call.name : `${call.name}__${times}`,
			})
		}
	}
	const unbound = ExposedApi.list().filter((c) => !bound.has(c.path))
	if (unbound.length > 0) throw new Error(`exposed procedures with no REST resource: ${unbound.map((c) => c.path).join(', ')}`)
	return out
}

export function register(instance: FastifyInstance, requestCtx: (req: FastifyRequest) => C.FastifyRequestFull) {
	routes = buildRoutes()
	for (const route of routes) {
		instance.route({
			method: route.method,
			url: EXP.REST_PREFIX + route.template.replace(/\{(\w+)\}/g, ':$1'),
			handler: (req, reply) => handle(route, requestCtx(req), req, reply),
		})
	}
	instance.get(EXP.OPENAPI_PATH, async (_req, reply) => reply.type('application/json').send(openApiDocument()))
	instance.all(`${EXP.REST_PREFIX}/*`, async (_req, reply) => reply.code(404).send({ code: 'err:no-such-resource' }))
}

async function handle(route: Route, reqCtx: C.FastifyRequestFull, req: FastifyRequest, reply: FastifyReply) {
	const auth = await ExposedApi.authenticate(reqCtx)
	if (auth.code !== 'ok') return sendUnauthorized(reply, auth)

	const layerIdsParam = (req.query as Record<string, unknown>).layerIds
	if (layerIdsParam !== undefined && layerIdsParam !== 'text' && layerIdsParam !== 'dense') {
		return sendError(reply, 400, { code: 'err:bad-layer-ids-option', allowed: ['text', 'dense'] })
	}
	const output: ApiJson.Options = { layerIds: (layerIdsParam ?? 'text') as ApiJson.LayerIdForm, extraLayerIdKeys: route.call.layerIdKeys }

	const props = schemaProperties(route.call.inputSchema)
	const params: EXP.Rest.Params = {}
	for (const name of route.params) params[name] = coerce((req.params as Record<string, string>)[name], props[name])

	const readsQuery = route.method === 'GET' || route.method === 'DELETE'
	const rest: EXP.Rest.Params = {}
	if (readsQuery) {
		for (const [key, raw] of Object.entries(req.query as Record<string, string | string[]>)) {
			if (key === 'snapshot' || key === 'layerIds') continue
			rest[key] = Array.isArray(raw) ? raw.flatMap((r) => coerce(r, props[key])) : coerce(raw, props[key])
		}
	} else if (req.body !== undefined && req.body !== null) {
		if (typeof req.body !== 'object' || Array.isArray(req.body)) return sendError(reply, 400, { code: 'err:body-not-an-object' })
		Object.assign(rest, req.body)
	}
	const clash = route.params.find((p) => p in rest)
	if (clash) return sendError(reply, 400, { code: 'err:param-in-body', param: clash })

	const input = route.input ? route.input(params, rest) : { ...rest, ...params }
	const ifMatch = req.headers['if-match']
	if (ifMatch !== undefined) {
		if (!('expectedVersion' in props)) return sendError(reply, 400, { code: 'err:if-match-unsupported' })
		const match = /^"(\w+)-(\d+)"$/.exec(ifMatch.trim())
		// an ETag from before a restart names a version that no longer exists
		if (!match || match[1] !== BOOT_ID) return sendError(reply, 412, { code: 'err:stale-version' })
		;(input as Record<string, unknown>).expectedVersion = Number(match[2])
	}
	const lastEventId = req.headers['last-event-id']
	if (typeof lastEventId === 'string' && 'lastEventId' in props) (input as Record<string, unknown>).lastEventId = lastEventId

	const streams = route.call.stream && (route.verb === 'get' || route.verb === 'list') && !wantsSnapshot(req)
	if (streams) return stream(route, auth, input, output, req, reply)

	let outcome: ExposedApi.Outcome
	try {
		outcome = ExposedApi.outcomeOf(await ExposedApi.invoke(auth.ctx, route.call, input, 'snapshot'))
	} catch (err) {
		outcome = ExposedApi.outcomeOfThrown(err)
	}
	if (!outcome.ok) return sendError(reply, outcome.status, outcome.body)

	const body = ApiJson.stringify(outcome.value ?? null, output)
	const version = (outcome.value as { version?: unknown } | null)?.version
	const etag = typeof version === 'number' ? `"${BOOT_ID}-${version}"` : route.method === 'GET' ? weakEtag(body) : undefined
	if (etag) {
		reply.header('ETag', etag)
		if (route.method === 'GET' && req.headers['if-none-match'] === etag) return reply.code(304).send()
	}
	const status = EXP.Rest.SUCCESS_STATUS[route.verb]
	if (status === 204) return reply.code(204).send()
	return reply.code(status).type('application/json').send(body)
}

function wantsSnapshot(req: FastifyRequest) {
	if ((req.query as Record<string, unknown>).snapshot !== undefined) return true
	const accept = req.headers.accept ?? ''
	return accept.includes('application/json') && !accept.includes('text/event-stream')
}

async function stream(
	route: Route,
	auth: { ctx: C.OrpcBase; credentialId: string },
	input: unknown,
	output: ApiJson.Options,
	req: FastifyRequest,
	reply: FastifyReply,
) {
	if ((openStreams.get(auth.credentialId) ?? 0) >= MAX_STREAMS_PER_TOKEN) return sendTooManyStreams(reply)

	const closed = new AbortController()
	const ctx = { ...auth.ctx, signal: Prom.anySignal(auth.ctx.signal, closed.signal)! }
	let iterator: AsyncIterator<unknown>
	try {
		iterator = (await ExposedApi.invoke(ctx, route.call, input, 'stream')) as AsyncIterator<unknown>
	} catch (err) {
		const outcome = ExposedApi.outcomeOfThrown(err)
		return sendError(reply, outcome.ok ? 500 : outcome.status, outcome.ok ? { code: 'err:internal' } : outcome.body)
	}

	const release = acquireStream(auth.credentialId)
	if (!release) return sendTooManyStreams(reply)
	reply.hijack()
	const res = reply.raw
	res.writeHead(200, {
		'Content-Type': 'text/event-stream',
		'Cache-Control': 'no-cache',
		Connection: 'keep-alive',
		'X-Accel-Buffering': 'no',
	})
	res.write(': connected\n\n')
	const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_INTERVAL_MS)
	const onClose = () => closed.abort(new DOMException('client disconnected', 'AbortError'))
	req.raw.once('close', onClose)
	res.once('close', onClose)
	ctx.signal.addEventListener('abort', () => res.end(), { once: true })

	try {
		while (!ctx.signal.aborted) {
			const next = await iterator.next()
			if (next.done) break
			const event = RBAC.isPermissionDenied(next.value) ? 'event: denied\n' : ''
			res.write(`${event}data: ${ApiJson.stringify(next.value ?? null, output)}\n\n`)
		}
	} catch (err) {
		if (!ctx.signal.aborted) {
			const outcome = ExposedApi.outcomeOfThrown(err)
			res.write(`event: error\ndata: ${ApiJson.stringify(outcome.ok ? { code: 'err:internal' } : outcome.body)}\n\n`)
		}
	} finally {
		clearInterval(keepalive)
		release()
		res.end()
	}
}

// Counts a stream against the token's limit. Returns the function that ends the count, or null at the limit.
export function acquireStream(tokenId: string): (() => void) | null {
	const open = openStreams.get(tokenId) ?? 0
	if (open >= MAX_STREAMS_PER_TOKEN) return null
	openStreams.set(tokenId, open + 1)
	let released = false
	return () => {
		if (released) return
		released = true
		const left = (openStreams.get(tokenId) ?? 1) - 1
		if (left === 0) openStreams.delete(tokenId)
		else openStreams.set(tokenId, left)
	}
}

export function sendTooManyStreams(reply: FastifyReply) {
	return sendError(reply, 429, { code: 'err:too-many-streams', max: MAX_STREAMS_PER_TOKEN })
}

export function sendUnauthorized(reply: FastifyReply, auth: ExposedApi.Unauthorized) {
	if (auth.code === 'err:permission-denied') return sendError(reply, 403, auth)
	reply.header('WWW-Authenticate', OAuth.wwwAuthenticate(EXP.REST_PREFIX, auth.code))
	return sendError(reply, 401, { code: auth.code })
}

export function sendError(reply: FastifyReply, status: number, body: { code: string; [key: string]: unknown }) {
	return reply.code(status).type('application/json').send(ApiJson.stringify(body))
}

function weakEtag(body: string) {
	return `W/"${Crypto.createHash('sha1').update(body).digest('base64url')}"`
}

// ============================== input coercion ==============================
// Path params and query values arrive as text. Each is given the type its field's JSON Schema asks for, so
// `?limit=5` is a number and `?fresh=true` a boolean. An array field takes a JSON array or comma-separated values, and
// an object field takes JSON.

type JsonSchema = { type?: string | string[]; anyOf?: JsonSchema[]; oneOf?: JsonSchema[]; properties?: Record<string, JsonSchema> }

function schemaProperties(schema: Record<string, unknown>): Record<string, JsonSchema | undefined> {
	return ((schema as JsonSchema).properties ?? {}) as Record<string, JsonSchema | undefined>
}

function typesOf(schema: JsonSchema | undefined): Set<string> {
	const out = new Set<string>()
	if (!schema) return out
	if (typeof schema.type === 'string') out.add(schema.type)
	else if (Array.isArray(schema.type)) for (const t of schema.type) out.add(t)
	for (const sub of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) for (const t of typesOf(sub)) out.add(t)
	return out
}

function coerce(raw: string, schema: JsonSchema | undefined): unknown {
	const types = typesOf(schema)
	if (raw === 'null' && types.has('null')) return null
	if ((types.has('integer') || types.has('number')) && raw.trim() !== '' && !Number.isNaN(Number(raw))) return Number(raw)
	if (types.has('boolean') && (raw === 'true' || raw === 'false')) return raw === 'true'
	const structured = types.has('array') || types.has('object') || types.size === 0
	if (structured && /^\s*[[{]/.test(raw)) {
		try {
			return JSON.parse(raw)
		} catch {
			return raw
		}
	}
	if (types.has('array')) return raw === '' ? [] : raw.split(',')
	return raw
}

// ============================== OpenAPI ==============================

let openApi: string | undefined
// operations served by routes of their own rather than by an exposed procedure, keyed by path and then method
const extraOperations: Record<string, Record<string, unknown>> = {}

export function addOpenApiOperations(path: string, operations: Record<string, unknown>) {
	extraOperations[EXP.REST_PREFIX + path] = { ...extraOperations[EXP.REST_PREFIX + path], ...operations }
	openApi = undefined
}

const LAYER_IDS_PARAMETER = {
	name: 'layerIds',
	in: 'query',
	required: false,
	description:
		'How the response names layers. text (the default) gives layer text such as Gorodok_RAAS_v1:USA+CombinedArms:RGF+Armored. dense gives the numeric ids the web app uses, which name a layer only within the layer data SLM has loaded.',
	schema: { type: 'string', enum: ['text', 'dense'], default: 'text' },
}

export function openApiDocument(version: string = Changelog.version): string {
	if (openApi && version === Changelog.version) return openApi
	if (routes.length === 0) routes = buildRoutes()
	const schemas: Record<string, unknown> = {}
	const paths: Record<string, Record<string, unknown>> = {}
	for (const route of routes) {
		const { schema, defs } = withComponentRefs(route.call.inputSchema, route.operationId)
		Object.assign(schemas, defs)
		const props = (schema.properties ?? {}) as Record<string, unknown>
		const required = new Set((schema.required as string[] | undefined) ?? [])
		const parameters: unknown[] = [{ $ref: '#/components/parameters/layerIds' }]
		parameters.push(
			...route.params.map((name) => ({
				name,
				in: 'path',
				required: true,
				schema: props[name] ?? { type: 'string' },
			})),
		)
		const fields = Object.fromEntries(Object.entries(props).filter(([name]) => !route.params.includes(name)))
		let requestBody: unknown
		if (route.method === 'GET' || route.method === 'DELETE') {
			for (const [name, fieldSchema] of Object.entries(fields)) {
				parameters.push({ name, in: 'query', required: required.has(name), schema: fieldSchema })
			}
		} else if (route.input || Object.keys(fields).length > 0 || !schema.properties) {
			const bodySchema =
				route.input || !schema.properties
					? { type: 'object' }
					: { ...schema, properties: fields, required: [...required].filter((n) => !route.params.includes(n)) }
			requestBody = { required: true, content: { 'application/json': { schema: bodySchema } } }
		}
		const success = EXP.Rest.SUCCESS_STATUS[route.verb]
		const responses: Record<string, unknown> = {
			[success]:
				route.call.stream && route.method === 'GET'
					? {
							description: 'Server-sent events, or the current value as JSON with ?snapshot',
							content: { 'text/event-stream': {}, 'application/json': {} },
						}
					: { description: 'OK', ...(success === 204 ? {} : { content: { 'application/json': {} } }) },
			'4XX': { description: 'Refused, with an err:* code in the body' },
		}
		const openApiPath = EXP.REST_PREFIX + route.template
		paths[openApiPath] ??= {}
		paths[openApiPath][route.method.toLowerCase()] = {
			operationId: route.operationId,
			description: route.call.description,
			parameters,
			...(requestBody ? { requestBody } : {}),
			responses,
		}
	}
	for (const [path, operations] of Object.entries(extraOperations)) paths[path] = { ...paths[path], ...operations }
	const document = ApiJson.stringify({
		openapi: '3.1.0',
		info: { title: 'Squad Layer Manager', version },
		security: [{ bearer: [] }],
		components: {
			securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
			parameters: { layerIds: LAYER_IDS_PARAMETER },
			schemas,
		},
		paths,
	})
	if (version === Changelog.version) openApi = document
	return document
}

// moves a schema's $defs into components.schemas under names unique to the operation, and points its refs there
function withComponentRefs(schema: Record<string, unknown>, prefix: string) {
	const defs = (schema.$defs ?? {}) as Record<string, unknown>
	const rename = (name: string) => `${prefix}.${name}`
	const rewrite = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(rewrite)
		if (value === null || typeof value !== 'object') return value
		const out: Record<string, unknown> = {}
		for (const [key, v] of Object.entries(value)) {
			if (key === '$defs') continue
			out[key] =
				key === '$ref' && typeof v === 'string' && v.startsWith('#/$defs/') ? `#/components/schemas/${rename(v.slice(8))}` : rewrite(v)
		}
		return out
	}
	return {
		schema: rewrite(schema) as Record<string, unknown>,
		defs: Object.fromEntries(Object.entries(defs).map(([name, def]) => [rename(name), rewrite(def)])),
	}
}
