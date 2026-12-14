import * as Otel from '@opentelemetry/api'
import { Mutex, type MutexInterface } from 'async-mutex'

import * as CD from './ctx-def'
import { withThrownAsync } from './error'
import * as GCtx from './generic-ctx'
import { createId } from './id'
import { IsolatedSubject } from './isolated-subject'
import type { OtelModule } from './otel'
import * as Prom from './promise-utils'
import * as Rx from './rxjs'

type AsyncResourceOpts<T> = {
	defaultTTL: number
	retries: number
	isErrorResponse: (value: T) => boolean
	retryDelay: number
	// checked after each error response. false ends the fetch with that response. Thrown errors always use up the retries
	canRetryResponse: (value: T) => boolean
	deferredTimeout: number

	// called when a fetch fails for real (non-abort, retries exhausted). without a handler the error escalates to an
	// unhandled rejection and crashes the process, so long-lived resources should provide one (e.g. to tear down their owner)
	onFatalError?: (err: unknown) => void
}

export type AsyncResourceInvocationOpts = {
	ttl: number
}

export type AsyncResourceInvocation = GCtx.Ctx & {
	resOpts: AsyncResourceInvocationOpts
	refetch: (...args: ConstructorParameters<typeof ImmediateRefetchError>) => ImmediateRefetchError
	// true when a thrown error or error response from this attempt ends the fetch instead of being retried
	finalAttempt: boolean
}
export const AsyncResourceInvocationDef = CD.defCtx<AsyncResourceInvocation>()(['resOpts', 'refetch', 'finalAttempt'], {
	name: 'asyncResourceInvocation',
})

type AsyncValueState<T> = {
	value: Promise<T>
	resolveTime: number | null

	// the id of the span that .get was called from, or the caller of .observe if we're refetching
	invokerSpanId: string | null

	// aborts iff all subscribers are released while the fetch is in flight. this is the only signal cb ever sees
	abort: AbortController
}

type Subscriber = { kind: 'observer'; ttl: number } | { kind: 'get' }

/**
 *  Provides cached access to an async resource. Callers can provide a ttl to specify how fresh their copy of the value should be. Promises are cached instead of raw values to dedupe fetches.
 */
export class AsyncResource<T, Ctx extends GCtx.Ctx & Partial<GCtx.AbortSignal> = GCtx.Ctx> {
	static includeInvocationCtx<Ctx extends GCtx.Ctx>(ctx: Ctx, opts: AsyncResourceInvocationOpts): Ctx & AsyncResourceInvocation {
		return {
			...ctx,
			resOpts: opts,
			refetch: (...args: ConstructorParameters<typeof ImmediateRefetchError>) => new ImmediateRefetchError(...args),
			finalAttempt: false,
		}
	}

	opts: AsyncResourceOpts<T>
	state: AsyncValueState<T> | null = null
	// serializes the underlying fetch callback. Callers can hold this to block refetches for the duration of
	// an external operation that transiently invalidates the fetched state (e.g. the mid-kill double team
	// switch), so no refetch observes the intermediate state before the operation completes.
	readonly fetchMtx: MutexInterface = new Mutex()
	private valueSubject = new IsolatedSubject<{ invokerSpanId: string | null; value: T }>()
	private setupRefetches: (ctx: Ctx) => void
	private log: GCtx.Logger

	constructor(
		private name: string,
		private cb: (ctx: Ctx & AsyncResourceInvocation) => Promise<T>,
		parentModule: OtelModule,
		opts: Partial<AsyncResourceOpts<T>>,
	) {
		this.opts = {
			defaultTTL: opts.defaultTTL ?? 1000,
			retries: opts.retries ?? 0,
			isErrorResponse: opts.isErrorResponse ?? (() => false),
			retryDelay: opts.retryDelay ?? 0,
			canRetryResponse: opts.canRetryResponse ?? (() => true),
			deferredTimeout: opts.deferredTimeout ?? 2000,
			onFatalError: opts.onFatalError,
		}
		const module = parentModule.child(this.name)
		this.log = module.getLogger()

		this.setupRefetches = (_ctx: Ctx) => {
			const refetch$ = new Rx.Observable<void>(() => {
				let refetching = true
				// a refetch is driven by the ttl timer, not by whatever was being handled when the resource
				// was first observed, and this loop outlives that by an unbounded amount
				const ctx = GCtx.withoutOtelLinks(_ctx)
				void (async () => {
					while (refetching) {
						const shouldBreak = await module
							.spanOp('refetch', { root: true, levels: { event: 'trace' } }, async (ctx: Ctx) => {
								const activettl = Math.min(...this.observerTTLs)
								await Prom.sleep(activettl)
								if (!refetching) return true
								// observers are already counted as subscribers, so skip get()'s registration
								await this._get(ctx, { ttl: 0 })
							})(ctx)
							.catch(() => {
								// abort means the last subscriber was released and teardown already unsubscribed us; any real
								// fetch error is escalated by fetchValue's rejection handler (onFatalError or unhandled rejection)
								return true
							})
						if (shouldBreak) break
					}
				})()

				return () => (refetching = false)
			})

			this.refetchSub?.unsubscribe()
			this.refetchSub = refetch$.subscribe()
		}
	}

