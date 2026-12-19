// Checks on client state that cost too much to run in production: slice selectors reading outside their slice,
// memoized results that went stale, and selectors that rebuild an equal value as a new reference. They run in
// development, and in e2e runs, which set STATE_CHECKS_GLOBAL from an init script before the app loads.

export const STATE_CHECKS_GLOBAL = '__SLM_STATE_CHECKS__'

// what an e2e run fails on: a check that found a wrong value, as opposed to wasted work
export const STALE_PREFIX = '[state-check]'
export const UNSTABLE_PREFIX = '[state-stability]'

// import.meta.env is absent when the e2e harness imports the constants above under node
export const enabled: boolean = import.meta.env?.DEV || (globalThis as unknown as Record<string, unknown>)[STATE_CHECKS_GLOBAL] === true

export function reportStale(message: string) {
	console.error(`${STALE_PREFIX} ${message}`)
}

const reportedUnstable = new WeakSet<object>()

// once per selector
export function reportUnstable(selector: (...args: any[]) => unknown) {
	if (reportedUnstable.has(selector)) return
	reportedUnstable.add(selector)
	console.warn(`${UNSTABLE_PREFIX} a selector returned a new value equal to its last one: ${describe(selector)}`)
}

export function describe(fn: (...args: any[]) => unknown): string {
	// reselect's selectors are anonymous wrappers, so the result function is the recognizable part
	const body = ((fn as { resultFunc?: (...args: any[]) => unknown }).resultFunc ?? fn).toString().replace(/\s+/g, ' ')
	return body.length > 160 ? body.slice(0, 160) + '…' : body
}
