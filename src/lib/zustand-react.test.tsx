// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { RenderHookOptions } from '@testing-library/react'
import { act, cleanup, render as rtlRender, renderHook as rtlRenderHook, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as Rx from './rxjs'
import * as Zus from './zustand'

type State = { count: number; name: string }
const createStore = () => Zus.createStore<State>(() => ({ count: 0, name: 'a' }))

// stands in for a react-rxjs StateObservable that something else keeps hot: getValue() returns the current value
// once there is one, and until then a stable promise for the first
function stateLike<T>() {
	const subject = new Rx.Subject<T>()
	let current: T | undefined
	let settle!: (v: T) => void
	const first = new Promise<T>((res) => {
		settle = res
	})
	// subscribed before the hook is, so `current` is already updated when the hook's subscriber reads it
	subject.subscribe((v) => {
		const isFirst = current === undefined
		current = v
		if (isFirst) settle(v)
	})
	const source = Object.assign(subject.asObservable(), { getValue: () => (current === undefined ? first : current) })
	// getValue's real return is `T | Promise<T>`, exactly as a StateObservable's is; the cast is what the consuming
	// types already assume, and suspending is what makes the assumption true
	return { source: source as unknown as Zus.ValueObservable<T>, emit: (v: T) => subject.next(v) }
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
	<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
)
function renderHook<R, P>(cb: (props: P) => R, opts?: Omit<RenderHookOptions<P>, 'wrapper'>) {
	return rtlRenderHook(cb, { wrapper, ...opts })
}
function render(ui: React.ReactElement) {
	return rtlRender(ui, { wrapper })
}

afterEach(cleanup)

describe('useStore', () => {
	it('reads a single store and re-renders on change', () => {
		const store = createStore()
		const { result } = renderHook(() => Zus.useStore(store, (s: State) => s.count))
		expect(result.current).toBe(0)
		act(() => store.setState({ count: 1 }))
		expect(result.current).toBe(1)
	})

	it('reads multiple sources through a selector', () => {
		const a = createStore()
		const b = Zus.createStore(() => ({ suffix: '!' }))
		const { result } = renderHook(() => Zus.useStore(a, b, (x: State, y: { suffix: string }) => x.name + y.suffix))
		expect(result.current).toBe('a!')
		act(() => a.setState({ name: 'z' }))
		expect(result.current).toBe('z!')
	})

	it('packs multiple sources into a tuple without a selector', () => {
		const a = createStore()
		const b = Zus.createStore(() => ({ other: 1 }))
		const { result } = renderHook(() => Zus.useStore(a, b))
		expect(result.current).toEqual([{ count: 0, name: 'a' }, { other: 1 }])
	})

	it('keeps tuple identity stable when nothing changed', () => {
		const a = createStore()
		const b = Zus.createStore(() => ({ other: 1 }))
		const { result, rerender } = renderHook(() => Zus.useStore(a, b))
		const first = result.current
		rerender()
		expect(result.current).toBe(first)
	})

	it('reads nullish inputs as undefined', () => {
		const store = createStore()
		const { result } = renderHook(() => Zus.useStore(null, store, (x: undefined, y: State) => [x, y.count]))
		expect(result.current).toEqual([undefined, 0])
	})

	// the observable path is duck-typed on getValue/pipe, which BehaviorSubject satisfies
	it('reads an observable source and re-renders on emission', () => {
		const subject = new Rx.BehaviorSubject({ n: 1 })
		const { result } = renderHook(() => Zus.useStore(subject as any, (s: { n: number }) => s.n))
		expect(result.current).toBe(1)
		act(() => subject.next({ n: 2 }))
		expect(result.current).toBe(2)
	})

	// a source with no value yet emits its first one asynchronously, and that emission is the one that matters.
	// dropping a fixed first emission instead of a synchronous one would swallow it and leave this pending forever.
	it('delivers the first emission of an observable that had no value when it subscribed', () => {
		const { source, emit } = stateLike<{ n: number }>()
		const { result } = renderHook(() => Zus.useStore(source, (s: any) => (typeof s?.then === 'function' ? 'pending' : s.n)))
		expect(result.current).toBe('pending')
		act(() => emit({ n: 1 }))
		expect(result.current).toBe(1)
	})

	it('mixes an observable with a store', () => {
		const store = createStore()
		const subject = new Rx.BehaviorSubject({ n: 10 })
		const { result } = renderHook(() => Zus.useStore(store, subject as any, (s: State, o: { n: number }) => s.count + o.n))
		expect(result.current).toBe(10)
		act(() => subject.next({ n: 20 }))
		expect(result.current).toBe(20)
		act(() => store.setState({ count: 5 }))
		expect(result.current).toBe(25)
	})

	// the regression that motivates useSyncExternalStore: no source emits, but the snapshot must still change
	it('recomputes when the selector closes over a changed prop', () => {
		const store = Zus.createStore<{ items: Record<string, string> }>(() => ({ items: { a: 'apple', b: 'banana' } }))
		const { result, rerender } = renderHook(
			({ id }: { id: string }) => Zus.useStore(store, (s: { items: Record<string, string> }) => s.items[id]),
			{ initialProps: { id: 'a' } },
		)
		expect(result.current).toBe('apple')
		rerender({ id: 'b' })
		expect(result.current).toBe('banana')
	})

	it('does not miss a store emission between render and subscription', () => {
		const store = createStore()
		// mutates the store during render, i.e. before effects run
		function Probe() {
			const count = Zus.useStore(store, (s: State) => s.count)
			const done = React.useRef(false)
			if (!done.current) {
				done.current = true
				store.setState({ count: 42 })
			}
			return <span data-testid="v">{count}</span>
		}
		render(<Probe />)
		expect(screen.getByTestId('v').textContent).toBe('42')
	})

	// an inline selector returning a fresh object is the shape most likely to spin useSyncExternalStore
	it('does not loop or re-render spuriously with an inline object-returning selector', () => {
		const store = createStore()
		let renders = 0
		const { rerender } = renderHook(() => {
			renders++
			return Zus.useStore(store, (s: State) => ({ count: s.count }))
		})
		expect(renders).toBe(1)
		rerender()
		expect(renders).toBe(2)
		act(() => store.setState({ name: 'zzz' }))
		expect(renders).toBeLessThanOrEqual(3)
	})

	it('does not re-render when an unrelated slice changes and the selector output is unchanged', () => {
		const store = createStore()
		let renders = 0
		renderHook(() => {
			renders++
			return Zus.useStore(store, (s: State) => s.count)
		})
		expect(renders).toBe(1)
		act(() => store.setState({ name: 'other' }))
		expect(renders).toBe(1)
	})

	it('works under StrictMode double-rendering', () => {
		const store = createStore()
		const strictWrapper = ({ children }: { children: React.ReactNode }) => (
			<React.StrictMode>
				<QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
			</React.StrictMode>
		)
		const { result } = rtlRenderHook(() => Zus.useStore(store, (s: State) => s.count), { wrapper: strictWrapper })
		expect(result.current).toBe(0)
		act(() => store.setState({ count: 3 }))
		expect(result.current).toBe(3)
	})

	it('reads query sources and re-renders when their data arrives', async () => {
		const store = createStore()
		const query = { queryKey: ['thing'], queryFn: async () => ({ n: 7 }) } as any
		const { result } = renderHook(() => Zus.useStore(store, query, (s: State, q: { n: number } | undefined) => s.count + (q?.n ?? 0)))
		expect(result.current).toBe(0)
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10))
		})
		expect(result.current).toBe(7)
	})

	// skipping useQueries is only sound while the count is fixed, so a change must be a loud error rather than
	// React's "rendered fewer hooks" confusion
	it('throws a clear error if the query source count changes across renders', () => {
		const store = createStore()
		const query = { queryKey: ['flip'], queryFn: async () => ({ n: 1 }) } as any
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			const { rerender } = renderHook(
				({ withQuery }: { withQuery: boolean }) =>
					withQuery ? Zus.useStore(store, query, (s: State) => s.count) : Zus.useStore(store, (s: State) => s.count),
				{ initialProps: { withQuery: false } },
			)
			expect(() => rerender({ withQuery: true })).toThrow(/number of query sources/)
		} finally {
			spy.mockRestore()
		}
	})

	// spreading a dynamic list of stores changes the source count between renders, which a useCallback dep array
	// rejects. The dropped store must also come unsubscribed, not merely fall out of the snapshot.
	it('tracks a changing number of sync sources', () => {
		const stores = [createStore(), createStore(), createStore()]
		const sum = (...states: State[]) => states.reduce((total, s) => total + s.count, 0)
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
		try {
			let renders = 0
			const { result, rerender } = renderHook(
				({ n }: { n: number }) => {
					renders++
					return (Zus.useStore as any)(...stores.slice(0, n), sum) as number
				},
				{ initialProps: { n: 2 } },
			)
			act(() => stores[0].setState({ count: 1 }))
			expect(result.current).toBe(1)

			rerender({ n: 3 })
			act(() => stores[2].setState({ count: 4 }))
			expect(result.current).toBe(5)

			rerender({ n: 1 })
			expect(result.current).toBe(1)
			const rendersBefore = renders
			act(() => stores[2].setState({ count: 100 }))
			expect(renders).toBe(rendersBefore)

			expect(spy.mock.calls.flat().join(' ')).not.toMatch(/changed size between renders/)
		} finally {
			spy.mockRestore()
		}
	})

	it('unsubscribes on unmount', () => {
		const store = createStore()
		const { unmount } = renderHook(() => Zus.useStore(store, (s: State) => s.count))
		expect((store as any).getState()).toBeDefined()
		unmount()
		act(() => store.setState({ count: 9 }))
	})
})

