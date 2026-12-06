import { createORPCClient, onError, ORPCError } from '@orpc/client'
import { RPCLink } from '@orpc/client/websocket'
import type { RouterClient } from '@orpc/server'
import { createTanstackQueryUtils } from '@orpc/tanstack-query'
import { onlineManager, QueryClient } from '@tanstack/react-query'
import { WebSocket } from 'partysocket'

import * as AR from '@/app-routes'
import * as ReactRx from '@/lib/react-rxjs'
import * as Rx from '@/lib/rxjs'
import { toast } from '@/lib/toast'
import * as Zus from '@/lib/zustand'
import * as RPC_Msgs from '@/messages/rpc.messages'
import * as PA from '@/models/procedure-access.models'
import * as SM from '@/models/squad.models'
import * as RBAC from '@/rbac.models'
import * as ConfigClient from '@/systems/config.client'
import * as LayerDataClient from '@/systems/layer-data.client'
import { tr } from '@/systems/messages.client'

import { formatVersion } from './lib/versioning'

const wsHostname = window.location.origin.replace(/^http/, 'ws').replace(/\/$/, '')
const wsUrl = `${wsHostname}${AR.route('/orpc')}`

// On reconnect, tell the server the id we last held so it reclaims that exact presence entry (activity +
// locks) and evicts our stale socket, instead of minting a fresh id and leaving a ghost that reads as an
// "other active session". partysocket re-invokes this per connect; empty on the first connect (no id yet).
// Every connect also names the layer data this page loaded (see C.LayerDataSession).
async function resolveWsUrl(): Promise<string> {
	let layerData = AR.NO_LAYER_DATA
	if (LayerDataClient.PAGE_LOADS_LAYER_DATA) {
		await LayerDataClient.setup()
		layerData = LayerDataClient.hash!
	}
	const params = new URLSearchParams({ layerData })
	const priorClientId = ConfigClient.getConfig()?.wsClientId
	if (priorClientId) params.set('prior', priorClientId)
	return `${wsUrl}?${params}`
}
const websocket = new WebSocket(resolveWsUrl)

// read off the socket rather than connectStatus$, because a close event fails the in-flight calls and moves the status
// in an order we don't control: readyState is already CLOSING/CLOSED by the time those rejections land.
function transportOpen() {
	return websocket.readyState === WebSocket.OPEN
}

const orpcLink = new RPCLink({
	// partysocket's WebSocket is a drop-in replacement, but types its readyState as
	// `number` rather than the DOM WebSocket's `0 | 1 | 2 | 3` literal union that
	// RPCLink expects. Cast to bridge the (behaviorally compatible) gap.
	websocket: websocket as unknown as globalThis.WebSocket,
	clientInterceptors: [
		onError((error) => {
			// AbortErrors happen whenever an unsubscribe happens, we can safely ignore them
			if (error instanceof Error && error.name === 'AbortError') return
			if (error instanceof ORPCError && error.message === PA.STALE_LAYER_DATA) {
				reloadForSkew("Layer pool changed (the server refused this page's layer data)", RPC_Msgs.layerPoolUpdated())
				return
			}
			console.error(error)
			// a dropped socket fails every in-flight call at once, and none of those failures tell the user anything the
			// reconnect toast isn't already saying. Only calls that failed while the transport was up are real news.
			if (!transportOpen()) return
			if (error instanceof Error) {
				toast.error(...tr.toast(RPC_Msgs.transportError(error.message)))
			} else {
				toast.error(...tr.toast(RPC_Msgs.transportError(tr.text(RPC_Msgs.unknownError()))))
			}
		}),
	],
})

const _orpcClient: RouterClient<PA.ClientRouter> = createORPCClient(orpcLink)
websocket.addEventListener('close', () => {
	console.log('WebSocket close event')
})
websocket.addEventListener('error', () => {
	console.log('WebSocket error event')
})

const opened$ = Rx.fromEvent(websocket, 'open')
const closed$ = Rx.fromEvent(websocket, 'close')
const error$ = Rx.fromEvent(websocket, 'error')

let previousConnections = false
let disconnectTime: number | undefined

export type ConnectionStatus = 'open' | 'closed' | 'pending' | 'reconnecting'

