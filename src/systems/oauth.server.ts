// SLM as an OAuth 2.1 authorization server for its own MCP server and REST API, as the MCP authorization spec asks:
//
// - discovery: protected resource metadata (RFC 9728) and authorization server metadata (RFC 8414)
// - dynamic client registration (RFC 7591), for public clients only: a client proves a code is its own with PKCE
// - the authorization code grant with PKCE (S256), and refresh tokens, which rotate on every use
// - token revocation (RFC 7009)
//
// /oauth/authorize is the consent page, rendered by the client. It reads the request through `describeRequest` and
// answers it through `approve` or `deny`, each of which returns the URL to send the browser to. A user signed out
// when they reach it is returned to it after signing in (the `login-return-to` cookie).
//
// Authorization codes live in memory for CODE_TTL_MS: a restart in between costs the user one more click. Grants and
// their tokens are stored by api-tokens.server.ts.

import * as E from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import * as Crypto from 'node:crypto'

import * as Schema from '$root/drizzle/schema.ts'
import * as AR from '@/app-routes'
import { z } from '@/lib/zod'
import * as AT from '@/models/api-tokens.models'
import type * as CS from '@/models/context-shared.models'
import * as EXP from '@/models/procedure-exposure.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Env from '@/server/env'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Sql from '@/server/sql'
import * as ApiTokens from '@/systems/api-tokens.server'

const module = initModule('oauth')
const SQL = Sql.forModule(module)
const orpcBase = getOrpcBase(module)
let log!: CS.Logger
let ENV!: ReturnType<typeof getEnv>
const getEnv = Env.getEnvBuilder({ ...Env.groups.httpServer })

const Clients = Schema.oauthClients

const CODE_TTL_MS = 60_000
// a registration no user authorized within this long is deleted on the next registration
const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60_000
const MAX_UNUSED_CLIENTS = 1000
const MAX_REDIRECT_URIS = 10

namespace Q {
	const idP = SQL.params({ id: Clients.id })
	export const clientById = SQL.def('clientById', idP, SQL.select().from(Clients).where(E.eq(Clients.id, idP.id)))
	const insertP = SQL.params({ id: Clients.id, name: Clients.name, redirectUris: Clients.redirectUris, createdAt: Clients.createdAt })
	export const insertClient = SQL.def('insertClient', insertP, SQL.insert(Clients).values(insertP))
	const cutoffP = SQL.params({ cutoff: Clients.createdAt })
	const unused = E.notExists(
		SQL.select({ id: Schema.oauthGrants.id }).from(Schema.oauthGrants).where(E.eq(Schema.oauthGrants.clientId, Clients.id)),
	)
	export const deleteUnusedClients = SQL.def(
		'deleteUnusedClients',
		cutoffP,
		SQL.delete(Clients).where(E.and(E.lt(Clients.createdAt, cutoffP.cutoff), unused)),
	)
	// counts only registrations newer than the cutoff: deleteUnusedClients has just removed the older ones
	export const countUnusedClients = SQL.def(
		'countUnusedClients',
		cutoffP,
		SQL.select({ n: E.count() })
			.from(Clients)
			.where(E.and(E.gte(Clients.createdAt, cutoffP.cutoff), unused)),
	)
}

type PendingCode = {
	clientId: string
	userId: bigint
	redirectUri: string
	codeChallenge: string
	grant: AT.Grant
	expiresAt: number
}

// keyed by the sha256 of the code
const pendingCodes = new Map<string, PendingCode>()

export function setup() {
	log = module.getLogger()
	ENV = getEnv()
}

function sha256(value: string) {
	return Crypto.createHash('sha256').update(value).digest()
}

function issuer() {
	return ENV.ORIGIN
}

// the resources a token is good for, each with its own metadata document under /.well-known/oauth-protected-resource
function resources() {
	return [issuer(), issuer() + AR.route('/mcp'), issuer() + EXP.REST_PREFIX]
}