describe('useStore_Susp', () => {
	type Query = Zus.QuerySource<{ n: number }>
	function Probe(props: { store: Zus.StoreApi<State>; query: Query }) {
		const value = Zus.useStore_Susp(props.store, props.query, (s, q) => s.count + q.n)
		return <span data-testid="value">{value}</span>
	}

	it('suspends until the query resolves, then feeds the selector non-nullable data', async () => {
		const store = createStore()
		const query: Query = { queryKey: ['susp'], queryFn: async () => ({ n: 7 }) }
		render(
			<React.Suspense fallback={<span data-testid="fallback">loading</span>}>
				<Probe store={store} query={query} />
			</React.Suspense>,
		)
		expect(screen.getByTestId('fallback')).toBeDefined()
		await act(async () => {
			await new Promise((r) => setTimeout(r, 10))
		})
		expect(screen.getByTestId('value').textContent).toBe('7')
		act(() => store.setState({ count: 3 }))
		expect(screen.getByTestId('value').textContent).toBe('10')
	})

	it('suspends until an observable produces its first value, and re-renders after it does', async () => {
		const { source, emit } = stateLike<{ n: number }>()
		const seen: unknown[] = []
		function ObsProbe() {
			const n = Zus.useStore_Susp(source, (s: { n: number }) => {
				seen.push(s)
				return s.n
			})
			return <span data-testid="value">{n}</span>
		}
		render(
			<React.Suspense fallback={<span data-testid="fallback">loading</span>}>
				<ObsProbe />
			</React.Suspense>,
		)
		expect(screen.getByTestId('fallback')).toBeDefined()
		await act(async () => {
			emit({ n: 4 })
			await new Promise((r) => setTimeout(r, 10))
		})
		expect(screen.getByTestId('value').textContent).toBe('4')
		// the subscription only lands once the component commits, i.e. after it stopped suspending
		act(() => emit({ n: 9 }))
		expect(screen.getByTestId('value').textContent).toBe('9')
		// the whole point: the selector is never handed the promise
		expect(seen.some((s) => typeof (s as { then?: unknown })?.then === 'function')).toBe(false)
	})

	it('reads sync sources without suspending when no query source is passed', () => {
		const store = createStore()
		const { result } = renderHook(() => Zus.useStore_Susp(store, (s: State) => s.count))
		expect(result.current).toBe(0)
		act(() => store.setState({ count: 2 }))
		expect(result.current).toBe(2)
	})
})

