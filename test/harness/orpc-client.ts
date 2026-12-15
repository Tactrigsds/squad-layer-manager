import { createORPCClient } from '@orpc/client'
import { RPCLink } from '@orpc/client/websocket'
import type { RouterClient } from '@orpc/server'
import { WebSocket } from 'ws'

import * as AR from '@/app-routes'
import type * as PA from '@/models/procedure-access.models'

import { ADMIN_USER, type AppFixture, type TestUser } from './app-fixture'

// An oRPC client speaking the same protocol the browser does, for asserting what a procedure does for a given
// user. The permission checks live inside the handlers, so a UI test can only ever show that the client hid a
// button -- this is how a test says the server itself refuses.

export type TestOrpcClient = RouterClient<PA.ClientRouter> & { close: () => void }

// Note on teardown: do NOT close a client while the app is still up. oRPC rejects whatever subscription the
// socket was carrying, nothing is awaiting that promise by then, and vitest reports the unhandled rejection as a
// run-level error even though every test passed. Let the client live for the fixture's lifetime -- disposing the
// app takes the connection down with the process it belonged to. `close` exists for tests that outlive their app.

export async function sessionCookie(app: AppFixture, user: TestUser = ADMIN_USER): Promise<string> {
	const res = await fetch(`${app.appUrl}${AR.route('/check-auth')}?login=${encodeURIComponent(user.username)}`, {
		redirect: 'manual',
	})
	if (!res.ok) throw new Error(`login for ${user.username} failed: ${res.status} ${await res.text()}`)
	const cookie = res.headers
		.getSetCookie()
		.map((c) => c.split(';')[0])
		.find((c) => c.startsWith('session-id=') && c.length > 'session-id='.length)
	if (!cookie) throw new Error(`login for ${user.username} returned no session cookie`)
	return cookie
}

// The hash of the layer data the app serves, which a socket has to name to be served (see C.LayerDataSession). A
// browser page sends the hash of the layer-data.json it loaded; a test client has no layer data of its own to load.
const layerDataHashes = new WeakMap<AppFixture, Promise<string>>()
export function layerDataHash(app: AppFixture): Promise<string> {
	let hash = layerDataHashes.get(app)
	if (!hash) {
		hash = (async () => {
			// served to signed-in users only
			const res = await fetch(`${app.appUrl}${AR.route('/layer-data.json')}`, { headers: { cookie: await sessionCookie(app) } })
			await res.arrayBuffer()
			const etag = AR.parseContentHashEtag(res.headers.get('ETag'))
			if (!etag) throw new Error(`the app served layer-data.json (${res.status}) without its content hash`)
			return etag
		})()
		layerDataHashes.set(app, hash)
	}
	return hash
}

// `layerDataHash` names other layer data than the app's, or AR.NO_LAYER_DATA, for a test of how the server limits a
// stale page or one without layer data
export async function createOrpcClient(
	app: AppFixture,
	user: TestUser = ADMIN_USER,
	opts?: { layerDataHash?: string },
): Promise<TestOrpcClient> {
	const cookie = await sessionCookie(app, user)
	const hash = opts?.layerDataHash ?? (await layerDataHash(app))
	const wsUrl = `${app.appUrl.replace(/^http/, 'ws')}${AR.route('/orpc')}?layerData=${encodeURIComponent(hash)}`
	// the browser sends the session cookie automatically; here it has to be set on the upgrade request
	const websocket = new WebSocket(wsUrl, { headers: { cookie } })

	await new Promise<void>((resolve, reject) => {
		websocket.once('open', () => resolve())
		websocket.once('error', reject)
	})

	const link = new RPCLink({ websocket: websocket as unknown as globalThis.WebSocket })
	const client = createORPCClient<RouterClient<PA.ClientRouter>>(link)
	return Object.assign(client, { close: () => websocket.close() })
}

// The first message an event-stream procedure yields, which for the permission-checked ones is the allow/deny
// verdict. Times out rather than hanging: a handler that yields nothing is a failure worth reading as one.
//
// Takes the call rather than the stream so it can hand it a signal and abort it afterwards. A subscription left
// live is torn down by the socket closing instead, and oRPC surfaces that as a rejection nothing is awaiting --
// an unhandled rejection that fails the run from outside any test.
export async function firstYield<T>(
	call: (signal: AbortSignal) => Promise<AsyncIterable<T>>,
	opts?: { timeoutMs?: number; label?: string },
): Promise<T> {
	const timeoutMs = opts?.timeoutMs ?? 15_000
	const ac = new AbortController()
	let timer: NodeJS.Timeout | undefined
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`timed out waiting for ${opts?.label ?? 'the first yield'}`)), timeoutMs)
	})
	try {
		const stream = await Promise.race([call(ac.signal), timeout])
		const result = await Promise.race([stream[Symbol.asyncIterator]().next(), timeout])
		if (result.done) throw new Error(`${opts?.label ?? 'the stream'} ended without yielding`)
		return result.value
	} finally {
		clearTimeout(timer)
		ac.abort()
	}
}

// saves whole top-level keys of the global settings, edited from the settings this client's watch streams now, the way
// the settings page saves
export async function saveGlobalSettings(client: TestOrpcClient, patch: Record<string, unknown>) {
	const current = await firstYield((signal) => client.settings.global.watchSettings(undefined, { signal }), {
		label: 'the global settings',
	})
	if ('code' in current) throw new Error(`could not read the global settings: ${current.code}`)
	const shown = current as Record<string, unknown>
	return client.settings.global.updateSettings({
		changes: Object.entries(patch).map(([key, to]) => ({ path: [key], from: shown[key], to })),
	})
}