// The challenge a 401 from a protected resource carries, which points an MCP client at the discovery documents
export function wwwAuthenticate(resourcePath: '/mcp' | typeof EXP.REST_PREFIX, code: string) {
	const metadata = `${issuer()}${AR.route('/.well-known/oauth-protected-resource')}${resourcePath}`
	const error = code === 'unauthorized:no-token' ? '' : ', error="invalid_token"'
	return `Bearer realm="slm", resource_metadata="${metadata}"${error}`
}

function authorizationServerMetadata() {
	return {
		issuer: issuer(),
		authorization_endpoint: issuer() + '/oauth/authorize',
		token_endpoint: issuer() + AR.route('/oauth/token'),
		registration_endpoint: issuer() + AR.route('/oauth/register'),
		revocation_endpoint: issuer() + AR.route('/oauth/revoke'),
		response_types_supported: ['code'],
		grant_types_supported: ['authorization_code', 'refresh_token'],
		code_challenge_methods_supported: ['S256'],
		token_endpoint_auth_methods_supported: ['none'],
		revocation_endpoint_auth_methods_supported: ['none'],
		scopes_supported: [AT.SCOPE_FULL, AT.SCOPE_READ],
	}
}

function protectedResourceMetadata(resource: string) {
	return {
		resource,
		authorization_servers: [issuer()],
		bearer_methods_supported: ['header'],
		scopes_supported: [AT.SCOPE_FULL, AT.SCOPE_READ],
		resource_name: 'Squad Layer Manager',
	}
}

// https anywhere, http only on the loopback interface (RFC 8252), or a native app's private-use scheme
function isAllowedRedirectUri(raw: string) {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return false
	}
	if (url.hash) return false
	if (url.protocol === 'https:') return true
	if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
	return !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:'].includes(url.protocol)
}

const RegistrationRequest = z.object({
	redirect_uris: z.array(z.string().max(2000)).min(1).max(MAX_REDIRECT_URIS),
	client_name: z.string().trim().min(1).max(100).optional(),
})

function register(ctx: C.Db, body: unknown): { status: number; body: Record<string, unknown> } {
	const parsed = RegistrationRequest.safeParse(body)
	if (!parsed.success) return { status: 400, body: { error: 'invalid_client_metadata', error_description: z.prettifyError(parsed.error) } }
	const bad = parsed.data.redirect_uris.find((uri) => !isAllowedRedirectUri(uri))
	if (bad) return { status: 400, body: { error: 'invalid_redirect_uri', error_description: `redirect_uri not allowed: ${bad}` } }

	const cutoff = new Date(Date.now() - UNUSED_CLIENT_TTL_MS)
	DB.run(ctx, Q.deleteUnusedClients({ cutoff }))
	const unused = DB.get(ctx, Q.countUnusedClients({ cutoff }))!.n
	if (unused >= MAX_UNUSED_CLIENTS) {
		log.warn('refused a client registration: %d registrations are waiting to be authorized', unused)
		return { status: 429, body: { error: 'temporarily_unavailable', error_description: 'too many pending registrations' } }
	}

	const id = AT.randomBase62(24)
	const name = parsed.data.client_name ?? new URL(parsed.data.redirect_uris[0]).host
	const createdAt = new Date()
	DB.run(ctx, Q.insertClient({ id, name, redirectUris: parsed.data.redirect_uris, createdAt }))
	log.info('registered OAuth client %s (%s)', id, name)
	return {
		status: 201,
		body: {
			client_id: id,
			client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
			client_name: name,
			redirect_uris: parsed.data.redirect_uris,
			token_endpoint_auth_method: 'none',
			grant_types: ['authorization_code', 'refresh_token'],
			response_types: ['code'],
		},
	}
}

// ---- the authorization request ----

export const AuthorizeParams = z.object({
	response_type: z.string().optional(),
	client_id: z.string().optional(),
	redirect_uri: z.string().optional(),
	code_challenge: z.string().optional(),
	code_challenge_method: z.string().optional(),
	state: z.string().optional(),
	scope: z.string().optional(),
	resource: z.string().optional(),
})
export type AuthorizeParams = z.infer<typeof AuthorizeParams>

