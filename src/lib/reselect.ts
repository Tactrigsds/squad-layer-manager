import { createSelectorCreator, weakMapMemoize } from 'reselect'

import * as Arr from '@/lib/array-utils'
import * as Obj from '@/lib/object-utils'
import * as StateChecks from '@/lib/state-checks'

// Module-level memoized selectors for zustand stores (see "Sel and Actions" in docs/developers/architecture.md).
//
// Selectors built with these helpers return identity-stable results, so components can
// subscribe with a bare `Zus.useStore(store, Sel.foo)` -- no useShallow/useDeep wrapper --
// and only re-render when the selected data actually changes.
//
// Keep them module-level. `Zus.useStore` shares one selection per selector function, so every component naming a
// module-level selector is served by a single run of it per change. An inline selector the React Compiler does not
// hoist is a new function every render, so it shares nothing and runs once per component.
//
// For parameterized selectors, memoize the factory itself so every call site shares one
// selector instance (and one cache, and one subscription) per parameter:
//
//   export const itemState = memoizeFactory((itemId: string) =>
//     createDeepSelector([layerList, mutations], (list, muts) => ...))

// The selector creators below memoize on their inputs alone. reselect's default memoizer holds every primitive input
// it has seen, with its result, for the life of the app, and a plain LRU holds its entries strongly, which keeps a
// closed frame's state reachable. Neither suits store selectors.
//
// Arguments are not memoized: a store's state is a new object on every set, so a cache keyed on it rarely hits again,
// and Zus.useStore already skips a selection whose sources have not changed.
function noArgsMemoize<F extends (...args: any[]) => any>(fn: F): F & { clearCache: () => void } {
	return Object.assign(fn, { clearCache: () => {} })
}

type AnchoredMemoizeOptions = { resultEqualityCheck?: (a: any, b: any) => boolean }

// Keeps one entry per first argument, held weakly when that argument is an object, so an entry lives as long as the
// state it was computed from. Several frames reading the same selector each keep their own entry. A primitive first
// argument keeps one strong entry. resultEqualityCheck compares a recomputed result with the previous one, whatever
// its first argument, and returns the previous one when they match.
export function anchoredMemoize<F extends (...args: any[]) => any>(
	fn: F,
	options: AnchoredMemoizeOptions = {},
): F & { clearCache: () => void } {
	type Entry = { args: unknown[]; result: ReturnType<F> }
	let byAnchor = new WeakMap<object, Entry>()
	let primitiveEntry: Entry | undefined
	let previous: { ref: WeakRef<object> } | { value: unknown } | undefined
	const { resultEqualityCheck } = options

	const memoized = function (this: unknown, ...args: unknown[]): ReturnType<F> {
		const anchor = args[0]
		const anchored = typeof anchor === 'object' ? anchor !== null : typeof anchor === 'function'
		const entry = anchored ? byAnchor.get(anchor as object) : primitiveEntry
		if (entry && entry.args.length === args.length && entry.args.every((arg, i) => Object.is(arg, args[i]))) return entry.result

		let result: ReturnType<F> = fn.apply(this, args)
		if (resultEqualityCheck && previous) {
			const prev = 'ref' in previous ? previous.ref.deref() : previous.value
			if (prev !== undefined && resultEqualityCheck(prev, result)) result = prev as ReturnType<F>
		}
		const next = { args, result }
		if (anchored) byAnchor.set(anchor as object, next)
		else primitiveEntry = next
		if (resultEqualityCheck) {
			previous = typeof result === 'object' && result !== null ? { ref: new WeakRef(result) } : { value: result }
		}
		return result
	}
	return Object.assign(memoized as F, {
		clearCache: () => {
			byAnchor = new WeakMap()
			primitiveEntry = undefined
			previous = undefined
		},
	})
}

export const createSelector = createSelectorCreator({
	memoize: anchoredMemoize,
	argsMemoize: noArgsMemoize,
})

// like createSelector, but when recomputing produces a result deeply equal to the previous
// one, the previous reference is returned. use for selectors that build fresh objects/arrays,
// in place of wrapping every call site in Zus.useDeep
export const createDeepSelector = createSelectorCreator({
	memoize: anchoredMemoize,
	memoizeOptions: { resultEqualityCheck: Obj.deepEqual },
	argsMemoize: noArgsMemoize,
})

// memoizes a selector factory per parameter. note: cache entries for primitive params are
// held strongly for the life of the app -- fine for ids from a small set, don't key on layer ids, queue item ids or
// user input
export const memoizeFactory = weakMapMemoize

// memoizeFactory for a single parameter drawn from an unbounded set, keeping the `maxEntries` most recently used
// selectors. `maxEntries` must sit well above the number of selectors subscribed at once: an evicted selector that is
// still in use is rebuilt on its next call, and its subscriber recomputes from scratch.
export function memoizeFactoryLru<K, S>(factory: (key: K) => S, maxEntries: number): (key: K) => S {
	const cache = new Map<K, S>()
	return (key) => {
		let selector = cache.get(key)
		if (selector !== undefined) {
			cache.delete(key)
		} else {
			selector = factory(key)
			if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!)
		}
		cache.set(key, selector)
		return selector
	}
}

// wraps a selector so a result deeply equal to its previous one comes back as the previous reference. One cache per
// wrapped selector, so give each call site that may see different inputs its own wrapper.
export function deepStable<A extends unknown[], R>(selector: (...args: A) => R): (...args: A) => R {
	let prev: { value: R } | undefined
	return (...args) => {
		const next = selector(...args)
		if (prev && Obj.deepEqual(prev.value, next)) return prev.value
		prev = { value: next }
		return next
	}
}

// like createSelector, for a selector returning an array: a result holding the same elements, compared by reference,
// comes back as the previous array. That costs one comparison per element where createDeepSelector walks every
// element whole. The elements must be stable themselves: values from copy-on-write state, primitives, or results of
// memoizeEach.
export const createListSelector = createSelectorCreator({
	memoize: anchoredMemoize,
	memoizeOptions: { resultEqualityCheck: (a: unknown, b: unknown) => Array.isArray(a) && Array.isArray(b) && Arr.shallowEquals(a, b) },
	argsMemoize: noArgsMemoize,
})

// Memoizes `fn` per key object, for building one element of a list. A call with the same key, and with every other
// argument the same by reference as the last call for that key, returns the last result. `fn` must read nothing but
// its arguments: state checks recompute every reused result and report one that differs.
export function memoizeEach<K extends object, Args extends unknown[], R>(fn: (key: K, ...args: Args) => R): (key: K, ...args: Args) => R {
	const cache = new WeakMap<K, { args: Args; result: R }>()
	return (key, ...args) => {
		const hit = cache.get(key)
		if (hit && hit.args.every((arg, i) => Object.is(arg, args[i]))) {
			if (StateChecks.enabled && !Obj.deepEqual(fn(key, ...args), hit.result)) {
				StateChecks.reportStale(`memoizeEach reused a result that no longer matches its inputs: ${StateChecks.describe(fn)}`)
			}
			return hit.result
		}
		const result = fn(key, ...args)
		cache.set(key, { args, result })
		return result
	}
}
