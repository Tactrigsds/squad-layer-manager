// NOTE: we can't import anything here that would require a path alias, even recursively because it's used in vite.config.ts

import Cookie from 'cookie'

import * as Arr from './lib/array-utils.ts'
import { z } from './lib/zod.ts'

type GenericRouteDefinition = {
	id: string
	handle: 'page' | 'custom'
	websocket: boolean
	params: ParamsBase
	authed: boolean
	layerData: boolean
	link: (...paramValues: ToGenericStrings<ParamsBase>) => string
	regex: RegExp
}

type ToGenericStrings<T extends ParamsBase> = T extends never[]
	? []
	: {
			[K in keyof T]: K extends keyof string[] ? T[K] : string
		}

type ParamsBase<U extends string = string> = U[]

export type RouteDefinition<Params extends ParamsBase, Handle extends 'page' | 'custom'> = {
	id: string
	handle: Handle
	websocket: boolean
	params: Params
	authed: boolean
	// whether the page loads layer data. One that does not connects its socket without it (see C.LayerDataSession)
	layerData: boolean
	link: GetLink<Params>
	regex: RegExp
}

type GetLink<Params extends ParamsBase> = (...args: ToGenericStrings<Params>) => string

export const routes = [
	defRoute('/login', [], 'custom', { authed: false }),
	defRoute('/login/callback', [], 'custom', { authed: false }),
	// the username form the no-auth login portal posts to; only registered when discord auth is off
	defRoute('/login/no-auth', [], 'custom', { authed: false }),
	// authed:false so a signed-in but unauthorized user (shown the 403 page) can still log out to switch accounts
	defRoute('/logout', [], 'custom', { authed: false }),

	// the shim modules a packaged plugin's bundles import `slm/*` and the shared packages through, and
	// the browser-facing files of a packaged plugin. See models/plugin-api-shim.models.ts.
	defRoute('/plugin-api/*', [], 'custom'),
	defRoute('/plugin-assets/*', [], 'custom'),

	defRoute('/layers.bin.gz', [], 'custom'),
	defRoute('/layer-data.json', [], 'custom'),
	defRoute('/check-auth', [], 'custom'),
	// the icon for a configured nav link, ?url=<the link's url> (see nav-link-icons.server.ts)
	defRoute('/nav-link-icon', [], 'custom'),

	defRoute('/orpc', [], 'custom', { websocket: true }),
	// server agents authenticate with a per-server token, not a session cookie, so this route is unauthed and
	// validates the token itself (see server-agent.server.ts)
	defRoute('/server-agent', [], 'custom', { websocket: true, authed: false }),
	// authenticated by a personal access token rather than the session cookie (see exposed-api.server.ts)
	defRoute('/mcp', [], 'custom', { authed: false }),
	defRoute('/mcp/tools.json', [], 'custom', { authed: false }),
	// OAuth 2.1 for the MCP server and the REST API (see oauth.server.ts). The consent page, /oauth/authorize, is a page.
	defRoute('/.well-known/oauth-authorization-server', [], 'custom', { authed: false }),
	defRoute('/.well-known/oauth-protected-resource', [], 'custom', { authed: false }),
	defRoute('/.well-known/oauth-protected-resource/*', [], 'custom', { authed: false }),
	defRoute('/oauth/register', [], 'custom', { authed: false }),
	defRoute('/oauth/token', [], 'custom', { authed: false }),
	defRoute('/oauth/revoke', [], 'custom', { authed: false }),
	defRoute('/api/v1/*', [], 'custom', { authed: false }),

	defRoute('/', [], 'page'),
	defRoute('/servers/:id', ['id'] as const, 'page'),
	// a server's console on its own, for a popup window. Served by its own client entry (see main.tsx)
	defRoute('/servers/:id/console', ['id'] as const, 'page', { layerData: false }),
	// a layer's details on their own, for a popup window. Served by its own client entry (see main.tsx)
	defRoute('/layers/:id/scores', ['id'] as const, 'page'),
	defRoute('/layers/:id/details', ['id'] as const, 'page'),
	// the page, or its results as plain text for a request asking for that (see HQ.negotiateContentType)
	defRoute('/history', [], 'page'),
	defRoute('/*', [], 'page'),
] as const satisfies GenericRouteDefinition[]

export type KnownRoutes = typeof routes
export type KnownRoute = KnownRoutes[number]
export type KnownRouteId = KnownRoute['id']
export type PageRoutes = Extract<KnownRoute, { handle: 'page' }>
export type PageRouteId = PageRoutes['id']
export type RouteDefForId<R extends KnownRouteId> = Extract<KnownRoutes[number], { id: R }>

export type RouteParamObj<R extends KnownRouteId> = RouteDefForId<R>['params'] extends never[]
	? never
	: { [k in RouteDefForId<R>['params'][number]]: string }

export type ResolvedRoute<R extends KnownRouteId = KnownRouteId> = {
	id: R
	path: string
	def: RouteDefForId<R>
	params: RouteParamObj<R>
}

function defRoute<T extends string, Params extends ParamsBase, Handle extends 'page' | 'custom'>(
	str: T,
	params: Params,
	handle: Handle,
	options?: { websocket?: boolean; link?: GetLink<Params>; authed?: boolean; layerData?: boolean },
) {
	const getLink: GetLink<Params> =
		options?.link ??
		((...params) => {
			if (params.length === 0) return str
			// first segment will be empty, but that's fine
			const segments = str.split('/')
			const paramSegments = []
			for (let i = 0; i < segments.length; i++) {
				if (segments[i].startsWith(':') || segments[i] === '*') {
					paramSegments.push(i)
				}
			}
			if (paramSegments.length !== params.length) throw new Error(`Invalid number of parameters for route ${str}`)
			for (let i = 0; i < params.length; i++) {
				segments[paramSegments[i]] = params[i]
			}
			return segments.join('/')
		})

	return {
		id: str,
		params: params as Params,
		authed: options?.authed ?? true,
		layerData: options?.layerData ?? true,

		link: getLink,

		handle: handle,
		websocket: options?.websocket ?? false,
		regex: getRouteRegex(str),
	} satisfies RouteDefinition<Params, Handle>
}