export const [useConnectStatus, connectStatus$] = (() => {
	const connectStatusCold$: Rx.Observable<ConnectionStatus> = Rx.merge(
		Rx.of(websocket.readyState === WebSocket.OPEN ? ('open' as const) : ('pending' as const)).pipe(
			Rx.map((state) => state as ConnectionStatus),
		),
		opened$.pipe(Rx.map(() => 'open' as const)),
		closed$.pipe(Rx.map(() => 'reconnecting' as const)),
	).pipe(
		Rx.distinctUntilChanged(),
		Rx.switchMap((status) => {
			if (status === 'reconnecting') return Rx.concat(Rx.of(status), Rx.of('closed' as const).pipe(Rx.delay(750))) // don't indicate there's anything wrong until we haven't been able to reconnect for a while
			return Rx.of(status)
		}),
	)

	return ReactRx.bindWithDefault(connectStatusCold$, 'pending')
})()

connectStatus$.subscribe()

// tanstack's own notion of "online" is navigator.onLine, which stays true when our websocket is the only thing that
// died. Driving it off the socket instead means queries and mutations pause for the outage and resume on reconnect,
// rather than each one burning its retries against a transport that cannot answer.
//
// Only a sustained outage counts as offline. 'pending' is a socket that has never opened yet, and reporting that as
// offline would pause every query on the initial page load: tanstack only un-pauses a query when it is both online
// AND the document is visible (see canContinue in its retryer), and it notifies on change, so a load that goes
// offline -> online while the page is hidden leaves those queries paused for good. The link buffers calls made
// before the socket opens anyway, so there is nothing to pause for here.
connectStatus$
	.pipe(
		Rx.map((status) => status !== 'closed'),
		Rx.distinctUntilChanged(),
	)
	.subscribe((online) => onlineManager.setOnline(online))

// A backgrounded tab's socket is dropped externally (OS suspension, network sleep, a proxy idle-timeout) while nothing
// on either side keeps it alive. partysocket has no liveness detection, so the dead socket only surfaces as a close
// event around the moment the tab is refocused, and its first reconnect attempt then waits minReconnectionDelay (1-5s).
// On refocus we force an immediate reconnect (resets partysocket's retry backoff to 0), so recovery is near-instant.
//
// A suspended page cannot answer the server's pings either (ws-session.server.ts), so after a long enough suspension
// the server has already closed the socket. iOS can resume the page with that socket still reading as OPEN, and no
// close event arrives until the OS gives up on it. After such a resume a cheap call goes out, and a socket that
// delivers nothing before the probe window closes is treated as dead.
const SUSPECT_AFTER_HIDDEN_MS = 60_000
const RESUME_PROBE_MS = 3_000
let becameVisibleAt = document.hidden ? 0 : Date.now()
let hiddenAt = document.hidden ? Date.now() : null
let lastMessageAt = 0
websocket.addEventListener('message', () => {
	lastMessageAt = Date.now()
})
function onResume() {
	const hiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt
	hiddenAt = null
	becameVisibleAt = Date.now()
	if (!transportOpen()) {
		websocket.reconnect()
		return
	}
	if (hiddenFor < SUSPECT_AFTER_HIDDEN_MS) return
	const resumedAt = becameVisibleAt
	const probe = new AbortController()
	_orpcClient.users.getLoggedInUser(undefined, { signal: probe.signal }).catch(() => {})
	setTimeout(() => {
		probe.abort()
		if (becameVisibleAt !== resumedAt || document.hidden || !transportOpen()) return
		if (lastMessageAt >= resumedAt) return
		console.warn(`WebSocket silent for ${RESUME_PROBE_MS}ms after ${Math.round(hiddenFor / 1000)}s hidden, reconnecting`)
		websocket.reconnect()
	}, RESUME_PROBE_MS)
}
document.addEventListener('visibilitychange', () => {
	if (document.hidden) hiddenAt ??= Date.now()
	else onResume()
})
// a page restored from the back/forward cache was hidden for as long as it sat there
window.addEventListener('pagehide', () => {
	hiddenAt ??= Date.now()
})
window.addEventListener('pageshow', (event) => {
	if (event.persisted) onResume()
})

