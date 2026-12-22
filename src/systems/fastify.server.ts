import fastifyCookie from '@fastify/cookie'
import fastifyFormBody from '@fastify/formbody'
import oauthPlugin from '@fastify/oauth2'
import send from '@fastify/send'
import fastifyStatic from '@fastify/static'
import fastifyWebsocket from '@fastify/websocket'
import * as Otel from '@opentelemetry/api'
import type { FastifyReply, FastifyRequest } from 'fastify'
import fastify from 'fastify'
import * as Crypto from 'node:crypto'
import * as fsp from 'node:fs/promises'
import path from 'node:path'
import type { WebSocket } from 'ws'

import * as Paths from '$root/paths'
import * as AR from '@/app-routes.ts'
import { createId } from '@/lib/id.ts'
import * as Prom from '@/lib/promise-utils'
import { assertNever } from '@/lib/type-guards'
import * as HistoryMsgs from '@/messages/history.messages'
import * as I18n from '@/messages/i18n'
import * as RBAC_Msgs from '@/messages/rbac.messages'
import * as USR_Msgs from '@/messages/users.messages'
import * as CS from '@/models/context-shared.models'
import * as HQ from '@/models/history.models'
import type * as Msgs from '@/models/messages.models'
import { PLUGIN_API_EXPORTS } from '@/models/plugin-api-exports.models'
import * as SHIM from '@/models/plugin-api-shim.models'
import * as EXP from '@/models/procedure-exposure.models'
import * as USR from '@/models/users.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context.ts'
import * as DB from '@/server/db'
import * as Env from '@/server/env.ts'
import * as Instr from '@/server/instrumentation'
import { initModule } from '@/server/logger'
import * as ORPCServer from '@/server/orpc-handler'
import * as CleanupSys from '@/systems/cleanup.server'
import * as ConsoleTextApi from '@/systems/console-text-api.server'
import * as Discord from '@/systems/discord.server'
import * as ExposedApi from '@/systems/exposed-api.server'
import * as History from '@/systems/history.server'
import * as Landing from '@/systems/landing.server'
import * as LayerData from '@/systems/layer-data.server'
import * as LayerEngine from '@/systems/layer-engine.server'
import * as Mcp from '@/systems/mcp.server'
import * as NavLinkIcons from '@/systems/nav-link-icons.server'
import * as OAuth from '@/systems/oauth.server'
import * as ApiRegistry from '@/systems/plugin-api-registry.server'
import * as PluginsSys from '@/systems/plugins.server'
import * as Rbac from '@/systems/rbac.server'
import * as RestApi from '@/systems/rest-api.server'
import * as ServerAgent from '@/systems/server-agent.server'
import * as Sessions from '@/systems/sessions.server'
import * as SquadServer from '@/systems/squad-server.server'
import * as UserPresence from '@/systems/user-presence.server'
import * as Users from '@/systems/users.server'
import * as WsSessionSys from '@/systems/ws-session.server'

// frame-ancestors keeps another site from framing SLM to trick a signed-in admin into clicking its controls
const BASE_HEADERS = {
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Cross-Origin-Resource-Policy': 'cross-origin',
	'Content-Security-Policy': "frame-ancestors 'none'",
	'X-Frame-Options': 'DENY',
}

// Everything vite emits into dist/assets carries a content hash, so a given url's bytes never change and the response
// never needs revalidating. index.html and landing.css keep their names across builds and so keep having to be checked.
const HASHED_ASSETS_DIR = path.join(Paths.DIST, 'assets') + path.sep
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable'
const REVALIDATE_CACHE_CONTROL = 'public, max-age=0'

// serves a pre-rendered static page (landing/403). no-store because '/' serves different content per auth state.
// STATIC_PAGE_HEADER marks the response so the dev vite proxy serves our body instead of the SPA shell (which it
// otherwise substitutes for any 200 html response); see the html-proxy-middleware in vite.config.ts.
const STATIC_PAGE_HEADER = 'x-slm-static-page'
function sendHtmlPage(reply: FastifyReply, html: string, status: number) {
	for (const [key, value] of Object.entries(BASE_HEADERS)) {
		reply.header(key, value)
	}
	return reply.status(status).header('Cache-Control', 'no-store').header(STATIC_PAGE_HEADER, '1').type('text/html').send(html)
}

