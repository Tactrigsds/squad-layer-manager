import { useQueries, useSuspenseQueries } from '@tanstack/react-query'
import type { QueryClient, UseQueryOptions } from '@tanstack/react-query'
import * as React from 'react'
import type { StoreApi, StoreMutatorIdentifier, StoreMutators } from 'zustand'
import { useShallow as useShallowImported } from 'zustand/react/shallow'

import type * as FRM from '@/lib/frame'
import * as Obj from '@/lib/object-utils'
import type { StateObservable } from '@/lib/react-rxjs'
import * as RSel from '@/lib/reselect'
import * as StateChecks from '@/lib/state-checks'

import * as Rx from './rxjs'

// The only module that may import zustand directly. Everything else reaches it through here, so
// that our additions and zustand's own API are one namespace at the call site. Enumerated rather
// than `export *` because `useStore` and `Mutate` below deliberately shadow zustand's, and a star
// re-export would let ours win silently.
export { create, createStore } from 'zustand'
export type { StoreApi } from 'zustand'
export { createJSONStorage, persist } from 'zustand/middleware'
export { immer } from 'zustand/middleware/immer'
export { toStream } from 'zustand-rx'

// ripped from zustand types
type Get<T, K, F> = K extends keyof T ? T[K] : F
export type Mutate<S, Ms> = number extends Ms['length' & keyof Ms]
	? S
	: Ms extends []
		? S
		: Ms extends [[infer Mi, infer Ma], ...infer Mrs]
			? Mutate<StoreMutators<S, Ma>[Mi & StoreMutatorIdentifier], Mrs>
			: never

export type Setter<T, Mis extends [StoreMutatorIdentifier, unknown][] = []> = Get<Mutate<StoreApi<T>, Mis>, 'setState', never>
export type Getter<T, Mis extends [StoreMutatorIdentifier, unknown][] = []> = Get<Mutate<StoreApi<T>, Mis>, 'getState', never>

// returns a full setState-style setter scoped to property K of T -- supports value, partial-merge, updater fn, and the replace flag
export function toPartialSetter<T, K extends keyof T>(store: StoreApi<T>, key: K): Setter<T[K]>
export function toPartialSetter<T, K extends keyof T>(set: Setter<T>, key: K): Setter<T[K]>
export function toPartialSetter(a: StoreApi<any> | Setter<any>, key: any): any {
	const set: Setter<any> = typeof a === 'function' ? a : a.setState
	return (partial: any, replace?: boolean) => {
		set((state: any) => {
			const prev = state[key]
			const resolved = typeof partial === 'function' ? partial(prev) : partial
			// merging only makes sense for plain objects -- spreading arrays/Maps/class instances would mangle them
			const next = !replace && Obj.isPlainObject(prev) && Obj.isPlainObject(resolved) ? { ...prev, ...resolved } : resolved
			return { [key]: next }
		})
	}
}

// returns a getter scoped to property K of T
export function toPartialGetter<T extends NonNullable<object>, K extends keyof T>(store: AnyStore<T>, key: K): Getter<T[K]>
export function toPartialGetter<T, K extends keyof T>(get: Getter<T>, key: K): Getter<T[K]>
export function toPartialGetter(source: AnyStore<any> | Getter<any>, key: any): any {
	if (typeof source === 'function') return () => source()[key]
	return () => resolveReadStore(source).getState()[key]
}

export type AnyStore<T extends NonNullable<object>> = StoreApi<T> | FRM.InstanceKeyOfState<T>
export type QuerySource<T> = UseQueryOptions<T, any, T, any>
// An observable carrying a current value readable without subscribing, for sources built by hand rather than by
// react-rxjs. It is not a widening of StateObservable: that one's getValue may hand back a StatePromise, so neither
// type contains the other and both are listed wherever a source is accepted. The one obligation is that `getValue()`
// agrees with what the observable last emitted; emitting the current value on subscribe is optional, since
// `subscribe` below drops only a synchronous first emission.
export type ValueObservable<T> = Rx.Observable<T> & { getValue: () => T }
export type AnyInput<T extends NonNullable<object>> = AnyStore<T> | QuerySource<T> | StateObservable<T> | ValueObservable<T>
// nullish inputs are tolerated and read as `undefined` -- lets callers pass conditionally-available keys
type MaybeInput = AnyInput<any> | null | undefined
// synchronously readable + subscribable sources, i.e. what frame keys resolve to
type SyncSource<T> = StoreApi<T> | StateObservable<T> | ValueObservable<T>
type ResolvedInput<T> = SyncSource<T> | QuerySource<T>
type InputState<S> = S extends null | undefined
	? undefined
	: S extends Readonly<{ _: infer FT extends FRM.FrameTypes }>
		? FT['state']
		: S extends StateObservable<infer T>
			? T
			: S extends ValueObservable<infer T>
				? T
				: S extends StoreApi<infer T>
					? T
					: S extends QuerySource<infer T>
						? T | undefined
						: never