function routeForId<Id extends KnownRouteId>(id: Id) {
	return routes.find((route) => route.id === id) as RouteDefForId<Id>
}

export function route<R extends KnownRouteId>(path: R) {
	if (!routes.some((r) => r.id === path)) {
		throw new Error(`Route ${path} is not defined in the routes object`)
	}
	return path
}

export function link<R extends KnownRouteId>(id: R, ...args: ToGenericStrings<RouteDefForId<R>['params']>) {
	const route: GenericRouteDefinition = routeForId(id)
	return route.link(...args.map((arg, index) => (route.params[index] === '*' ? arg : encodeURIComponent(arg))))
}

export function checkResolvedRouteInIds<R extends KnownRouteId>(
	resolvedRoute: ResolvedRoute<KnownRouteId> | undefined | null,
	...targets: R[]
): ResolvedRoute<R> | undefined {
	if (!resolvedRoute) return
	if (!Arr.includes(targets, resolvedRoute.def.id)) return
	return resolvedRoute as unknown as ResolvedRoute<R>
}

export function isRouteOfHandleType<T extends 'page' | 'custom'>(
	route: GenericRouteDefinition,
	handle: T,
): route is Extract<GenericRouteDefinition, { handle: T }> {
	return route.handle === handle
}

export function resolveRoute(path: string, opts?: { expectedHandleType?: 'page' | 'custom' }): ResolvedRoute | null {
	for (const routeDef of Object.values(routes)) {
		const match = routeDef.regex.exec(path)
		if (!match) continue

		const paramsArr: [string, string][] = []
		if (match.groups) {
			for (const [key, value] of Object.entries(match.groups)) {
				if (value !== undefined) {
					paramsArr.push([key.startsWith('__glob') ? '*' : key, value])
				}
			}
		}

		if (opts?.expectedHandleType && routeDef.handle !== opts.expectedHandleType) return null
		const params = Object.fromEntries(paramsArr)
		return {
			id: routeDef.id,
			// eww
			path: (link as any)(routeDef.id, ...paramsArr.map(([_, value]) => value)) as string,
			def: routeDef,
			params: params as RouteParamObj<KnownRouteId>,
		}
	}

	return null
}

export function getRouteRegex(id: string): RegExp {
	if (id === '/') {
		return new RegExp(`^/?(?:\\?.*)?$`)
	}

	// Remove trailing slash and escape special regex characters
	const cleanPath = id.replace(/\/$/, '')
	let globIdx = 0
	const regex = cleanPath
		.split('/')
		.map((segment) => {
			if (segment.startsWith('__glob')) throw new Error('Invalid route segment: __glob__')
			if (segment === '*') {
				return `(?<__glob${globIdx++}__>.*)`
			}
			if (segment.startsWith(':')) {
				// Ensure parameter captures at least one character, but stop at query params
				return `(?<${segment.substring(1)}>[^/?]+)`
			}
			// Escape special regex characters
			return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		})
		.join('/')

	return new RegExp(`^${regex}/?(?:\\?.*)?$`)
}

export const COOKIE_KEY = z.enum([
	// stores the squad server that should be defaulted to on page load.
	'default-server-id',

	// stores the session id for the user. the client always expects this cookie to be present.
	'session-id',

	// the OAuth consent page a signed-out user was sent away from, to return to once they sign in
	'login-return-to',
])
// lax keeps cookies off cross-site subresource requests and websocket handshakes, while a link followed from another
// site still arrives signed in
export const COOKIE_DEFAULTS = { path: '/', httpOnly: true, sameSite: 'lax' } as const
export type CookieKey = z.infer<typeof COOKIE_KEY>

// files in public/ that are served without a session, so the landing and 403 pages show the icon too
export const PUBLIC_FILES: ReadonlySet<string> = new Set([
	'/favicon.ico',
	'/favicon.svg',
	'/icon-192.png',
	'/icon-512.png',
	'/apple-touch-icon.png',
	'/maskable-icon.png',
	'/manifest.webmanifest',
])

// the close code of a websocket whose session ended (logout, expiry, or losing site access) while it was open
export const SESSION_ENDED_CLOSE_CODE = 4001

export type Cookies = Record<CookieKey, string | undefined>

export function parseCookies(raw: string) {
	return Cookie.parse(raw) as Cookies
}

// -------- the layer artifact pair on the wire --------

// The ETags of /layers.bin.gz and /layer-data.json are the sha256 of the body. A proxy that re-encodes a response
// may weaken its ETag, and the hash is what the client keys its cache and skew checks on, so that is what comes out.
// Null for anything that is not such an ETag, which the client treats as "unknown" rather than trusting.
export function parseContentHashEtag(etag: string | null): string | null {
	const match = etag?.match(/^(?:W\/)?"([0-9a-f]{64})"$/)
	return match ? match[1] : null
}

// What a page that loads no layer data sends as its socket's layer data hash (see C.LayerDataSession)
export const NO_LAYER_DATA = 'none'

// Sent with every /layers.bin.gz response, 304s included: the content hash of the layer-data.json the artifact pairs with
export const LAYER_DATA_HASH_HEADER = 'X-Layer-Data-Hash'

export function parseLayerDataHashHeader(value: string | null): string | null {
	return value && /^[0-9a-f]{64}$/.test(value) ? value : null
}