// A disconnect discovered at or just after refocus is the expected idle-drop, and it recovers on its own within a
// second or two, so warning about it is just noise. This grace window suppresses the toast for that case while still
// reporting a genuine outage that happens (or persists) while the user is actively looking at the tab.
const REFOCUS_GRACE_MS = 3_000
const shouldWarnDisconnected$ = Rx.combineLatest([
	connectStatus$,
	Rx.fromEvent(document, 'visibilitychange').pipe(Rx.startWith(null)),
]).pipe(
	Rx.switchMap(([status]) => {
		if (status !== 'closed' || document.hidden) return Rx.of(false)
		const remaining = REFOCUS_GRACE_MS - (Date.now() - becameVisibleAt)
		if (remaining <= 0) return Rx.of(true)
		return Rx.concat(Rx.of(false), Rx.of(true).pipe(Rx.delay(remaining)))
	}),
	Rx.distinctUntilChanged(),
)

// one toast for the whole outage, replaced in place by its own resolution. Keyed so repeated close events can't stack
// copies of it, and unclearable because dismissing it wouldn't make the app usable again.
const RECONNECT_TOAST_ID = 'ws-reconnect'
let reconnectToastShown = false
shouldWarnDisconnected$.subscribe((warn) => {
	if (warn && !reconnectToastShown) {
		reconnectToastShown = true
		// the whole state is in the title: updating a toast by id merges into the existing one, so a description set
		// here would survive into the success toast that replaces it
		toast.loading(tr.text(RPC_Msgs.reconnecting()), {
			id: RECONNECT_TOAST_ID,
			duration: Infinity,
			dismissible: false,
		})
	} else if (!warn && reconnectToastShown) {
		reconnectToastShown = false
		// resolved because we reconnected -> tell the user; resolved because the tab went hidden while still down ->
		// just drop the toast, there is nothing to celebrate and no one watching
		if (transportOpen()) {
			toast.success(tr.text(RPC_Msgs.reconnected()), { id: RECONNECT_TOAST_ID, duration: 3_000, dismissible: true })
		} else {
			toast.dismiss(RECONNECT_TOAST_ID)
		}
	}
})

// suspending state observables only get their first-emit clock while the websocket is actually up, so a
// disconnect keeps them in Suspense (resolving on reconnect) instead of erroring them out. see ReactRx.bind
ReactRx.setTransportLive(
	connectStatus$.pipe(
		Rx.map((status) => status === 'open'),
		Rx.distinctUntilChanged(),
	),
)

opened$
	.pipe(
		Rx.tap(() => {
			if (disconnectTime) {
				const reconnectionDuration = Date.now() - disconnectTime
				console.log(`WebSocket reconnected to ${wsUrl} (took ${reconnectionDuration}ms)`)
				disconnectTime = undefined
			} else {
				console.log('WebSocket connection opened to ' + wsUrl)
			}
			if (previousConnections) void queryClient.invalidateQueries()
			previousConnections = true
		}),
		Rx.retry(),
	)
	.subscribe()

// -------- version skew protection --------
// A page is pinned to the build and the layer pool it loaded with, so it crosses over to a new one by reloading.
// The layer pool counts because its two halves are fetched once per page load and fed to a query worker that can
// outlive the page (see layer-queries.worker.ts).
let reloadScheduled = false
// set just before reloading onto a new version, so the next load can say what changed (see changelog.client.ts)
export const UPGRADED_KEY = 'slm:changelog:upgraded'
export function reloadForSkew(reason: string, message: Parameters<typeof tr.toast>[0], opts?: { upgraded?: boolean }) {
	if (reloadScheduled) return
	reloadScheduled = true
	if (opts?.upgraded) {
		try {
			sessionStorage.setItem(UPGRADED_KEY, '1')
		} catch {
			// storage blocked: the notice after the reload is a nicety
		}
	}
	toast.info(...tr.toast(message))
	setTimeout(() => {
		console.warn(`${reason}, reloading window`)
		window.location.reload()
	}, 500)
}