type InputStates<Inputs extends MaybeInput[]> = { [K in keyof Inputs]: InputState<Inputs[K]> }
// query sources are awaited rather than sampled, so they are never pending-undefined here
type ResolvedState<S> = S extends QuerySource<infer T> ? T : InputState<S>
type ResolvedStates<Inputs extends MaybeInput[]> = { [K in keyof Inputs]: ResolvedState<Inputs[K]> }
type IsQuery<T> = T extends { queryKey: unknown } ? true : false
type HasQuery<Inputs extends readonly unknown[]> = Inputs extends readonly [infer H, ...infer R]
	? IsQuery<H> extends true
		? true
		: HasQuery<R>
	: false
type Returns<Inputs extends MaybeInput[], R> = HasQuery<Inputs> extends true ? Promise<R> : R

const NO_QUERIES: { data?: unknown }[] = []

// a StateObservable with no value yet returns a promise for its first one from getValue(). This marks that snapshot
// so useStore_Susp can suspend on it, rather than the selector receiving a promise where a value belongs.
class Pending {
	constructor(readonly promise: PromiseLike<unknown>) {}
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
	return typeof (v as { then?: unknown } | null | undefined)?.then === 'function'
}

function isQuerySource(s: unknown): s is QuerySource<any> {
	return typeof s === 'object' && s !== null && 'queryKey' in s && !('getState' in s) && !('getValue' in s)
}

function isFrameKey(s: unknown): s is FRM.InstanceKeyOfState<any> {
	return typeof s === 'object' && s !== null && 'frameId' in s && typeof (s as { frameId: unknown }).frameId === 'symbol'
}

// injected by FRM.createFrameHelpers -- frame.ts imports this module at runtime, so we can't import the frame manager here
type FrameStores = { store: StoreApi<any>; update$: Rx.Observable<any> }
let resolveFrameKeyStores: ((key: FRM.InstanceKeyOfState<any>) => FrameStores | undefined) | undefined
export function registerFrameKeyResolver(resolve: (key: FRM.InstanceKeyOfState<any>) => FrameStores | undefined) {
	resolveFrameKeyStores = resolve
}

// injected by orpc.client.ts: importing the query client here would be an upward lib -> src import
let queryClient: QueryClient | undefined
export function registerQueryClient(client: QueryClient) {
	queryClient = client
}

function requireQueryClient(): QueryClient {
	if (!queryClient) throw new Error('No QueryClient registered -- Zus.registerQueryClient must run before a query source is read')
	return queryClient
}

function resolveFrameStores(key: FRM.InstanceKeyOfState<any>): FrameStores {
	const stores = resolveFrameKeyStores?.(key)
	if (!stores) throw new Error(`Frame instance not found for key ${String(key.frameId)}`)
	return stores
}

export function resolveReadStore<T extends NonNullable<object>>(store: AnyStore<T>): StoreApi<T> {
	return isFrameKey(store) ? resolveFrameStores(store).store : store
}

function resolveInput(input: MaybeInput): ResolvedInput<any> | null {
	if (input == null) return null
	if (isFrameKey(input)) return resolveFrameStores(input).store
	return input
}

function isObservable(s: SyncSource<any>): s is ValueObservable<any> {
	return 'getValue' in s
}

function getSourceState(s: SyncSource<any> | null): any {
	if (s == null) return undefined
	return isObservable(s) ? s.getValue() : s.getState()
}

function subscribe(s: AnyStore<any> | null, update: () => void): () => void {
	if (s == null) return () => {}
	if (isFrameKey(s)) {
		const store = resolveFrameStores(s)
		const sub = store.update$.subscribe(update)
		return () => sub.unsubscribe()
	}
	if (isObservable(s)) {
		// a source holding a current value replays it on subscribe, and getSnapshot has already read that, so the
		// synchronous emission is dropped as redundant. A blanket skip(1) would instead drop the first *asynchronous*
		// emission of a source that has no value yet -- which is the one that matters, and the only one a suspended
		// consumer is waiting for.
		let replaying = true
		const sub = s.subscribe({
			next: () => {
				if (!replaying) update()
			},
		})
		replaying = false
		return () => sub.unsubscribe()
	}
	return s.subscribe(update)
}