// A request that cannot name a trusted redirect is refused on the page. Any later problem is sent back to the client
// at its redirect, as RFC 6749 4.1.2.1 requires.
type ResolvedRequest =
	| { code: 'ok'; clientId: string; clientName: string; redirectUri: string; codeChallenge: string; state?: string; requested: AT.Grant }
	| { code: 'err:invalid-client' | 'err:invalid-redirect-uri' }
	| { code: 'err:redirect'; redirectUrl: string }

function resolveRequest(ctx: C.Db, params: AuthorizeParams): ResolvedRequest {
	const client = params.client_id ? DB.get(ctx, Q.clientById({ id: params.client_id })) : undefined
	if (!client) return { code: 'err:invalid-client' }
	const redirectUri = params.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined)
	if (!redirectUri || !client.redirectUris.includes(redirectUri)) return { code: 'err:invalid-redirect-uri' }

	const fail = (error: string, description: string) => ({
		code: 'err:redirect' as const,
		redirectUrl: redirectWith(redirectUri, { error, error_description: description, state: params.state }),
	})
	if (params.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code')
	if (!params.code_challenge || params.code_challenge_method !== 'S256') {
		return fail('invalid_request', 'PKCE with code_challenge_method S256 is required')
	}
	if (params.resource !== undefined && !resources().includes(params.resource.replace(/\/$/, ''))) {
		return fail('invalid_target', 'unknown resource')
	}
	return {
		code: 'ok',
		clientId: client.id,
		clientName: client.name,
		redirectUri,
		codeChallenge: params.code_challenge,
		state: params.state,
		requested: AT.grantFromScope(params.scope),
	}
}

function redirectWith(redirectUri: string, params: Record<string, string | undefined>) {
	const url = new URL(redirectUri)
	for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value)
	url.searchParams.set('iss', issuer())
	return url.href
}

function sweepCodes() {
	const now = Date.now()
	for (const [key, pending] of pendingCodes) if (pending.expiresAt <= now) pendingCodes.delete(key)
}

export const router = {
	describeRequest: orpcBase.input(AuthorizeParams).handler(async ({ input, context: ctx }) => {
		const res = resolveRequest(ctx, input)
		if (res.code !== 'ok') return res
		return {
			code: 'ok' as const,
			clientName: res.clientName,
			redirectOrigin: new URL(res.redirectUri).origin,
			requested: res.requested,
		}
	}),

	approve: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ params: AuthorizeParams, grant: AT.Grant }))
		.handler(async ({ input, context: ctx }) => {
			const res = resolveRequest(ctx, input.params)
			if (res.code !== 'ok') return res
			sweepCodes()
			const code = AT.randomBase62(43)
			pendingCodes.set(sha256(code).toString('hex'), {
				clientId: res.clientId,
				userId: ctx.user.discordId,
				redirectUri: res.redirectUri,
				codeChallenge: res.codeChallenge,
				grant: input.grant,
				expiresAt: Date.now() + CODE_TTL_MS,
			})
			log.info('%s approved OAuth client %s', ctx.user.username, res.clientId)
			return { code: 'ok' as const, redirectUrl: redirectWith(res.redirectUri, { code, state: res.state }) }
		}),

	deny: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ params: AuthorizeParams }))
		.handler(async ({ input, context: ctx }) => {
			const res = resolveRequest(ctx, input.params)
			if (res.code !== 'ok') return res
			return {
				code: 'ok' as const,
				redirectUrl: redirectWith(res.redirectUri, {
					error: 'access_denied',
					error_description: 'the user denied access',
					state: res.state,
				}),
			}
		}),
}

// ---- the token endpoint ----

type TokenResponse = { status: number; body: Record<string, unknown> }

function tokenError(error: string, description: string, status = 400): TokenResponse {
	return { status, body: { error, error_description: description } }
}