let previous: { sha: string; layerDataHash: string } | undefined
ConfigClient.Store.subscribe((config) => {
	if (!config) return
	if (!previous) {
		previous = { sha: config.PUBLIC_GIT_SHA, layerDataHash: config.layerDataHash }
		// the page may have fetched its layer data before a deploy and connected after it, so the first config is held
		// against what the page actually loaded rather than taken as the baseline
		if (LayerDataClient.hash !== null && LayerDataClient.hash !== config.layerDataHash) {
			reloadForSkew(`Layer pool changed (${LayerDataClient.hash} -> ${config.layerDataHash})`, RPC_Msgs.layerPoolUpdated())
		}
		console.log(`%cSLM version ${config.version} (${formatVersion(config.PUBLIC_GIT_BRANCH, config.PUBLIC_GIT_SHA)})`, 'color: limegreen')
	} else if (previous.sha !== config.PUBLIC_GIT_SHA) {
		reloadForSkew(`Version skew detected (${previous.sha} -> ${config.PUBLIC_GIT_SHA})`, RPC_Msgs.upgrading(), { upgraded: true })
	} else if (LayerDataClient.PAGE_LOADS_LAYER_DATA && previous.layerDataHash !== config.layerDataHash) {
		reloadForSkew(`Layer pool changed (${previous.layerDataHash} -> ${config.layerDataHash})`, RPC_Msgs.layerPoolUpdated())
	}
})

error$.subscribe(() => {
	console.error('Websocket encountered an error')
})

closed$
	.pipe(
		Rx.concatMap(async (event: any) => {
			disconnectTime = Date.now()
			console.error(`WebSocket connection closed: ${event.code}, ${event.reason?.reason}`)
			if (event.code === AR.SESSION_ENDED_CLOSE_CODE || websocket.retryCount > 5) await checkAuth()
		}),
	)
	.subscribe()

// Only a plain http request extends a session, and an open tab makes none of its own, so a tab kept open for days
// would otherwise be signed out once the session it loaded with runs out.
const SESSION_KEEPALIVE_INTERVAL = 1000 * 60 * 60
Rx.interval(SESSION_KEEPALIVE_INTERVAL).pipe(Rx.exhaustMap(checkAuth)).subscribe()

async function checkAuth() {
	let res: Response
	try {
		res = await fetch(AR.link('/check-auth'))
	} catch (err) {
		console.error('Failed to check auth', err)
		return
	}
	if (res.status === 401) window.location.href = AR.link('/')
}

// tanstack's default key hash is JSON.stringify, which throws on the discord ids we pass as query inputs.
// mirrors its key sorting so hashes stay stable regardless of property order. see hashKey in query-core
function hashQueryKey(queryKey: readonly unknown[]): string {
	return JSON.stringify(queryKey, (_, val) => {
		if (typeof val === 'bigint') return `${val}n`
		if (typeof val !== 'object' || val === null || Array.isArray(val)) return val
		const proto = Object.getPrototypeOf(val)
		if (proto !== Object.prototype && proto !== null) return val
		return Object.keys(val)
			.sort()
			.reduce<Record<string, unknown>>((sorted, key) => {
				sorted[key] = (val as Record<string, unknown>)[key]
				return sorted
			}, {})
	})
}

export const queryClient = new QueryClient({ defaultOptions: { queries: { queryKeyHashFn: hashQueryKey } } })
Zus.registerQueryClient(queryClient)
export const orpc = createTanstackQueryUtils(_orpcClient, { path: ['orpc'] })

const MAX_RETRY_DELAY = 10_000

// Resubscribing over a socket that is down just fails again, so the wait is for the transport to come back rather
// than a poll of it: the reconnect itself is the delay, and the reconnect toast is the report. Otherwise every
// watch subscription in the app retries at once after a reconnect, so identical delays would thunder against the
// server: half-jittered, capped exponential backoff. The socket can still drop during the backoff, so the wait for
// it holds there too rather than resubscribing into a dead transport.
function resubscribeDelay$(count: number): Rx.Observable<unknown> {
	const untilOpen$ = connectStatus$.pipe(
		Rx.filter((status) => status === 'open'),
		Rx.take(1),
	)
	if (!transportOpen()) return untilOpen$
	const backoffMs = Math.min(Math.pow(2, count) * 250, MAX_RETRY_DELAY)
	return Rx.timer(backoffMs / 2 + Math.random() * (backoffMs / 2)).pipe(Rx.concatMap(() => untilOpen$))
}

export type ObserveOpts<T, R> = {
	onError?: (error: any, count: number) => void
	// operators run inside the retried region, for handlers that must not lose an update: an exception thrown
	// here restarts the subscription the way a transport failure does, so the server's next snapshot replaces
	// whatever the failed update left behind. rxjs swallows an exception thrown from a subscribe callback and
	// keeps the subscription alive, so a handler placed there loses the update it threw on and nothing notices.
	apply?: (source$: Rx.Observable<T>) => Rx.Observable<R>
	// the stream is expected to end on its own (a permission denial, a plugin's finite iterable). every other
	// watch is infinite, so its completing is a fault and the subscription is re-established.
	finite?: boolean
}