// ---------------------------- slices ----------------------------
//
// A slice names the top-level keys of a store that a group of selectors reads. A selector built from a slice is typed
// against just those keys, and carries them, so a useStore selection running it is notified only when one of those
// keys changes rather than on every set to the store. The keys describe the selector's first argument; any further
// sources it takes are watched whole.

const READS = Symbol('reads')

type Reads = readonly PropertyKey[]

function readsOf(selector: unknown): Reads | undefined {
	return (selector as { [READS]?: Reads } | undefined)?.[READS]
}

function withReads<F extends (...args: any[]) => any>(fn: F, reads: Reads): F {
	;(fn as unknown as { [READS]: Reads })[READS] = reads
	return fn
}

export type Slice<S extends object> = {
	readonly keys: readonly (keyof S)[]
	// a selector reading only this slice's keys
	select<Args extends unknown[], R>(selector: (state: S, ...args: Args) => R): (state: S, ...args: Args) => R
	// for a source that may be absent, such as an optional frame key
	selectOptional<Args extends unknown[], R>(
		selector: (state: S | undefined, ...args: Args) => R,
	): (state: S | undefined, ...args: Args) => R
	// RSel's selector creators, with their input selectors typed against this slice
	createSelector: ReturnType<typeof RSel.createSelector.withTypes<S>>
	createDeepSelector: ReturnType<typeof RSel.createDeepSelector.withTypes<S>>
	createListSelector: ReturnType<typeof RSel.createListSelector.withTypes<S>>
}

// `slice<Store>()('chat', 'playerSelection')`. Curried so that the keys are inferred once the store type is given.
//
// A module builds its selectors from slices it declares itself, naming the keys of other partials it reads, against
// their store types. Frames and partials import each other in cycles, so another module's exports can still be
// undefined while this one loads, and a slice built from them would break the bundle at startup.
export function slice<Store extends object>() {
	return <K extends keyof Store>(...keys: K[]): Slice<Pick<Store, K>> => sliceOf(keys)
}

function sliceOf<S extends object>(keys: readonly (keyof S)[]): Slice<S> {
	const typedCreateSelector = RSel.createSelector.withTypes<S>()
	const typedCreateDeepSelector = RSel.createDeepSelector.withTypes<S>()
	const typedCreateListSelector = RSel.createListSelector.withTypes<S>()
	return {
		keys,
		select: (selector) => withReads(selector, keys),
		selectOptional: (selector) => withReads(selector, keys),
		createSelector: ((...args: any[]) => withReads((typedCreateSelector as any)(...args), keys)) as any,
		createDeepSelector: ((...args: any[]) => withReads((typedCreateDeepSelector as any)(...args), keys)) as any,
		createListSelector: ((...args: any[]) => withReads((typedCreateListSelector as any)(...args), keys)) as any,
	}
}

function isObjectState(v: unknown): v is Record<PropertyKey, unknown> {
	return typeof v === 'object' && v !== null
}

// Under state checks a slice selector sees its state through a proxy that rejects keys outside the slice, which a cast
// can otherwise read unnoticed. Such a read would go stale, because nothing re-runs the selector when that key changes.
const sliceGuards = new WeakMap<object, Map<Reads, object>>()
function guardSlice(state: Record<PropertyKey, unknown>, reads: Reads): object {
	let byReads = sliceGuards.get(state)
	if (!byReads) {
		byReads = new Map()
		sliceGuards.set(state, byReads)
	}
	let guarded = byReads.get(reads)
	if (!guarded) {
		guarded = new Proxy(state, {
			get(target, key, receiver) {
				if (typeof key === 'string' && Object.hasOwn(target, key) && !reads.includes(key)) {
					const message = `slice selector read "${key}", which is not one of its keys (${reads.map(String).join(', ')})`
					StateChecks.reportStale(message)
					throw new Error(message)
				}
				return Reflect.get(target, key, receiver)
			},
		})
		byReads.set(reads, guarded)
	}
	return guarded
}