describe('useStore shared selections', () => {
	const selectCount = (s: State) => s.count

	it('subscribes once and runs the selector once per change for every component naming the same selector', () => {
		const store = createStore()
		const subscribe = vi.spyOn(store, 'subscribe')
		const selector = vi.fn(selectCount)
		function Reader() {
			return <span>{Zus.useStore(store, selector)}</span>
		}
		render(
			<>
				<Reader />
				<Reader />
				<Reader />
			</>,
		)
		expect(subscribe).toHaveBeenCalledTimes(1)
		selector.mockClear()

		act(() => store.setState({ count: 1 }))
		expect(selector).toHaveBeenCalledTimes(1)
		expect(screen.getAllByText('1')).toHaveLength(3)
	})

	it('does not re-render a component when its selection is unchanged', () => {
		const store = createStore()
		const renders = vi.fn()
		function Reader() {
			renders()
			return <span>{Zus.useStore(store, selectCount)}</span>
		}
		render(<Reader />)
		renders.mockClear()

		act(() => store.setState({ name: 'b' }))
		expect(renders).not.toHaveBeenCalled()
	})

	it('lets a parent drop a child whose selector throws on the change that removes it', () => {
		type Items = { ids: string[] }
		const store = Zus.createStore<Items>(() => ({ ids: ['a', 'b'] }))
		const ids = (s: Items) => s.ids
		const itemOf = (id: string) => (s: Items) => {
			if (!s.ids.includes(id)) throw new Error(`Item not found: ${id}`)
			return id
		}
		const itemSelectors = new Map(['a', 'b'].map((id) => [id, itemOf(id)]))
		function Item(props: { id: string }) {
			return <li>{Zus.useStore(store, itemSelectors.get(props.id)!)}</li>
		}
		function List() {
			return (
				<ul>
					{Zus.useStore(store, ids).map((id) => (
						<Item key={id} id={id} />
					))}
				</ul>
			)
		}
		// children subscribe before their parent, so the removed item's selector runs, and throws, ahead of the list's
		render(<List />)
		act(() => store.setState({ ids: ['a'] }))
		expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['a'])
	})

	it('drops its source subscription a microtask after the last component unmounts', async () => {
		const store = createStore()
		const unsubscribed = vi.fn()
		const subscribe = store.subscribe
		vi.spyOn(store, 'subscribe').mockImplementation((listener) => {
			const unsubscribe = subscribe(listener)
			return () => {
				unsubscribed()
				unsubscribe()
			}
		})
		function Reader() {
			return <span>{Zus.useStore(store, selectCount)}</span>
		}
		const view = render(
			<>
				<Reader />
				<Reader />
			</>,
		)
		view.unmount()
		expect(unsubscribed).not.toHaveBeenCalled()
		await Promise.resolve()
		expect(unsubscribed).toHaveBeenCalledTimes(1)
	})

	it('splits a component off when it switches selector, and rejoins when it switches back', async () => {
		const store = createStore()
		const a = vi.fn(selectCount)
		const b = vi.fn((s: State) => s.count * 10)
		function Reader(props: { selector: (s: State) => number }) {
			return <span>{Zus.useStore(store, props.selector)}</span>
		}
		const view = render(
			<>
				<Reader selector={a} />
				<Reader selector={a} />
			</>,
		)
		view.rerender(
			<>
				<Reader selector={a} />
				<Reader selector={b} />
			</>,
		)
		a.mockClear()
		b.mockClear()
		act(() => store.setState({ count: 1 }))
		expect(a).toHaveBeenCalledTimes(1)
		expect(b).toHaveBeenCalledTimes(1)
		expect(screen.getByText('1')).toBeTruthy()
		expect(screen.getByText('10')).toBeTruthy()

		view.rerender(
			<>
				<Reader selector={a} />
				<Reader selector={a} />
			</>,
		)
		// the selection nobody reads any more is released a microtask later
		await Promise.resolve()
		a.mockClear()
		b.mockClear()
		act(() => store.setState({ count: 2 }))
		expect(a).toHaveBeenCalledTimes(1)
		expect(b).not.toHaveBeenCalled()
		expect(screen.getAllByText('2')).toHaveLength(2)
	})

	// stands in for a react-rxjs StateObservable that only this component keeps hot: it holds a value only while
	// something subscribes, and forgets it when the last subscriber leaves
	function refCounted(initial: string) {
		const subject = new Rx.Subject<string>()
		let current: string | undefined
		let active = 0
		const subscribes = vi.fn()
		const observable = new Rx.Observable<string>((subscriber) => {
			subscribes()
			if (active++ === 0) current = initial
			subscriber.next(current!)
			const sub = subject.subscribe((v) => {
				current = v
				subscriber.next(v)
			})
			return () => {
				sub.unsubscribe()
				if (--active === 0) current = undefined
			}
		})
		const source = Object.assign(observable, { getValue: () => current }) as Zus.ValueObservable<string | undefined>
		return { source, emit: (v: string) => subject.next(v), subscribes, active: () => active }
	}

	it('keeps a forgetful source subscribed, and settles, under a selector that is new on every render', () => {
		const { source, emit, subscribes } = refCounted('ready')
		function Reader(_props: { tick: number }) {
			// otherwise the React Compiler hoists the selector, as it does in the app, and no render makes a new one
			'use no memo'
			return <span>{Zus.useStore(source, (v) => v ?? 'none')}</span>
		}
		const view = render(<Reader tick={0} />)
		expect(screen.getByText('ready')).toBeTruthy()
		for (let i = 1; i <= 5; i++) view.rerender(<Reader tick={i} />)
		act(() => emit('next'))
		expect(screen.getByText('next')).toBeTruthy()
		expect(subscribes).toHaveBeenCalledTimes(1)
	})

	it('survives StrictMode mounting every component twice', () => {
		const { source, subscribes } = refCounted('ready')
		function Reader() {
			return <span>{Zus.useStore(source, (v) => v ?? 'none')}</span>
		}
		rtlRender(
			<React.StrictMode>
				<Reader />
			</React.StrictMode>,
		)
		expect(screen.getByText('ready')).toBeTruthy()
		expect(subscribes).toHaveBeenCalledTimes(1)
	})

	it('removes every selection and closes the source once no component reads it', async () => {
		const { source, active } = refCounted('ready')
		const selector = (v: string | undefined) => v ?? 'none'
		function Reader() {
			return <span>{Zus.useStore(source, selector)}</span>
		}
		const view = render(
			<>
				<Reader />
				<Reader />
			</>,
		)
		expect(active()).toBe(1)
		view.unmount()
		await Promise.resolve()
		expect(active()).toBe(0)
	})
})