/**
 * @param tag - identifies the subscription in logs, traces and error messages. Conventionally the router path,
 * e.g. 'squadServer.watchTickRate'.
 */
export function observe<T, R = T>(tag: string, task: () => Promise<Rx.ObservableInput<T>>, opts?: ObserveOpts<T, R>): Rx.Observable<R> {
	const source$ = Rx.from(Rx.Ext.toCold(task)).pipe(Rx.Ext.traceTag(`ORPC_${tag.replace(/[^0-9a-zA-Z_$]/g, '_')}`), Rx.concatAll())
	const applied$ = opts?.apply ? source$.pipe(opts.apply) : (source$ as Rx.Observable<unknown> as Rx.Observable<R>)
	const retried$ = applied$.pipe(
		Rx.retry({
			// without this the attempt count accumulates across the whole session, so a subscription that has
			// weathered a dozen reconnects ends up waiting tens of minutes before its next attempt
			resetOnSuccess: true,
			delay: (error, count) => {
				opts?.onError?.(error, count)
				// a dropped socket fails every in-flight subscription at once, and none of those failures tell the user
				// anything the reconnect toast isn't already saying
				if (transportOpen()) {
					console.error(`[${tag}] subscription failed (attempt ${count})`, error)
					if (count > 2) {
						// keyed per subscription so a stuck one replaces its own toast rather than stacking a new one each attempt
						const [subErrorMsg, subErrorOpts] = tr.toast(RPC_Msgs.subscriptionError(tag, error.message))
						toast.error(subErrorMsg, { ...subErrorOpts, id: `sub-error-${tag}` })
					}
				}
				return resubscribeDelay$(count)
			},
		}),
	)
	if (opts?.finite) return retried$
	return retried$.pipe(
		Rx.repeat({
			delay: (count) => {
				console.warn(`[${tag}] subscription ended, resubscribing (attempt ${count})`)
				return resubscribeDelay$(count)
			},
		}),
	)
}

/**
 * For a watch of one item, such as a rotation's or a filter's shared draft: once the item is deleted, the watch ends
 * and every resubscribe fails with NOT_FOUND. Nothing more can arrive, and the page reports the deletion itself (see
 * AppEventsClient.reportDeletion), so the stream holds quietly until its subscriber goes away rather than retrying
 * into an error toast.
 */
export function holdWhenNotFound<T>(): Rx.OperatorFunction<T, T> {
	return (source$) =>
		source$.pipe(
			Rx.catchError((error: unknown) =>
				error instanceof ORPCError && error.code === 'NOT_FOUND' ? Rx.NEVER : Rx.throwError(() => error),
			),
		)
}

/**
 * Drops the err:server-not-loaded value every per-server stream can emit (see SquadServer.stream$), and the denial one
 * yields while the caller may not view the server, so consumers keep their original payload type. Neither is this
 * layer's problem to report: the dashboard gates itself on squadServer.watchLoadedServers, which omits both, and swaps
 * in the unavailable view. The stream holds rather than erroring and resumes once the server or the access is back,
 * which is what makes that recovery automatic.
 */
export function dropUnavailable<T>(): Rx.OperatorFunction<T | SM.ServerNotLoaded | RBAC.PermissionDeniedResponse, T> {
	return Rx.filter((value): value is T => !SM.isServerNotLoaded(value) && !RBAC.isPermissionDenied(value))
}

/**
 * The query-side counterpart to dropUnavailable: reads err:server-not-loaded as "no data". Every endpoint that can
 * return it is reachable only from the server dashboard, which unmounts itself when the server goes away, so the only
 * way a component sees this is a teardown race it is already on its way out of.
 *
 * A squad-server:view denial reads the same way and for the same reason: watchLoadedServers omits servers the session
 * may not view, so the dashboard for one is never mounted in the first place.
 */
export function selectLoaded<T>(res: T | SM.ServerNotLoaded | RBAC.PermissionDeniedResponse): T | undefined {
	if (SM.isServerNotLoaded(res)) return undefined
	if (RBAC.isPermissionDenied(res)) return undefined
	return res as T
}