// any query source among the inputs makes the return a promise. see docs/developers/architecture.md
export function getState<I extends MaybeInput>(source: I): Returns<[I], ResolvedState<I>>
export function getState<Inputs extends MaybeInput[], R>(...args: [...Inputs, (...states: ResolvedStates<Inputs>) => R]): Returns<Inputs, R>
export function getState<Inputs extends MaybeInput[]>(...inputs: Inputs): Returns<Inputs, ResolvedStates<Inputs>>
export function getState(...args: (MaybeInput | ((...states: any[]) => any))[]): any {
	// relies on sources being createStore StoreApis rather than callable create() hooks, which would also be functions
	const hasSelector = typeof args[args.length - 1] === 'function'
	const inputs = (hasSelector ? args.slice(0, -1) : args) as MaybeInput[]
	const selector = hasSelector ? (args[args.length - 1] as (...states: any[]) => any) : undefined

	const sample = (input: MaybeInput) => getSourceState(resolveInput(input) as SyncSource<any> | null)
	const finish = (states: any[]) => (selector ? selector(...states) : states.length === 1 ? states[0] : states)

	if (!inputs.some(isQuerySource)) return finish(inputs.map(sample))

	const client = requireQueryClient()
	// ensureQueryData serves cached data and fetches only when absent, matching what useQueries does on mount;
	// fetchQuery would refetch every time
	return (
		Promise.all(inputs.filter(isQuerySource).map((query) => client.ensureQueryData(query as any)))
			// sync sources are sampled after the await, so the selector sees the most coherent snapshot available at
			// the moment it computes. a frame key torn down mid-flight rejects here rather than reading a stale instance
			.then((resolved) => {
				let qIdx = 0
				return finish(inputs.map((input) => (isQuerySource(input) ? resolved[qIdx++] : sample(input))))
			})
	)
}

export function useStore<I extends MaybeInput>(store: I): InputState<I>
export function useStore<Inputs extends MaybeInput[], R>(...args: [...Inputs, (...states: InputStates<Inputs>) => R]): R
export function useStore<Inputs extends MaybeInput[]>(...inputs: Inputs): InputStates<Inputs>
export function useStore(...args: (MaybeInput | ((...states: any[]) => any))[]): any {
	return useStoreImpl(args, false)
}

// useStore, but suspends until every source is ready, so the selector never sees a pending value: query sources
// resolved, and observable sources holding a first value. The latter is what a react-rxjs bind needs -- plain
// useStore would hand the selector the StatePromise that getValue() returns before the first emission.
export function useStore_Susp<I extends MaybeInput>(store: I): ResolvedState<I>
export function useStore_Susp<Inputs extends MaybeInput[], R>(...args: [...Inputs, (...states: ResolvedStates<Inputs>) => R]): R
export function useStore_Susp<Inputs extends MaybeInput[]>(...inputs: Inputs): ResolvedStates<Inputs>
export function useStore_Susp(...args: (MaybeInput | ((...states: any[]) => any))[]): any {
	return useStoreImpl(args, true)
}

type Selector = (...states: any[]) => any

const THREW = Symbol('threw')

// The shared path of useStore keeps its state outside React, in two layers:
//
// - SourceSub: one subscription per source, fanned out to every selection reading it.
// - Selection: one selector over one tuple of sources, shared by every useStore call that names the same ones. It runs
//   the selector once per change, and its components hear about a change only when the result differs, so N
//   components sharing a selector cost one run per change rather than N trips through React.
//
// A component reads the selection for its current selector, so a new selector identity moves it to another selection.
// Components naming the same selector and sources stay on one selection. A selection with no components left is
// released a microtask later, unless a component joins it in between. React unsubscribes a component from its old
// selection before subscribing it to the new one, so the delay keeps the source subscribed across the switch. That
// matters for a source that forgets its value once nothing subscribes, such as a react-rxjs StateObservable: without
// it, a selector that is new on every render resubscribes, loses the value and renders again, forever.

class SourceSub {
	// listeners for any change to the source
	private readonly listeners = new Set<() => void>()
	// listeners for a change to one top-level key, from selections running a slice selector
	private readonly keyListeners = new Map<PropertyKey, Set<() => void>>()
	private keyListenerCount = 0
	// the state as of the last notification, to find the keys that changed since
	private last: unknown
	private readonly unsubscribe: () => void

	constructor(readonly source: SyncSource<any>) {
		this.last = getSourceState(source)
		this.unsubscribe = subscribe(source as AnyStore<any>, this.notify)
	}