describe('useStore with slice selectors', () => {
	type Wide = { a: { n: number }; b: { n: number }; c: number }
	const createWide = () => Zus.createStore<Wide>(() => ({ a: { n: 0 }, b: { n: 0 }, c: 0 }))
	const ASlice = Zus.slice<Wide>()('a')

	it('runs only when one of its keys changes', () => {
		const store = createWide()
		const run = vi.fn((s: Pick<Wide, 'a'>) => s.a.n)
		const sel = ASlice.select(run)
		const { result } = renderHook(() => Zus.useStore(store, sel))
		expect(result.current).toBe(0)
		const runs = run.mock.calls.length
		act(() => store.setState({ b: { n: 1 }, c: 1 }))
		expect(run.mock.calls.length).toBe(runs)
		act(() => store.setState({ a: { n: 2 } }))
		expect(result.current).toBe(2)
		expect(run.mock.calls.length).toBe(runs + 1)
	})

	it('spans several keys, and runs once when they change together', () => {
		const store = createWide()
		const run = vi.fn((s: Pick<Wide, 'a' | 'b'>) => s.a.n + s.b.n)
		const sel = Zus.slice<Wide>()('a', 'b').select(run)
		const { result } = renderHook(() => Zus.useStore(store, sel))
		const runs = run.mock.calls.length
		act(() => store.setState({ a: { n: 1 }, b: { n: 2 } }))
		expect(result.current).toBe(3)
		expect(run.mock.calls.length).toBe(runs + 1)
		act(() => store.setState({ c: 5 }))
		expect(run.mock.calls.length).toBe(runs + 1)
	})

	it('composes through createSelector and keeps the slice keys', () => {
		const store = createWide()
		const inner = ASlice.select((s) => s.a)
		const outer = ASlice.createSelector([inner], (a) => a.n * 10)
		const { result } = renderHook(() => Zus.useStore(store, outer))
		act(() => store.setState({ c: 1 }))
		act(() => store.setState({ a: { n: 3 } }))
		expect(result.current).toBe(30)
	})

	it('rejects a read outside its keys in development', () => {
		const store = createWide()
		const sel = ASlice.select((s) => (s as unknown as Wide).c)
		expect(() => Zus.getState(store, sel)).not.toThrow()
		vi.spyOn(console, 'error').mockImplementation(() => {})
		expect(() => renderHook(() => Zus.useStore(store, sel))).toThrow(/not one of its keys/)
	})

	it('watches the other sources of a slice selector whole', () => {
		const store = createWide()
		const other = createStore()
		const sel = ASlice.select((s, o: State) => s.a.n + o.count)
		const { result } = renderHook(() => Zus.useStore(store, other, sel))
		act(() => other.setState({ count: 4 }))
		expect(result.current).toBe(4)
	})

	it('keeps a source listed twice subscribed for both uses', async () => {
		const store = createWide()
		const sel = ASlice.select((s, whole: Wide) => s.a.n + whole.c)
		const { result, unmount } = renderHook(() => Zus.useStore(store, store, sel))
		act(() => store.setState({ c: 2 }))
		expect(result.current).toBe(2)
		act(() => store.setState({ a: { n: 1 } }))
		expect(result.current).toBe(3)
		unmount()
		await Promise.resolve()
	})
})