function tokensBody(tokens: ApiTokens.IssuedTokens): TokenResponse {
	return {
		status: 200,
		body: {
			access_token: tokens.accessToken,
			token_type: 'Bearer',
			expires_in: tokens.expiresInSec,
			refresh_token: tokens.refreshToken,
			scope: tokens.scope,
		},
	}
}

function str(body: Record<string, unknown>, key: string) {
	const value = body[key]
	return typeof value === 'string' ? value : undefined
}

function exchange(ctx: C.Db, body: Record<string, unknown>): TokenResponse {
	const grantType = str(body, 'grant_type')
	const clientId = str(body, 'client_id')
	if (!clientId) return tokenError('invalid_client', 'client_id is required', 401)

	if (grantType === 'refresh_token') {
		const refreshToken = str(body, 'refresh_token')
		if (!refreshToken) return tokenError('invalid_request', 'refresh_token is required')
		const res = ApiTokens.refreshGrant(ctx, refreshToken, clientId)
		if (res.code !== 'ok') return tokenError('invalid_grant', 'the refresh token is invalid, expired or revoked')
		return tokensBody(res.tokens)
	}
	if (grantType !== 'authorization_code')
		return tokenError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')

	const code = str(body, 'code')
	const verifier = str(body, 'code_verifier')
	if (!code || !verifier) return tokenError('invalid_request', 'code and code_verifier are required')
	if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return tokenError('invalid_request', 'code_verifier is malformed')
	const key = sha256(code).toString('hex')
	const pending = pendingCodes.get(key)
	// a code is single-use whatever the outcome
	pendingCodes.delete(key)
	if (!pending || pending.expiresAt <= Date.now()) return tokenError('invalid_grant', 'the code is invalid or expired')
	if (pending.clientId !== clientId) return tokenError('invalid_grant', 'the code was issued to another client')
	const redirectUri = str(body, 'redirect_uri')
	if (redirectUri !== undefined && redirectUri !== pending.redirectUri) return tokenError('invalid_grant', 'redirect_uri does not match')
	const expected = Buffer.from(pending.codeChallenge)
	const actual = Buffer.from(sha256(verifier).toString('base64url'))
	if (expected.length !== actual.length || !Crypto.timingSafeEqual(expected, actual)) {
		return tokenError('invalid_grant', 'code_verifier does not match the code_challenge')
	}
	return tokensBody(ApiTokens.issueGrant(ctx, { userId: pending.userId, clientId, grant: pending.grant }))
}

// ---- http ----

function bodyOf(req: FastifyRequest): Record<string, unknown> {
	return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {}
}

function sendJson(reply: FastifyReply, res: { status: number; body: unknown }) {
	return reply.code(res.status).header('Cache-Control', 'no-store').type('application/json').send(res.body)
}

export function registerRoutes(instance: FastifyInstance, dbCtx: (req: FastifyRequest) => C.Db) {
	instance.get(AR.route('/.well-known/oauth-authorization-server'), async (_req, reply) =>
		reply.type('application/json').send(authorizationServerMetadata()),
	)
	instance.get(AR.route('/.well-known/oauth-protected-resource'), async (_req, reply) =>
		reply.type('application/json').send(protectedResourceMetadata(issuer())),
	)
	instance.get(AR.route('/.well-known/oauth-protected-resource/*'), async (req, reply) => {
		const resource = issuer() + '/' + (req.params as { '*': string })['*'].replace(/\/$/, '')
		if (!resources().includes(resource)) return reply.code(404).send()
		return reply.type('application/json').send(protectedResourceMetadata(resource))
	})
	instance.post(AR.route('/oauth/register'), async (req, reply) => sendJson(reply, register(dbCtx(req), req.body)))
	instance.post(AR.route('/oauth/token'), async (req, reply) => sendJson(reply, exchange(dbCtx(req), bodyOf(req))))
	instance.post(AR.route('/oauth/revoke'), async (req, reply) => {
		const body = bodyOf(req)
		const token = str(body, 'token')
		if (token) ApiTokens.revokeGrantByToken(dbCtx(req), token, str(body, 'client_id'))
		return reply.code(200).header('Cache-Control', 'no-store').send()
	})
}