	private notify = () => {
		const prev = this.last
		const next = getSourceState(this.source)
		this.last = next
		for (const listener of this.listeners) listener()
		if (this.keyListenerCount === 0) return
		if (!isObjectState(prev) || !isObjectState(next)) {
			for (const listeners of this.keyListeners.values()) for (const listener of listeners) listener()
			return
		}
		// a selection listening on several keys that changed together is notified once
		let notified: Set<() => void> | undefined
		for (const [key, listeners] of this.keyListeners) {
			if (Object.is(prev[key], next[key])) continue
			for (const listener of listeners) {
				notified ??= new Set()
				if (notified.has(listener)) continue
				notified.add(listener)
				listener()
			}
		}
	}

	add(listener: () => void, reads: Reads | undefined) {
		if (!reads) {
			this.listeners.add(listener)
			return
		}
		for (const key of reads) {
			let listeners = this.keyListeners.get(key)
			if (!listeners) {
				listeners = new Set()
				this.keyListeners.set(key, listeners)
			}
			listeners.add(listener)
		}
		this.keyListenerCount++
	}

	// immediate, because only a selection's delayed release calls it: by then a component that switched selection has
	// already added the new selection's listener here
	remove(listener: () => void, reads: Reads | undefined) {
		if (!reads) {
			this.listeners.delete(listener)
		} else {
			for (const key of reads) {
				const listeners = this.keyListeners.get(key)
				listeners?.delete(listener)
				if (listeners?.size === 0) this.keyListeners.delete(key)
			}
			this.keyListenerCount--
		}
		if (this.listeners.size > 0 || this.keyListenerCount > 0) return
		this.unsubscribe()
		if (sourceSubs.get(this.source) === this) sourceSubs.delete(this.source)
	}
}

const sourceSubs = new Map<SyncSource<any>, SourceSub>()

function sourceSubFor(source: SyncSource<any>): SourceSub {
	let sub = sourceSubs.get(source)
	if (!sub) {
		sub = new SourceSub(source)
		sourceSubs.set(source, sub)
	}
	return sub
}

class Selection {
	private states: any[] | null = null
	// with a slice selector, the first source's values at the slice's keys as of `states`
	private sliceValues: unknown[] | null = null
	private readonly reads: Reads | undefined
	private value: any
	// the value the listeners last heard about. A render can read() a change before onSourceChange runs, so comparing
	// against `value` alone would let that change go unannounced.
	private announced: any
	private readonly listeners = new Set<() => void>()
	private subs: { sub: SourceSub; reads: Reads | undefined }[] = []

	constructor(
		private readonly sources: (SyncSource<any> | null)[],
		private readonly selector: Selector | undefined,
		private readonly node: SelectionNode,
	) {
		this.reads = readsOf(selector)
	}

	private sliceValuesOf(state: unknown): unknown[] | null {
		if (!this.reads || !isObjectState(state)) return null
		return this.reads.map((key) => state[key])
	}

	// whether the first source still holds what the selector last read from it
	private firstSourceUnchanged(prevState: unknown, state: unknown): boolean {
		if (Object.is(prevState, state)) return true
		const prevValues = this.sliceValues
		if (!prevValues || !isObjectState(state)) return false
		return this.reads!.every((key, i) => Object.is(prevValues[i], state[key]))
	}

	read = () => {
		const prev = this.states
		if (prev) {
			let same = true
			for (let i = 0; i < this.sources.length; i++) {
				const state = getSourceState(this.sources[i])
				if (i === 0 ? !this.firstSourceUnchanged(prev[0], state) : !Object.is(prev[i], state)) {
					same = false
					break
				}
			}
			if (same) return this.value
		}
		const states = this.sources.map(getSourceState)
		let args = states
		if (StateChecks.enabled && this.reads && isObjectState(states[0])) {
			args = [guardSlice(states[0], this.reads), ...states.slice(1)]
		}
		this.value = this.selector ? this.selector(...args) : states.length === 1 ? states[0] : states
		this.states = states
		this.sliceValues = this.sliceValuesOf(states[0])
		return this.value
	}