	private async fetchValue(ctx: Ctx & AsyncResourceInvocation, opts?: { retries?: number }) {
		const abort = new AbortController()
		// the only signal cb ever sees -- caller signals only control subscriber membership
		const fetchCtx: Ctx & AsyncResourceInvocation = { ...ctx, signal: abort.signal }
		const state: AsyncValueState<T> = {
			value: (async (): Promise<T> => {
				let retriesLeft = opts?.retries ?? this.opts.retries
				while (true) {
					abort.signal.throwIfAborted()
					// serialize behind fetchMtx: a holder (e.g. an in-progress double team switch) blocks the fetch
					// until it completes, so we never observe transient state
					const [res, error] = await this.fetchMtx.runExclusive(() => {
						abort.signal.throwIfAborted()
						return withThrownAsync(() => this.cb({ ...fetchCtx, finalAttempt: retriesLeft === 0 }))
					})
					if (error !== null || this.opts.isErrorResponse(res!)) {
						if (retriesLeft === 0 || (error === null && !this.opts.canRetryResponse(res!))) {
							if (error) throw error
							return res as T
						}
						if (error instanceof ImmediateRefetchError) {
							this.log.warn(error, 'immediate refetch requested: %s', error.message)
						} else {
							await Prom.sleep(this.opts.retryDelay, abort.signal)
						}
						retriesLeft--
						continue
					}
					return res as T
				}
			})(),

			invokerSpanId: Otel.trace.getActiveSpan()?.spanContext().spanId ?? null,
			resolveTime: null,
			abort,
		}
		this.state = state

		void state.value.then(
			(res) => {
				if (this.opts.isErrorResponse(res)) {
					if (this.state === state) this.state = null
					return
				}
				state.resolveTime = Date.now()
				this.valueSubject.next({ value: res, invokerSpanId: state.invokerSpanId })
			},
			(err) => {
				if (this.state === state) this.state = null
				// expected teardown: the last subscriber was released mid-fetch
				if (abort.signal.aborted) return
				if (this.opts.onFatalError) {
					this.opts.onFatalError(err)
					return
				}
				throw err
			},
		)
		return state.value
	}

	async get(ctx: Ctx, opts?: { ttl?: number; retries?: number }) {
		ctx.signal?.throwIfAborted()
		const release = this.addSubscriber({ kind: 'get' }, ctx.signal)
		try {
			return await this._get(ctx, opts)
		} finally {
			release()
		}
	}

	// note: any observers are guaranteed to be notified before get() resolves
	private async _get(ctx: Ctx, opts?: { ttl?: number; retries?: number }) {
		opts ??= {}
		opts.ttl ??= this.opts.defaultTTL

		if (!this.state || (this.state.resolveTime !== null && Date.now() - this.state.resolveTime > opts.ttl)) {
			return await this.fetchValue(AsyncResource.includeInvocationCtx(ctx, { ttl: opts.ttl }), opts)
		} else {
			return await this.state!.value
		}
	}

	dispose() {
		this.valueSubject.complete()
	}

	get disposed() {
		return this.valueSubject.closed
	}

	invalidate(ctx: Ctx) {
		this.state = null
		if (this.observerTTLs.length > 0) {
			// rejections (abort or fatal) are handled by fetchValue's rejection handler
			this.fetchValue(AsyncResource.includeInvocationCtx(ctx, { ttl: 0 })).catch(() => {})
		}
	}

	private subscribers = new Map<string, Subscriber>()
	refetchSub: Rx.Subscription | null = null

	private get observerTTLs() {
		const ttls: number[] = []
		for (const sub of this.subscribers.values()) {
			if (sub.kind === 'observer') ttls.push(sub.ttl)
		}
		return ttls
	}

	// registers a subscriber and returns an idempotent release fn. releases early if the given signal aborts
	private addSubscriber(sub: Subscriber, signal?: AbortSignal): () => void {
		const id = createId(6)
		this.subscribers.set(id, sub)
		const release = () => {
			if (!this.subscribers.delete(id)) return
			signal?.removeEventListener('abort', release)
			this.onSubscribersChanged()
		}
		signal?.addEventListener('abort', release, { once: true })
		return release
	}

	private onSubscribersChanged() {
		const state = this.state
		if (this.subscribers.size === 0 && state && state.resolveTime === null) {
			state.abort.abort(new DOMException('no subscribers left', 'AbortError'))
			this.state = null
		}
		if (this.observerTTLs.length === 0) {
			this.refetchSub?.unsubscribe()
			this.refetchSub = null
		}
	}

	// listen to all updates to this resource, refreshing at a minumum when the ttl expires
	// note: any observers are guaranteed to be notified before getters (in order of subscription)
	// TODO should probably include context in emissions
	observe(ctx: Ctx, opts?: { ttl?: number }) {
		opts ??= {}
		opts.ttl ??= this.opts.defaultTTL
		if (this.disposed) return Rx.EMPTY
		const tag = `asyncResourceObserve__${this.name.replaceAll(/[/\-:]/g, '_')}`

		// stack of release fns, one per active subscription of this observable. entries are interchangeable, so pairing doesn't matter
		const releases: (() => void)[] = []
		return Rx.concat(
			Rx.defer(() => this.state?.value ?? Rx.EMPTY),
			this.valueSubject.pipe(
				Rx.Ext.traceTag(tag),
				// TODO adjust calling code to ingest ctx
				Rx.map(({ value }) => value),
				Rx.tap({
					subscribe: () => {
						releases.push(this.addSubscriber({ kind: 'observer', ttl: opts.ttl! }))
						// rejections (abort or fatal) are handled by fetchValue's rejection handler
						this._get(ctx, { ttl: opts.ttl }).catch(() => {})
						if (this.refetchSub === null) {
							this.setupRefetches(ctx)
						}
					},
					finalize: () => {
						releases.pop()?.()
					},
				}),
			),
		)
	}
}

// **
// * Throw within an async resource callback to immediately attempt a refetch. in most cases you shouldn't use this directly. instead throw ctx.refetch()
// **
export class ImmediateRefetchError extends Error {
	constructor(message: string, cause?: Error) {
		super(message, { cause })
		this.name = 'RefetchError'
	}
}