const envBuilder = Env.getEnvBuilder({ ...Env.groups.general, ...Env.groups.httpServer, ...Env.groups.discord })
let ENV!: ReturnType<typeof envBuilder>
const module = initModule('fastify')
let log!: CS.Logger
let instance!: Awaited<ReturnType<typeof getFastifyBase>>

async function getFastifyBase() {
	return await fastify({
		routerOptions: {
			maxParamLength: 5000,
		},
		logger: false,
	})
}

export const setup = Instr.spanOp('setup', { module }, async () => {
	log = module.getLogger()
	ENV = envBuilder()
	instance = await getFastifyBase()

	// --------  logging --------
	instance.log = log
	instance.addHook('onRequestAbort', async (request) => {
		;((request as any).ctxAbort as AbortController | undefined)?.abort(new DOMException('client disconnected', 'AbortError'))
	})
	instance.addHook('onRequest', async (request, reply) => {
		monkeyPatchContextAndLogs(request)
		// on the raw response, so hijacked replies (MCP, server-sent events) carry it too
		if (isApiUrl(request.url)) reply.raw.setHeader(EXP.API_VERSION_HEADER, API_VERSION_STR)
		let level: 'info' | 'debug' = 'info'
		if (request.method === 'GET') level = 'debug'
		log[level](`%s %s`, request.method, request.url)
	})

	// --------  static file serving --------
	switch (ENV.NODE_ENV) {
		// test serves the built frontend exactly as production does: e2e tests drive the real client,
		// and serving it from the instance itself keeps each test's app self-contained on its own port
		case 'test':
		case 'production':
			instance.register(fastifyStatic, {
				root: Paths.DIST,

				// if this is on it'll cause a duplicate route issue, but it means we can't do dynamic files at the moment
				wildcard: false,

				// don't try to server index.html, conflicting with our routes
				index: false,

				// serve the .br/.gz siblings `precompress:dist` wrote instead of compressing per request. br is preferred
				// and gzip is the floor: browsers only advertise br over https, and a deployment with no TLS proxy in front
				// would otherwise get neither.
				preCompressed: true,
				// the siblings are reached through the file they compress, so they don't need routes of their own
				globIgnore: ['**/*.br', '**/*.gz'],

				// setHeaders sets Cache-Control per file, so send's `public, max-age=0` would only be overwritten
				cacheControl: false,
				setHeaders: (reply, filePath) => {
					reply.headers(BASE_HEADERS)
					const immutable = filePath.startsWith(HASHED_ASSETS_DIR)
					reply.header('Cache-Control', immutable ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL)
				},
			})
			break
		case 'development':
			// the dev server serves the frontend; fastify only provides the API + websocket surface
			break
		default:
			assertNever(ENV.NODE_ENV)
	}

	await instance.register(fastifyFormBody)

	await instance.register(fastifyCookie)

	// QUERY_PARAM_AUTH_BYPASS is what turns discord auth off entirely: a username is the whole identity, taken
	// either from `?login=` or from the form on '/'. There is no oauth app to talk to, so the flow isn't
	// registered at all rather than left to fail against whatever credentials happen to be configured.
	if (ENV.QUERY_PARAM_AUTH_BYPASS) {
		await registerNoAuthLogin()
	} else {
		await registerDiscordOauth()
	}

	async function registerNoAuthLogin() {
		log.warn('authentication is disabled: anyone reaching this instance can sign in as anyone')
		instance.get(AR.route('/login'), async (_req, reply) => reply.redirect(AR.route('/'), 302))

		instance.post(AR.route('/login/no-auth'), async (req, reply) => {
			const parsed = USR.NoAuthLoginSchema.safeParse(req.body)
			if (!parsed.success) {
				return sendHtmlPage(reply, Landing.noAuthHtml(USR_Msgs.invalidUsername(), req.headers['accept-language']), 400)
			}
			await Sessions.logInWithoutAuth(buildHttpRequestContext(req, reply), parsed.data.username)
			return reply.redirect(takeLoginReturnTo(req, reply), 302)
		})
	}

	async function registerDiscordOauth() {
		await instance.register(oauthPlugin, {
			name: 'discordOauth2',
			credentials: {
				client: {
					id: ENV.DISCORD_CLIENT_ID,
					secret: ENV.DISCORD_CLIENT_SECRET,
				},
				auth: oauthPlugin.DISCORD_CONFIGURATION,
			},
			startRedirectPath: AR.route('/login'),

			callbackUri: `${ENV.ORIGIN}${AR.route('/login/callback')}`,
			scope: ['identify', 'connections'],
		})

		instance.get(AR.route('/login/callback'), loginCallback)
	}

	async function loginCallback(this: unknown, req: FastifyRequest, reply: FastifyReply) {
		const tokenResult = await (this as any).discordOauth2.getAccessTokenFromAuthorizationCodeFlow(req)
		const token = tokenResult.token as {
			access_token: string
			token_type: string
			scope?: string
		}
		const [discordUser, steamIds] = await Promise.all([
			Discord.getOauthUser(getPatchedCtx(req), token),
			Discord.getOauthSteamIds(getPatchedCtx(req), token),
		])
		if (!discordUser) {
			return reply.status(401).send('Failed to get user info from Discord')
		}
		// before the authorization check: a steam account on an admin list can be what authorizes the user
		if (steamIds) Users.syncDiscordConnectionLinks(getPatchedCtx(req), discordUser, steamIds)
		const ctx = { ...getPatchedCtx(req), user: { discordId: discordUser.id } }
		const denyRes = await Rbac.tryDenyPermissionsForUser(ctx, RBAC.perm('site:authorized'))
		if (denyRes) {
			switch (denyRes.code) {
				case 'err:permission-denied':
					return sendHtmlPage(reply, Landing.forbiddenHtml(req.headers['accept-language']), 403)
				default:
					assertNever(denyRes.code)
			}
		}

		const requestCtx = buildHttpRequestContext(req, reply)
		await Sessions.logInUser(requestCtx, discordUser)
		reply.redirect(takeLoginReturnTo(req, reply), 302)
	}

	instance.post(AR.route('/logout'), async function (req, res) {
		// authed:false: only the session cookie is needed, so a signed-in-but-unauthorized user can still sign out
		const ctx = buildHttpRequestContext(req, res)
		const token = ctx.cookies['session-id']
		if (token) await Sessions.logout({ ...ctx, sessionId: Sessions.sessionIdOf(token), res })
		else Sessions.clearInvalidSession(ctx)
		return res.redirect(AR.route('/'), 302)
	})

	// One generated module per specifier a packaged plugin can import, each re-exporting from the app's
	// own instance. Not files on disk: the names come from the generated table for slm/* and from the
	// live namespace for a shared package.
	// A page with a packaged plugin fetches a dozen of these on every load. The url carries no version, so the
	// browser must revalidate its copy, and the etag lets the answer be a bodyless 304.
	const shims = new Map<string, { source: string; etag: string }>()
	instance.get(AR.route('/plugin-api/*'), async (req, res) => {
		const specifier = SHIM.routeToSpecifier((req.params as { '*': string })['*'])
		if (!specifier) return res.code(404).send()
		let shim = shims.get(specifier)
		if (!shim) {
			const names = Object.hasOwn(PLUGIN_API_EXPORTS, specifier) ? PLUGIN_API_EXPORTS[specifier] : ApiRegistry.exportNames(specifier)
			if (names.length === 0) return res.code(404).send()
			const source = SHIM.shimSource(specifier, names)
			shim = { source, etag: `"${Crypto.createHash('sha256').update(source).digest('base64url')}"` }
			shims.set(specifier, shim)
		}
		res.header('Content-Type', 'text/javascript; charset=utf-8')
		res.header('Cache-Control', 'no-cache')
		res.header('ETag', shim.etag)
		if (req.headers['if-none-match'] === shim.etag) return res.code(304).send()
		return res.send(shim.source)
	})

	// A packaged plugin's manifest module and client bundle. Only the files plugin.json names are
	// reachable, which keeps its server bundle (and the rest of the directory) off the wire.
	instance.get(AR.route('/plugin-assets/*'), async (req, res) => {
		const rest = (req.params as { '*': string })['*']
		const slash = rest.indexOf('/')
		const filePath = slash > 0 ? PluginsSys.servableAsset(rest.slice(0, slash), rest.slice(slash + 1)) : null
		if (!filePath) return res.code(404).send()
		res.header('Content-Type', filePath.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8')
		// the url carries the bundle's content hash, so a stale copy is impossible
		res.header('Cache-Control', 'public, max-age=31536000, immutable')
		return res.send(await fsp.readFile(filePath, 'utf8'))
	})

	instance.get(AR.route('/layers.bin.gz'), async (req, res) => {
		for (const [key, value] of Object.entries(BASE_HEADERS)) {
			res = res.header(key, value)
		}
		await LayerEngine.ready
		const ifNoneMatch = req.headers['if-none-match']
		const etag = `"${LayerEngine.hash}"`
		res.header('ETag', etag)
		res.header('Cache-Control', 'no-cache')
		res.header(AR.LAYER_DATA_HASH_HEADER, LayerData.hash)
		const { layerData } = req.query as { layerData?: string }
		if (layerData && layerData !== LayerData.hash) return res.code(409).send()
		if (ifNoneMatch && ifNoneMatch === etag) {
			return res.code(304).send()
		}

		// the largest response the app makes, and a bare createReadStream gave it neither a Content-Length (so no
		// download progress) nor Range support (so an interrupted download restarted from zero). send handles both.
		// Its own validators are off: the etag above hashes the file's contents, which is what the client caches on.
		const artifact = LayerEngine.servedArtifact()
		const sent = await send(req.raw, encodeURI(path.basename(artifact.path)), {
			root: path.dirname(artifact.path),
			etag: false,
			cacheControl: false,
		})
		res.code(sent.statusCode).headers(sent.headers)
		res.header('Content-Type', artifact.contentType)
		return res.send(sent.stream)
	})

	instance.get(AR.route('/layer-data.json'), async (req, res) => {
		for (const [key, value] of Object.entries(BASE_HEADERS)) {
			res = res.header(key, value)
		}
		const etag = `"${LayerData.hash}"`
		res.header('ETag', etag)
		res.header('Cache-Control', 'no-cache')
		if (req.headers['if-none-match'] === etag) {
			return res.code(304).send()
		}
		res.header('Content-Type', 'application/json')
		res.header('Vary', 'Accept-Encoding')
		const acceptEncoding = req.headers['accept-encoding'] ?? ''
		if (/\bbr\b/.test(acceptEncoding)) {
			res.header('Content-Encoding', 'br')
			return res.send(LayerData.brotli)
		}
		if (acceptEncoding.includes('gzip')) {
			res.header('Content-Encoding', 'gzip')
			return res.send(LayerData.gzipped)
		}
		return res.send(LayerData.raw)
	})

	instance.get(AR.route('/check-auth'), async (req, res) => {
		const ctx = buildHttpRequestContext(req, res)
		const authRes = await authorizeRequest(ctx, res)
		if (authRes.code !== 'ok') {
			return ctx.res.status(401).send({ error: 'Unauthorized' })
		}
		return res.status(200).send({ status: 'ok' })
	})

	// Keyed on the request object, so an entry lives exactly as long as its request. A websocket upgrade never
	// completes an http response, so a hook that removes the entry on response would miss every /orpc connection.
	const authedCtxs = new WeakMap<FastifyRequest, C.FastifyRequestFull & C.AuthedUser>()
	function getAuthedCtx(req: FastifyRequest) {
		const ctx = authedCtxs.get(req)
		if (!ctx) {
			throw new Error('No authed context found')
		}
		return ctx
	}

	instance.addHook('preValidation', async (req, reply) => {
		const baseCtx = buildFastifyRequestContext(req)
		if (baseCtx.route?.def.authed === false || AR.PUBLIC_FILES.has(req.url.split('?', 1)[0])) return
		const authRes = await authorizeRequest(baseCtx, reply)
		const servesPage = baseCtx.route?.def.handle === 'page' && !wantsHistoryRaw(req, baseCtx.route)
		switch (authRes.code) {
			case 'ok':
				authedCtxs.set(req, authRes.ctx)
				break
			case 'unauthorized:no-cookie':
			case 'unauthorized:no-session':
			case 'unauthorized:expired':
			case 'unauthorized:not-found':
				reply = Sessions.clearInvalidSession({ ...CS.init(), res: reply })
				if (servesPage) {
					rememberLoginReturnTo(req, reply)
					// unauthenticated visitors get the public login page at '/', not an automatic bounce to discord
					if (baseCtx.route?.def.id === '/') return sendHtmlPage(reply, Landing.landingHtml(req.headers['accept-language']), 200)
					return await reply.redirect(AR.route('/'), 302)
				} else {
					return await reply
						.status(401)
						.send(I18n.translatorForRequest(req.headers['accept-language']).text(USR_Msgs.unAuthenticated()))
				}
			case 'err:permission-denied':
				if (servesPage) return sendHtmlPage(reply, Landing.forbiddenHtml(req.headers['accept-language']), 403)
				return await reply
					.status(401)
					.send(I18n.translatorForRequest(req.headers['accept-language']).text(USR_Msgs.noApplicationAccess()))
			default:
				assertNever(authRes)
		}
	})

	instance.addHook('onResponse', async (req, res) => {
		const statusCode = res.statusCode
		if (statusCode >= 400) {
			req.log.warn('Response %d for %s %s', statusCode, req.method, req.url)
		}
	})

	instance.addContentTypeParser('*', (request, payload, done) => {
		// Fully utilize oRPC feature by allowing any content type
		// And let oRPC parse the body manually by passing `undefined`
		done(null, undefined)
	})

	// A match's event history is upwards of a megabyte of json and compresses ~11x. `ws` leaves permessage-deflate
	// off by default because it costs a zlib context per connection, so the threshold keeps the live chat stream's
	// small frames uncompressed and no-context-takeover keeps a sliding window from being retained per socket. Each
	// socket still holds its zlib state once it has compressed a frame. memLevel 7 cuts that by 64KB at no measurable
	// cost in ratio. The window stays at 32KB: event history repeats the same players' records tens of KB apart, and an
	// 8KB window sends ~60% more bytes for it.
	instance.register(fastifyWebsocket, {
		options: {
			perMessageDeflate: {
				threshold: 1024,
				serverNoContextTakeover: true,
				clientNoContextTakeover: true,
				zlibDeflateOptions: { memLevel: 7 },
			},
		},
	})
	instance.register(async function (instance) {
		instance.get(AR.route('/orpc'), { websocket: true, preValidation: refuseCrossOriginUpgrade }, async (connection, req) => {
			// carries the connection-level signal; orpc middleware narrows it per-call
			const ctx = createOrpcSessionBase(getAuthedCtx(req), connection)
			void ORPCServer.orpcHandler.upgrade(connection, { context: ctx })
		})
		// server agents stream a squad server's logs + proxy RCON here; token-authed, no oRPC (see server-agent.server.ts)
		instance.get(AR.route('/server-agent'), { websocket: true }, async (connection, req) => {
			ServerAgent.handleConnection(connection, req)
		})
	})

	// -------- MCP --------
	instance.post(AR.route('/mcp'), async (req, reply) => {
		const auth = await ExposedApi.authenticate(buildFastifyRequestContext(req))
		if (auth.code !== 'ok') return sendApiUnauthorized(reply, auth)
		reply.hijack()
		await Mcp.handleRequest(auth.ctx, req.raw, reply.raw, req.body)
	})
	instance.get(AR.route('/mcp/tools.json'), async (_req, reply) => reply.type('application/json').send(Mcp.describe()))
	// the MCP server is stateless, so there is no session stream to open or session to end
	instance.route({
		method: ['GET', 'DELETE'],
		url: AR.route('/mcp'),
		handler: async (_req, reply) => reply.code(405).header('Allow', 'POST').send(),
	})

	// -------- REST --------
	RestApi.register(instance, buildFastifyRequestContext)
	ConsoleTextApi.register(instance, buildFastifyRequestContext)

	// -------- OAuth --------
	OAuth.registerRoutes(instance, buildFastifyRequestContext)

	// -------- webpage serving --------
	async function getHtmlResponse(req: FastifyRequest, res: FastifyReply) {
		for (const [key, value] of Object.entries(BASE_HEADERS)) {
			res.header(key, value)
		}
		// resolves the default-server-id cookie for this page load: sets it to the default/first available server, or
		// clears it when no server is available, so the '/' route can redirect to /servers instead of /servers/undefined
		SquadServer.manageDefaultServerIdForRequest(buildHttpRequestContext(req, res))
		switch (ENV.NODE_ENV) {
			case 'development': {
				// --------  dev server proxy setup --------
				// When running in dev mode, we're proxying all html routes through to fastify so we can do auth and stuff. Non-proxied routes will just return the dev index.html, So we can just get it from the dev server. convoluted, but easier than trying to deeply integrate vite into fastify like what @fastify/vite does(badly)
				return res
					.type('text/html')
					.header('Access-Control-Allow-Origin', '*')
					.header('Access-Control-Allow-Methods', '*')
					.header('Access-Control-Allow-Headers', '*')
					.send('')
			}
			case 'test':
			case 'production': {
				return res.sendFile('index.html')
			}
			default:
				assertNever(ENV.NODE_ENV)
		}
	}

	instance.get(AR.route('/nav-link-icon'), async (req, res) => {
		const { url } = req.query as { url?: string }
		const icon = url ? await NavLinkIcons.get(getAuthedCtx(req), url) : null
		if (!icon) return res.code(404).send()
		res.header('Cache-Control', 'private, max-age=86400')
		res.header('ETag', icon.etag)
		if (req.headers['if-none-match'] === icon.etag) return res.code(304).send()
		// an svg icon opened directly as a page must not run scripts on SLM's origin
		res.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
		res.header('X-Content-Type-Options', 'nosniff')
		res.header('Content-Type', icon.contentType)
		return res.send(icon.body)
	})

	// The history page, or its results as plain text or csv (see HQ.negotiateContentType and History.searchRaw), with
	// the next page's url in a Link header. The same url answers all three, so it varies on Accept.
	instance.get(AR.route('/history'), async (req, res) => {
		res.header('Vary', 'Accept')
		const search = historySearchOf(req)
		const contentType = HQ.negotiateContentType(search.contentType, req.headers.accept)
		if (contentType === 'text/html') return getHtmlResponse(req, res)

		const t = I18n.translatorForRequest(req.headers['accept-language'])
		const ctx = getAuthedCtx(req)
		const denied = await Rbac.tryDenyProcedureAccess(ctx, 'history.query', undefined)
		if (denied)
			return res
				.status(403)
				.type('text/plain; charset=utf-8')
				.send(t.text(RBAC_Msgs.permissionDenied(denied)))
		res.type(`${contentType}; charset=utf-8`)
		const failureText = (failure: { code: string; message?: string | Msgs.TString }) =>
			failure.message === undefined ? failure.code : typeof failure.message === 'string' ? failure.message : t.text(failure.message)
		const result = await History.searchRaw(ctx, search, contentType, History.DEFAULT_RENDER)
		switch (result.code) {
			case 'ok':
				break
			case 'err:no-raw-form':
				res.type('text/plain; charset=utf-8')
				return res.status(406).send(t.text(HistoryMsgs.rawFormUnavailable(contentType)))
			case 'err:not-found':
				return res.status(404).send(t.text(HistoryMsgs.textSelectionNotFound()))
			case 'err:invalid-query':
			case 'err:too-broad':
			case 'err:invalid-node':
				return res.status(400).send(t.text(HistoryMsgs.queryFailed(failureText(result))))
			default:
				return res.status(500).send(t.text(HistoryMsgs.queryFailed(failureText(result))))
		}
		if (result.next) {
			const next = new URL(req.url, ENV.ORIGIN)
			if (result.next.cursor) next.searchParams.set('cursor', JSON.stringify(result.next.cursor))
			if (result.next.page) next.searchParams.set('page', String(result.next.page))
			res.header('Link', `<${next.href}>; rel="next"`)
		}
		if (contentType === 'text/csv') {
			res.header('Content-Disposition', `inline; filename="history-${search.type}${search.page ? `-${search.page}` : ''}.csv"`)
		}
		const eol = contentType === 'text/csv' ? '\r\n' : '\n'
		return res.send(result.body === '' ? '' : `${result.body}${eol}`)
	})

	instance.get('/', getHtmlResponse)
	instance.get('/*', getHtmlResponse)

	// --------  start server  --------
	instance.log.info('Starting server...')

	await instance.listen({ port: ENV.PORT, host: ENV.HOST })
	const serverClosed = new Promise((resolve) => {
		instance.server.on('closed', () => {
			resolve('Server closed')
		})
	})
	return { serverClosed }
})

export async function authorizeRequest<T extends C.FastifyRequestFull>(ctx: T, res?: FastifyReply) {
	const validSessionRes = await Sessions.validateAndUpdate({ ...ctx, res })
	if (validSessionRes.code !== 'ok') {
		return validSessionRes
	}

	const authedCtx: T & C.AuthedUser = {
		...ctx,
		// note: we actually modify this objefct in-place when linking/unlinking steam accounts in src/server/systems/users.ts
		user: validSessionRes.user,
		sessionId: validSessionRes.sessionId,
		expiresAt: validSessionRes.expiresAt,
	}

	const span = Otel.trace.getActiveSpan()

	if (span) {
		span.setAttributes({
			username: authedCtx.user.username,
			user_id: authedCtx.user.discordId.toString(),
			sessionid_prefix: authedCtx.sessionId.slice(0, 8),
		})
	}

	return {
		code: 'ok' as const,
		ctx: authedCtx,
	}
}

// With the websocket handler this will run once per connection.
export function createOrpcSessionBase(ctx: C.FastifyRequestFull & C.AuthedUser, websocket: WebSocket): C.OrpcBase {
	// reconnecting clients send the id they last held as `?prior=`, so the socket picks up its held presence
	// (activity + locks) in place with no visible break and leaves no ghost "other session"; otherwise mint a fresh id
	const priorClientId =
		typeof (ctx.req.query as { prior?: unknown })?.prior === 'string' ? (ctx.req.query as { prior: string }).prior : undefined
	const wsClientId = UserPresence.reclaimClientId(ctx.user.discordId, priorClientId) ?? createId(32)
	// the hash of the layer data the client loaded, sent on every connect (see resolveWsUrl in orpc.client.ts)
	const clientLayerData = (ctx.req.query as { layerData?: unknown })?.layerData
	let layerData: C.LayerDataSession['layerData'] = 'stale'
	if (clientLayerData === LayerData.hash) layerData = 'current'
	else if (clientLayerData === AR.NO_LAYER_DATA) layerData = 'none'

	const wsCtx: C.OrpcBase & C.Websocket = {
		wsClientId,
		...ctx,
		ws: websocket,
		layerData,
	}

	WsSessionSys.registerClient(wsCtx)
	return wsCtx
}

// A browser can attach the session cookie to a websocket handshake another site's page opened, and the socket carries
// every procedure the user can call. Browsers always send Origin on a handshake, so one with no Origin is not a browser
// and carries no ambient cookie.
async function refuseCrossOriginUpgrade(req: FastifyRequest, reply: FastifyReply) {
	const origin = req.headers.origin
	if (origin === undefined) return
	if (isAllowedOrigin(origin, req.headers.host)) return
	log.warn('refused a websocket upgrade from origin %s', origin)
	return reply.code(403).send()
}

function isAllowedOrigin(origin: string, host: string | undefined): boolean {
	let parsed: URL
	try {
		parsed = new URL(origin)
	} catch {
		return false
	}
	if (parsed.origin === new URL(ENV.ORIGIN).origin) return true
	// vite's proxy rewrites Host to the app's own port, so a dev page opened at 127.0.0.1 rather than ORIGIN's
	// localhost would match neither check
	if (ENV.NODE_ENV === 'development' && LOOPBACK_HOSTNAMES.has(parsed.hostname)) return true
	return host !== undefined && parsed.host === host
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

// Only the OAuth consent page is returned to after signing in: an MCP client opens it in a browser that may not be
// signed in yet, and the request it carries would otherwise be lost.
const LOGIN_RETURN_PATH = '/oauth/authorize'
const LOGIN_RETURN_MAX_AGE_SEC = 10 * 60

function isLoginReturnPath(path: string | undefined): path is string {
	return !!path && (path === LOGIN_RETURN_PATH || path.startsWith(`${LOGIN_RETURN_PATH}?`))
}

function rememberLoginReturnTo(req: FastifyRequest, reply: FastifyReply) {
	if (!isLoginReturnPath(req.url)) return
	reply.cookie(AR.COOKIE_KEY.enum['login-return-to'], req.url, {
		...AR.COOKIE_DEFAULTS,
		secure: ENV.ORIGIN.startsWith('https:'),
		maxAge: LOGIN_RETURN_MAX_AGE_SEC,
	})
}

function takeLoginReturnTo(req: FastifyRequest, reply: FastifyReply): string {
	const cookies = req.headers.cookie ? AR.parseCookies(req.headers.cookie) : undefined
	const path = cookies?.['login-return-to']
	if (path === undefined) return AR.route('/')
	reply.cookie(AR.COOKIE_KEY.enum['login-return-to'], '', { ...AR.COOKIE_DEFAULTS, maxAge: 0 })
	return isLoginReturnPath(path) ? path : AR.route('/')
}

const API_VERSION_STR = EXP.formatApiVersion()
const MCP_PATH = AR.route('/mcp')

function isApiUrl(url: string) {
	return isUnder(url, MCP_PATH) || isUnder(url, EXP.REST_PREFIX)
}

function isUnder(url: string, prefix: string) {
	if (!url.startsWith(prefix)) return false
	const next = url[prefix.length]
	return next === undefined || next === '/' || next === '?'
}

function sendApiUnauthorized(reply: FastifyReply, auth: ExposedApi.Unauthorized) {
	if (auth.code === 'err:permission-denied') return reply.code(403).send(auth)
	return reply.code(401).header('WWW-Authenticate', OAuth.wwwAuthenticate('/mcp', auth.code)).send({ code: auth.code })
}

function historySearchOf(req: FastifyRequest): HQ.Search {
	return HQ.parseSearchParams(new URL(req.url, 'http://localhost').searchParams)
}

// A request for the history url that negotiated a raw form rather than the page. Refused as text rather than
// bounced to the login page, which only a browser could follow.
function wantsHistoryRaw(req: FastifyRequest, route: C.FastifyRequestFull['route']) {
	return route?.def.id === '/history' && HQ.negotiateContentType(historySearchOf(req).contentType, req.headers.accept) !== 'text/html'
}

function buildHttpRequestContext(req: FastifyRequest, res: FastifyReply): C.HttpRequestFull {
	const ctx = buildFastifyRequestContext(req)
	return { ...ctx, res: res }
}

function buildFastifyRequestContext(req: FastifyRequest): C.FastifyRequestFull {
	const patchedCtx = getPatchedCtx(req)
	const cookies = req.headers.cookie ? AR.parseCookies(req.headers.cookie) : ({} as AR.Cookies)
	const ctx: C.FastifyRequestFull = { ...patchedCtx, req, cookies }
	return ctx
}

function monkeyPatchContextAndLogs(request: FastifyRequest) {
	const route = AR.resolveRoute(request.url)
	// aborts if the client disconnects prematurely (see the onRequestAbort hook) or the process shuts down
	const abort = new AbortController()
	const signal = Prom.anySignal(CleanupSys.shutdownSignal, abort.signal)!
	const ctx: C.AttachedFastify = DB.withDb({ ...CS.init(), route: route ?? undefined, signal })
	// @ts-expect-error monkey patching. we don't include the full request context to avoid circular references
	request.ctx = ctx
	// @ts-expect-error monkey patching
	request.ctxAbort = abort
}

function getPatchedCtx(req: FastifyRequest): C.AttachedFastify {
	const ctx = (req as any).ctx as C.AttachedFastify
	return ctx
}