	subscribe = (listener: () => void) => {
		// a render can take a selection that is released before it commits; the commit revives it
		this.node.selection ??= this
		if (this.listeners.size === 0) {
			// still subscribed when a component rejoins before the delayed release ran
			if (this.subs.length === 0) {
				for (let i = 0; i < this.sources.length; i++) {
					const source = this.sources[i]
					if (source === null) continue
					const sub = sourceSubFor(source)
					const reads = i === 0 ? this.reads : undefined
					sub.add(this.onSourceChange, reads)
					this.subs.push({ sub, reads })
				}
			}
			// read after subscribing, so a source that only holds a value while subscribed has one to read
			try {
				this.announced = this.read()
			} catch {
				this.announced = THREW
			}
		}
		this.listeners.add(listener)
		return () => {
			this.listeners.delete(listener)
			if (this.listeners.size === 0) queueMicrotask(this.releaseIfIdle)
		}
	}

	private releaseIfIdle = () => {
		if (this.listeners.size > 0) return
		for (const { sub, reads } of this.subs) sub.remove(this.onSourceChange, reads)
		this.subs = []
		if (this.node.selection === this) this.node.selection = undefined
	}

	// A selector that throws here, such as a per-item selector for an item just deleted, is treated as a change, as
	// useSyncExternalStore treats a throwing getSnapshot: the components re-render, and the one whose parent has dropped
	// it never reads again. Throwing here instead would abort the source's setState and every listener after this one.
	private onSourceChange = () => {
		let value: any
		try {
			value = this.read()
		} catch {
			this.announced = THREW
			for (const listener of this.listeners) listener()
			return
		}
		if (Object.is(value, this.announced)) return
		if (StateChecks.enabled && this.selector && this.announced !== THREW && Obj.deepEqual(value, this.announced)) {
			StateChecks.reportUnstable(this.selector)
		}
		this.announced = value
		for (const listener of this.listeners) listener()
	}
}

// Keyed on the selector, then on each source in turn. Every level is weak, so a selection created by a render that never
// committed is collected along with its selector, and a torn-down frame's along with its store. A released selection
// is also dropped from its node, so a component that names the selector again starts a fresh one.
type SelectionNode = { selection?: Selection; next?: WeakMap<object, SelectionNode> }
const NO_SELECTOR = {}
const NO_SOURCE = {}
const selections = new WeakMap<object, SelectionNode>()

function selectionFor(sources: (SyncSource<any> | null)[], selector: Selector | undefined): Selection {
	const selectorKey = selector ?? NO_SELECTOR
	let node = selections.get(selectorKey)
	if (!node) {
		node = {}
		selections.set(selectorKey, node)
	}
	for (const source of sources) {
		node.next ??= new WeakMap()
		const sourceKey = source ?? NO_SOURCE
		let next = node.next.get(sourceKey)
		if (!next) {
			next = {}
			node.next.set(sourceKey, next)
		}
		node = next
	}
	node.selection ??= new Selection(sources, selector, node)
	return node.selection
}

function useStoreImpl(args: (MaybeInput | ((...states: any[]) => any))[], suspend: boolean): any {
	const hasSelector = typeof args[args.length - 1] === 'function'
	// nullish inputs stay in the array as placeholders so hook/effect-dep counts are stable across renders
	const allInputs = ((hasSelector ? args.slice(0, -1) : args) as MaybeInput[]).map(resolveInput)
	const selector = hasSelector ? (args[args.length - 1] as (...states: any[]) => any) : undefined

	const regularSources = allInputs.filter((s): s is SyncSource<any> | null => !isQuerySource(s))
	const querySources = allInputs.filter(isQuerySource)

	// Query sources and suspension need a subscription per call; everything else shares a Selection. Suspension is
	// fixed per call site and the query count per component instance (usePerCallStore guards it), so a given call
	// always takes the same branch and calls the same hooks.
	/* oxlint-disable react-hooks/rules-of-hooks */
	if (!suspend && querySources.length === 0) return useSharedSelection(regularSources, selector)
	return usePerCallStore(allInputs, regularSources, querySources, selector, suspend)
	/* oxlint-enable react-hooks/rules-of-hooks */
}

// A selector's value over its sources, read and watched outside React. It is the selection useStore shares, so a
// component and a watcher naming the same selector and sources run it once per change between them.
export type Watched<T> = { read: () => T; subscribe: (listener: () => void) => () => void }

// Like useStore, but returns the selection itself rather than subscribing a component to it. The selection is shared,
// so this returns the same object across renders while anything is subscribed to it. Query sources are not supported.
export function selection<Inputs extends MaybeInput[], R>(...args: [...Inputs, (...states: InputStates<Inputs>) => R]): Watched<R> {
	const selector = args[args.length - 1] as Selector
	const sources = (args.slice(0, -1) as MaybeInput[]).map(resolveInput)
	if (sources.some(isQuerySource)) throw new Error('Zus.selection does not take query sources')
	return selectionFor(sources as (SyncSource<any> | null)[], selector)
}

// Calls onValue with the watched value now and on every change, without rendering. Subscribed in a layout effect, so
// the first call lands before paint.
export function useWatch<T>(watched: Watched<T> | null, onValue: (value: T) => void) {
	const onValueRef = React.useRef(onValue)
	React.useLayoutEffect(() => {
		onValueRef.current = onValue
	})
	React.useLayoutEffect(() => {
		if (!watched) return
		const unsubscribe = watched.subscribe(() => onValueRef.current(watched.read()))
		onValueRef.current(watched.read())
		return unsubscribe
	}, [watched])
}

// renders with the watched value, as useStore would
export function useWatched<T>(watched: Watched<T>): T {
	return React.useSyncExternalStore(watched.subscribe, watched.read)
}

function useSharedSelection(sources: (SyncSource<any> | null)[], selector: Selector | undefined): any {
	const selection = selectionFor(sources, selector)
	return React.useSyncExternalStore(selection.subscribe, selection.read)
}

function usePerCallStore(
	allInputs: (ResolvedInput<any> | null)[],
	regularSources: (SyncSource<any> | null)[],
	querySources: QuerySource<any>[],
	selector: Selector | undefined,
	suspend: boolean,
): any {
	// an empty useQueries still allocates an observer and re-runs its setQueries effect every render, so it is
	// skipped outright. legal only because the query count is fixed per component instance, which this guards.
	// Only the query count is pinned: the number of sync sources may vary freely between renders.
	const queryCount = React.useRef(querySources.length)
	if (queryCount.current !== querySources.length) {
		throw new Error(
			`useStore was called with ${querySources.length} query sources after ${queryCount.current} on a previous render. ` +
				'The number of query sources passed to a given useStore call must not change across renders; ' +
				"pass a stable set and use the query's own `enabled` option to make one inert.",
		)
	}
	// suspend is fixed per call site (useStore vs useStore_Susp), so the branch taken here is stable per component
	/* eslint-disable react-hooks/rules-of-hooks */
	const queryResults =
		querySources.length === 0
			? NO_QUERIES
			: suspend
				? useSuspenseQueries({ queries: querySources as any[] })
				: useQueries({ queries: querySources })
	/* eslint-enable react-hooks/rules-of-hooks */

	const cache = React.useRef<{ selector: unknown; states: any[]; value: any } | null>(null)
	// the Pending wrapper is cached on the promise's identity so getSnapshot stays stable while suspended, and so a
	// selector that legitimately returns a promise is never mistaken for one
	const pending = React.useRef<{ promise: PromiseLike<unknown>; wrapper: Pending } | null>(null)
	// useSyncExternalStore spins if this returns a fresh value while nothing changed, hence the cache. it is keyed
	// on the selector as well as the states, since an inline selector closing over props must recompute on a
	// prop change that no source emitted for
	const getSnapshot = () => {
		let qIdx = 0
		let unresolved: PromiseLike<unknown> | undefined
		const states = allInputs.map((input) => {
			if (isQuerySource(input)) return queryResults[qIdx++]?.data
			const source = input as SyncSource<any> | null
			const state = getSourceState(source)
			// only observables can be pending: a store always has a state, and a query source's data came from
			// useSuspenseQueries above
			if (suspend && source !== null && isObservable(source) && isThenable(state)) unresolved ??= state
			return state
		})
		if (unresolved) {
			if (pending.current?.promise !== unresolved) pending.current = { promise: unresolved, wrapper: new Pending(unresolved) }
			return pending.current.wrapper
		}
		const prev = cache.current
		if (
			prev &&
			prev.selector === selector &&
			prev.states.length === states.length &&
			prev.states.every((v, i) => Object.is(v, states[i]))
		) {
			return prev.value
		}
		const value = selector ? selector(...states) : states.length === 1 ? states[0] : states
		cache.current = { selector, states, value }
		return value
	}

	// useCallback with the sources as its dep array is the obvious spelling, and it is silently wrong for a caller
	// spreading a dynamic list of stores: React compares only the shorter array's prefix, so appending a source counts
	// as no change and the new source is never subscribed. Comparing by hand covers the length too. Query data flows
	// in through getSnapshot, so only the sync sources force a resubscribe.
	const subCache = React.useRef<{ sources: (SyncSource<any> | null)[]; fn: (onChange: () => void) => () => void } | null>(null)
	if (
		!subCache.current ||
		subCache.current.sources.length !== regularSources.length ||
		subCache.current.sources.some((s, i) => s !== regularSources[i])
	) {
		subCache.current = {
			sources: regularSources,
			fn: (onChange: () => void) => {
				const unsubs = regularSources.map((s) => subscribe(s as any, onChange))
				return () => unsubs.forEach((unsub) => unsub())
			},
		}
	}
	const subscribeAll = subCache.current.fn

	const snapshot = React.useSyncExternalStore(subscribeAll, getSnapshot)
	// thrown after every hook has run, so the hook order is the same on the render that suspends and the one that
	// doesn't. React retries when the promise settles, by which point getValue() returns the value itself.
	if (snapshot instanceof Pending) throw snapshot.promise
	return snapshot
}

// a live StoreApi view over the whole source store -- like toPartialStore but unscoped
export function resolveStore<T extends NonNullable<object>>(store: AnyStore<T>): StoreApi<T> {
	if (!isFrameKey(store)) return store
	return {
		getState: () => resolveReadStore(store).getState(),
		getInitialState: () => {
			const source = resolveReadStore(store)
			// derived stores may not implement getInitialState
			return (source.getInitialState ?? source.getState)()
		},
		setState: (partial: any, replace?: any) => resolveReadStore(store).setState(partial, replace),
		subscribe: (listener) => resolveReadStore(store).subscribe(listener),
	}
}

// a live StoreApi view over property K of the source store. frame keys are resolved lazily on each
// access so the view stays valid if the frame instance is recreated. only notifies subscribers when the
// slice itself changes (Object.is)
export function toPartialStore<T extends NonNullable<object>, K extends keyof T>(store: AnyStore<T>, key: K): StoreApi<T[K]> {
	const set: Setter<T> = (partial: any, replace?: any) => resolveReadStore(store).setState(partial, replace)
	const setState = toPartialSetter(set, key)

	return {
		getState: () => resolveReadStore(store).getState()[key],
		getInitialState: () => {
			const source = resolveReadStore(store)
			// derived stores may not implement getInitialState
			return (source.getInitialState ?? source.getState)()[key]
		},
		setState,
		subscribe: (listener) =>
			resolveReadStore(store).subscribe((state, prev) => {
				if (!Object.is(state[key], prev[key])) listener(state[key], prev[key])
			}),
	}
}

export function usePartialStore<T extends NonNullable<object>, K extends keyof T>(store: AnyStore<T>, key: K): StoreApi<T[K]> {
	return React.useMemo(() => toPartialStore(store, key), [store, key])
}

export type UnsubscribeFn = () => void
export type SubArg = UnsubscribeFn | Rx.Subscription

// both wrap the selector, and the wrapper keeps the selector's slice keys
export function useShallow<S, U>(selector: (state: S) => U): (state: S) => U {
	const wrapped = useShallowImported(selector)
	const reads = readsOf(selector)
	return reads ? withReads(wrapped, reads) : wrapped
}
export function useDeep<S, U>(selector: (state: S) => U): (state: S) => U {
	const prev = React.useRef<U | undefined>(void 0)
	const wrapped = React.useCallback(
		(state: S) => {
			const next = selector(state)
			return Obj.deepEqual(prev.current, next) ? (prev.current as U) : (prev.current = next)
		},
		[selector],
	)
	const reads = readsOf(selector)
	return reads ? withReads(wrapped, reads) : wrapped
}

export function toObservable<S extends NonNullable<object>, EmitCurrent extends boolean | undefined>(
	store: AnyStore<S>,
	emitCurrent?: EmitCurrent,
): Rx.Observable<[S, EmitCurrent extends true ? S | null : S]> {
	return new Rx.Observable((subscriber) => {
		// prev starts at the state as of subscription so the first update carries a real previous value
		let prev: S = getState(store)
		if (emitCurrent) subscriber.next([prev, null as any])
		const unsub = subscribe(store, () => {
			const state = getState(store)
			const temp = prev
			prev = state
			subscriber.next([state, temp])
		})

		return () => unsub()
	})
}
