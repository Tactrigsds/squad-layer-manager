import { createORPCClient } from '@orpc/client'
import type { ClientLink } from '@orpc/client'
import type { AnyRouter, RouterClient } from '@orpc/server'
import * as React from 'react'

import * as CssRules from '@/lib/css-rules'
import * as ReactRx from '@/lib/react-rxjs'
import * as RSel from '@/lib/reselect'
import * as Rx from '@/lib/rxjs'
import { toast } from '@/lib/toast'
import * as Zus from '@/lib/zustand'
import * as PLUGINS_Msgs from '@/messages/plugins.messages'
import type * as CS from '@/models/context-shared.models'
import type * as L from '@/models/layer.models'
import * as ATTRS from '@/models/otel-attrs.models'
import * as PLG from '@/models/plugins.models'
import type * as PA from '@/models/procedure-access.models'
import * as RPC from '@/orpc.client'
import * as RBAC from '@/rbac.models'
import * as ClientOnlySettings from '@/systems/client-only-settings.client'
import { baseLogger } from '@/systems/logger.client'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'

// Client half of the plugin host: watches which plugins are active, loads their client entries, and
// holds what those entries register -- slot components, row decorations, event renderers, rpc query
// stores. Anchors
// are a closed, typed set: a plugin renders only where the host has placed one.
//
// A builtin's client is a lazy import in the app bundle. A packaged plugin's is fetched from
// /plugin-assets and resolves `slm/*` and react through the import map in index.html, so it shares
// this page's instances rather than shipping its own.

export type ClientCtx<M extends PLG.Manifest<any> = PLG.Manifest> = {
	plugin: { id: PLG.PluginId; manifest: M }
	// named `plugin:<id>` like its server half's, so a browser log says which plugin it came from
	log: CS.Logger
}

export type ClientModule = { manifest: PLG.Manifest; setup: (ctx: ClientCtx<any>) => void }

// What ctx.log is, and what the host logs a plugin's own failures through. The module name matches the
// server half's, so one plugin reads the same on both sides of the wire.
function pluginLogger(info: Pick<PLG.RuntimeInfo, 'id' | 'version' | 'source'>): CS.Logger {
	return baseLogger.child({
		[ATTRS.Module.NAME]: PLG.moduleName(info.id),
		[ATTRS.Plugin.ID]: info.id,
		[ATTRS.Plugin.VERSION]: info.version,
		[ATTRS.Plugin.SOURCE]: info.source,
	})
}

/**
 * Declares a plugin's client entry. Default-export the result from client.tsx: the host calls `setupFn`
 * when the plugin becomes active, and undoes everything it registered when the plugin stops.
 */
export function definePluginClient<M extends PLG.Manifest<any>>(manifest: M, setupFn: (ctx: ClientCtx<M>) => void): ClientModule {
	return { manifest, setup: setupFn as ClientModule['setup'] }
}

export type BuiltinClientPlugin = {
	manifest: PLG.Manifest
	client?: () => Promise<{ default: ClientModule }>
}

// ---- anchors ----

export type SlotAnchors = {
	// above the match history, for something about the server as a whole
	'server-dashboard:alerts': { serverId: string }
	// above the queue and below the host's own queue alerts, for something about what is queued next
	'server-dashboard:queue-alerts': { serverId: string }
}
export type SlotAnchorId = keyof SlotAnchors

// decorations contribute data, not markup: the host maps tints onto its own styling
export type Tint = 'info' | 'warn' | 'violation'
export type Decoration = { tint?: Tint; title?: string; body?: string }
// what a host anchor renders: the plugin's decoration plus which registration produced it
export type DecorationEntry = Decoration & { regKey: string }
export type DecorationAnchors = {
	// layerId and ordinal come along because a decoration describing the match needs them to name a
	// side: which faction a normalized team held depends on both
	'match-history:row': { serverId: string; matchId: number; layerId: L.LayerId; ordinal: number }
}
export type DecorationAnchorId = keyof DecorationAnchors

// regKey is stable per registration, so React can key a slot or a decoration by its origin rather
// than its position: one plugin may register twice at the same anchor.
type SlotReg = { pluginId: string; regKey: string; component: React.FC<any> }
type DecorationReg = {
	pluginId: string
	regKey: string
	stores: (props: any) => Zus.AnyInput<any>[]
	select: (...args: any[]) => Decoration | Decoration[] | null | undefined
}

// version bumps whenever the registration set changes; consumers re-subscribe off it. `manifests`
// carries every known plugin's manifest, builtin or packaged, which is what the settings form needs
// to render a config editor for a plugin that is not running.
export const Store = Zus.createStore<{
	plugins: PLG.RuntimeInfo[]
	// what uninstalled plugins left in the database, for the settings page to offer to delete
	leftoverData: PLG.LeftoverData[]
	version: number
	manifests: Record<string, PLG.Manifest>
}>(() => ({
	plugins: [],
	leftoverData: [],
	version: 0,
	manifests: {},
}))
export namespace Sel {
	/** The running plugins with a layer generator registered for the server, sorted by id. */
	export const layerGenerators = RSel.memoizeFactoryLru(
		(serverId: string) =>
			RSel.createSelector([(s: ReturnType<typeof Store.getState>) => s.plugins], (plugins) =>
				plugins
					.filter((p) => p.status === 'active' && p.layerGeneratorServerIds.includes(serverId))
					.map((p) => ({ id: p.id, name: p.name }))
					.toSorted((a, b) => (a.id < b.id ? -1 : 1)),
			),
		16,
	)

	/** The plugin's display name, while the install has its manifest. */
	export const pluginName = RSel.memoizeFactoryLru(
		(pluginId: string) => (s: ReturnType<typeof Store.getState>) => s.manifests[pluginId]?.name as string | undefined,
		64,
	)
}

const slotRegs = new Map<string, SlotReg[]>()
const decoRegs = new Map<string, DecorationReg[]>()
const undoByPlugin = new Map<string, (() => void)[]>()
let builtins: BuiltinClientPlugin[] = []

let regCounter = 0
function nextRegKey(pluginId: string) {
	return `${pluginId}:${regCounter++}`
}

// The user's switch for hiding plugin UI. Each registry read checks it, so the plugins keep running and their
// registrations come back as they were.
function uiDisabled() {
	return ClientOnlySettings.Store.getState().pluginUiDisabled
}

function bumpVersion() {
	Store.setState((s) => ({ ...s, version: s.version + 1 }))
}

// Copy-on-write, so a component selecting a list from Store re-renders when the list changes. Each change is
// followed by bumpVersion, which is what re-runs those selectors.
function pushReg<T>(map: Map<string, T[]>, key: string, pluginId: string, reg: T) {
	map.set(key, [...(map.get(key) ?? []), reg])
	const undos = undoByPlugin.get(pluginId) ?? []
	undos.push(() =>
		map.set(
			key,
			(map.get(key) ?? []).filter((r) => r !== reg),
		),
	)
	undoByPlugin.set(pluginId, undos)
}

/**
 * Mounts a component at one of the host's anchor points. Each is rendered inside an error boundary, so
 * a throwing plugin component cannot take the page down. Anchors are a closed set.
 */
export function registerSlot<A extends SlotAnchorId>(ctx: ClientCtx<any>, anchor: A, component: React.FC<SlotAnchors[A]>) {
	pushReg(slotRegs, anchor, ctx.plugin.id, { pluginId: ctx.plugin.id, regKey: nextRegKey(ctx.plugin.id), component })
	bumpVersion()
}

/**
 * Contributes data, not markup, to a host anchor: the host owns the styling and maps the tint onto it.
 * `stores` names the inputs to watch for the given props, and `select` is called as
 * `select(...storeStates, props)`. Return null for no decoration; a selector that throws reads as none.
 */
export function registerDecoration<A extends DecorationAnchorId>(
	ctx: ClientCtx<any>,
	anchor: A,
	reg: {
		stores: (props: DecorationAnchors[A]) => Zus.AnyInput<any>[]
		// called as select(...storeStates, props). Return several when one registration has several
		// things to say about the same row; the host renders one of each.
		select: (...args: any[]) => Decoration | Decoration[] | null | undefined
	},
) {
	pushReg(decoRegs, anchor, ctx.plugin.id, { pluginId: ctx.plugin.id, regKey: nextRegKey(ctx.plugin.id), ...reg })
	bumpVersion()
}

const NO_SLOT_REGS: SlotReg[] = []

/** The anchor's registrations. Read it in a `Zus.useStore(Store, ...)` selector so the caller re-renders on a change. */
export function getSlotRegs(anchor: SlotAnchorId): SlotReg[] {
	if (uiDisabled()) return NO_SLOT_REGS
	return slotRegs.get(anchor) ?? NO_SLOT_REGS
}

// ---- plugin event rendering ----

// The icons a plugin event may carry. A closed set, like decoration tints: the host owns what each one
// looks like, so a plugin's line sits in the feed like every other one and no plugin ships an icon set.
export const EVENT_ICONS = ['plugin', 'info', 'success', 'warning', 'error'] as const
export type EventIcon = (typeof EVENT_ICONS)[number]

// What a plugin says about one of its own events. `content` is the predicate alone: the host keeps the row,
// including the plugin's name as the prefix, so the feed stays one consistent surface.
export type EventRendering = { icon?: EventIcon; content: React.ReactNode }

/** The fields of a SLM_PLUGIN_EVENT a renderer is given. `payload` is the plugin's own shape, so it casts. */
export type PluginEventView = {
	name: string
	payload: unknown
	message: string
	time: number
	serverId: string | null
	matchId: number | null
}

type EventRendererReg = { pluginId: string; regKey: string; render: (event: PluginEventView) => EventRendering | null | undefined }
const eventRenderers = new Map<string, EventRendererReg[]>()

const rendererKey = (pluginId: string, name: string) => `${pluginId}:${name}`

/**
 * Renders the plugin's own `name`d events in the activity feed, in place of the one-line fallback built
 * from the event's `message`. Return null to take that fallback for a particular event.
 *
 * The returned `content` is rendered inside an error boundary, so a component that throws costs its own
 * line rather than the feed. Scoped to the registering plugin: a renderer only ever sees its own events.
 */
export function registerEventRenderer(
	ctx: ClientCtx<any>,
	name: string,
	render: (event: PluginEventView) => EventRendering | null | undefined,
) {
	pushReg(eventRenderers, rendererKey(ctx.plugin.id, name), ctx.plugin.id, {
		pluginId: ctx.plugin.id,
		regKey: nextRegKey(ctx.plugin.id),
		render,
	})
	bumpVersion()
}

/** The renderer for a plugin's `name`d events. Read it in a `Zus.useStore(Store, ...)` selector so the caller re-renders on a change. */
export function getEventRenderer(pluginId: string, name: string): EventRendererReg | null {
	if (uiDisabled()) return null
	const regs = eventRenderers.get(rendererKey(pluginId, name))
	// last registration wins, so a plugin re-registering a name replaces rather than shadows
	return regs?.[regs.length - 1] ?? null
}

/** How a plugin wants one of its events rendered, or null for the host's generic line. */
export function getEventRendering(pluginId: string, event: PluginEventView): (EventRendering & { regKey: string }) | null {
	return renderEvent(getEventRenderer(pluginId, event.name), event)
}

export function renderEvent(reg: EventRendererReg | null, event: PluginEventView): (EventRendering & { regKey: string }) | null {
	if (!reg) return null
	try {
		const rendering = reg.render(event)
		return rendering ? { ...rendering, regKey: reg.regKey } : null
	} catch {
		// a renderer tripping over a payload it did not expect reads as no renderer, which is the
		// generic line it would have got anyway
		return null
	}
}

// ---- rpc ----

// A plugin's server half registers one oRPC router; both halves of this section build a client from
// that router's *type*, imported with `import type` so nothing of the server reaches the browser.
// The transport is the host's two generic procedures, so the router itself is never mounted.

type AnyClient = Record<string, unknown>

/** The element type a streaming procedure yields. */
type StreamOf<T> = T extends AsyncIterable<infer E> ? E : never

/** Stores over a router's streaming procedures, keyed by the arguments its input needs. */
export type Stores<TRouter extends AnyRouter> = {
	[K in keyof RouterClient<TRouter>]: RouterClient<TRouter>[K] extends (input: infer I, ...rest: never[]) => Promise<infer R>
		? (serverId: string, input: I) => Zus.ValueObservable<StreamOf<R> | undefined>
		: never
}

function unwrap(res: unknown): unknown {
	if (res && typeof res === 'object' && 'code' in res) {
		const coded = res as { code: string; data?: unknown }
		if (coded.code === 'ok') return coded.data
		throw new Error(`plugin rpc failed: ${coded.code}`)
	}
	return res
}

// every procedure may answer with the permission denial its declared access gives
type PluginClient<TRouter extends AnyRouter> = RouterClient<PA.AllDeniable<TRouter>>

/**
 * A typed client over the plugin's non-streaming procedures, inferred from its router type:
 * `Rpc.client<typeof router>(ctx, serverId).things({ ... })`.
 */
export function client<TRouter extends AnyRouter>(ctx: ClientCtx<any>, serverId: string): PluginClient<TRouter> {
	const link: ClientLink<Record<never, never>> = {
		async call(path, input) {
			return unwrap(await RPC.orpc.plugins.rpcCall.call({ pluginId: ctx.plugin.id, path: [...path], serverId, input }))
		},
	}
	return createORPCClient(link as never) as PluginClient<TRouter>
}

/**
 * Stores over the plugin's streaming procedures, inferred the same way. Deep-equal arguments share one
 * instance. Values are unwrapped, and read as undefined before the first value, while the server is
 * not loaded, or while the user is refused, so selectors stay total.
 */
export function stores<TRouter extends AnyRouter>(ctx: ClientCtx<any>): Stores<TRouter> {
	const families = new Map<string, (serverId: string, input: unknown) => Zus.ValueObservable<unknown>>()
	const target = {} as AnyClient
	return new Proxy(target, {
		get(_t, prop: string) {
			let family = families.get(prop)
			if (!family) {
				family = streamFamily(ctx, prop)
				families.set(prop, family)
			}
			return family
		},
	}) as Stores<TRouter>
}

function streamFamily(ctx: ClientCtx<any>, name: string) {
	// Keyed on a serialized input rather than the object itself: the family caches instances by its
	// arguments, and a caller writing `streams.things(serverId, {})` in a component body hands over a
	// fresh object every render. Keying on that would mint a new stream per render instead of sharing
	// one, so nothing would ever settle.
	const [, family$] = ReactRx.bind(`plugins.${ctx.plugin.id}.${name}`, (serverId: string, inputKey: string) =>
		RPC.observe(
			`plugins.rpcStream:${ctx.plugin.id}.${name}`,
			() => RPC.orpc.plugins.rpcStream.call({ pluginId: ctx.plugin.id, path: [name], serverId, input: JSON.parse(inputKey) }),
			// a plugin's stream may be a finite iterable by design
			{ finite: true },
		).pipe(
			Rx.map((res) => (res && typeof res === 'object' && 'code' in res && res.code === 'ok' ? res.data : undefined)),
			// refused by the plugin's own declared access, which reads the same as no value
			Rx.map((data) => (RBAC.isPermissionDenied(data) ? undefined : data)),
		),
	)
	// Wrapped so getValue is total: a raw StateObservable throws NoSubscribersError before its first
	// subscriber and hands back a StatePromise before its first value, and consumers (selectors, the
	// decoration snapshot) read "no value yet" for both. Cached per underlying instance so deep-equal
	// args keep sharing one store.
	const safeCache = new WeakMap<object, Zus.ValueObservable<unknown>>()
	return (serverId: string, input: unknown) => {
		const obs = family$(serverId, JSON.stringify(input ?? {}))
		let safe = safeCache.get(obs)
		if (!safe) {
			safe = Object.assign(new Rx.Observable<unknown>((subscriber) => obs.subscribe(subscriber)), {
				getValue: (): unknown => {
					try {
						const v = obs.getValue()
						return isThenable(v) ? undefined : v
					} catch {
						return undefined
					}
				},
			})
			safeCache.set(obs, safe)
		}
		return safe
	}
}

function isThenable(v: unknown): boolean {
	return typeof (v as { then?: unknown } | null | undefined)?.then === 'function'
}

// ---- decorations consumption ----

function subscribeInput(input: Zus.AnyInput<any>, onChange: () => void): () => void {
	const sub = (input as any).subscribe(onChange)
	return typeof sub === 'function' ? sub : () => sub.unsubscribe()
}

function readInput(input: Zus.AnyInput<any>): unknown {
	const anyInput = input as any
	if (typeof anyInput.getValue === 'function') {
		// no value yet reads as undefined: a StateObservable hands back a StatePromise once subscribed,
		// and throws NoSubscribersError before that (getSnapshot runs before subscribe on first render)
		try {
			const v = anyInput.getValue()
			return v instanceof Promise ? undefined : v
		} catch {
			return undefined
		}
	}
	if (typeof anyInput.getState === 'function') return anyInput.getState()
	return undefined
}

const NO_DECOS: DecorationEntry[] = []

function decorationRegs(anchor: DecorationAnchorId): DecorationReg[] {
	if (uiDisabled()) return []
	return decoRegs.get(anchor) ?? []
}

// Manual subscription rather than one Zus.useStore per registration, so the hook count stays fixed
// while plugins register and unregister at runtime.
export function useDecorations<A extends DecorationAnchorId>(anchor: A, props: DecorationAnchors[A]): DecorationEntry[] {
	const version = Zus.useStore(Store, (s) => s.version)
	const propsKey = JSON.stringify(props)
	const cache = React.useRef<{ key: string; decos: DecorationEntry[] }>({ key: '', decos: NO_DECOS })
	const subscribe = React.useCallback(
		(onChange: () => void) => {
			const unsubs: (() => void)[] = []
			for (const reg of decorationRegs(anchor)) {
				for (const input of reg.stores(props)) unsubs.push(subscribeInput(input, onChange))
			}
			return () => {
				for (const unsub of unsubs) unsub()
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[anchor, propsKey, version],
	)
	const getSnapshot = () => {
		const decos: DecorationEntry[] = []
		for (const reg of decorationRegs(anchor)) {
			const states = reg.stores(props).map(readInput)
			try {
				const selected = reg.select(...states, props)
				const list = Array.isArray(selected) ? selected : selected ? [selected] : []
				// the index keeps React keys distinct when one registration contributes several
				list.forEach((deco, i) => decos.push({ ...deco, regKey: `${reg.regKey}:${i}` }))
			} catch {
				// a selector tripping over a pending state reads as no decoration
			}
		}
		const key = JSON.stringify([version, decos])
		if (cache.current.key === key) return cache.current.decos
		cache.current = { key, decos: decos.length > 0 ? decos : NO_DECOS }
		return cache.current.decos
	}
	return React.useSyncExternalStore(subscribe, getSnapshot)
}

// ---- stylesheets ----

// A packaged client's compiled stylesheet. Its Tailwind utilities are merged into the app's own utilities layer
// (see lib/css-rules.ts), because as a separate sheet a base utility the plugin also uses would override the app's
// variants of it on the app's own elements. The rest of the sheet, the plugin's own css, is adopted as is. A relative
// url() in a merged utility resolves against the app's stylesheet, not the plugin's.
//
// Unlike its module, css unloads: an upgrade swaps the sheet and a stop removes it, with no reload asked for.
type PluginStyles = { sheet: CSSStyleSheet; utilities: CSSLayerBlockRule | null }
const loadedStyles = new Map<string, PluginStyles>()
const requestedStyles = new Map<string, { href: string | null; applied: Promise<void> }>()
let adoptedSheets: CSSStyleSheet[] = []
let mergedUtilities: CSSRule[] = []

// Resolves once the sheet is applied, so a client loaded after it never paints unstyled. A sheet that
// fails to load resolves too: the client still runs, with the failure in the console.
function syncStyles(info: PLG.RuntimeInfo, href: string | null): Promise<void> {
	const requested = requestedStyles.get(info.id)
	if ((requested?.href ?? null) === href) return requested?.applied ?? Promise.resolve()
	const applied = (async () => {
		let next: PluginStyles | null = null
		if (href) {
			try {
				next = await fetchStyles(href)
			} catch (err) {
				pluginLogger(info).error(err, 'loading its stylesheet failed: %s', href)
			}
			if (requestedStyles.get(info.id)?.href !== href) return
		}
		if (next) loadedStyles.set(info.id, next)
		else loadedStyles.delete(info.id)
		applyStyles()
	})()
	requestedStyles.set(info.id, { href, applied })
	return applied
}

async function fetchStyles(href: string): Promise<PluginStyles> {
	const res = await fetch(href)
	if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
	const sheet = new CSSStyleSheet({ baseURL: href })
	sheet.replaceSync(await res.text())
	const at = Array.from(sheet.cssRules).findIndex((r) => r instanceof CSSLayerBlockRule && r.name === 'utilities')
	if (at === -1) return { sheet, utilities: null }
	const utilities = sheet.cssRules[at] as CSSLayerBlockRule
	sheet.deleteRule(at)
	return { sheet, utilities }
}

// Re-applies every loaded sheet from scratch: one plugin's merged rules can anchor another's, so removing a single
// plugin's is not safe.
function applyStyles() {
	const sheets = uiDisabled() ? [] : Array.from(loadedStyles.values(), (s) => s.sheet)
	document.adoptedStyleSheets = [...document.adoptedStyleSheets.filter((s) => !adoptedSheets.includes(s)), ...sheets]
	adoptedSheets = sheets
	CssRules.remove(mergedUtilities)
	mergedUtilities = []
	const target = appUtilitiesLayer()
	if (!target || uiDisabled()) return
	for (const styles of loadedStyles.values()) {
		if (styles.utilities) CssRules.merge(target, styles.utilities, mergedUtilities)
	}
}

// Adopted sheets are not in document.styleSheets, so the first utilities layer found there is the app's.
function appUtilitiesLayer() {
	for (const sheet of document.styleSheets) {
		let rules: CSSRuleList
		try {
			rules = sheet.cssRules
		} catch {
			// a cross-origin sheet, such as a font's
			continue
		}
		for (const rule of rules) {
			if (rule instanceof CSSLayerBlockRule && rule.name === 'utilities') return rule
		}
	}
}

// vite replaces the app's stylesheet on an edit, dropping the merged rules with it
import.meta.hot?.on('vite:afterUpdate', () => {
	if (loadedStyles.size > 0) applyStyles()
})

// ---- host lifecycle ----

// what this page has already evaluated for each plugin. Never dropped: esm cannot unload, so once a
// bundle has run here, a different one for the same plugin means the page is stale.
const evaluatedFrom = new Map<string, string>()
// plugins whose registrations are currently live
const liveClients = new Set<string>()
const requestedManifests = new Set<string>()
const reloadPrompted = new Set<string>()
const BUILTIN = 'builtin'

// -------- scheduled jobs --------

export function jobsQuery(pluginId: string) {
	// a run's state moves on its own (it comes due, retries, finishes), so the list is refetched while shown
	return RPC.orpc.plugins.listJobs.queryOptions({ input: { pluginId }, refetchInterval: 15_000 })
}

export namespace Actions {
	export async function runJobNow(pluginId: string, jobId: string, serverId: string | null, key: string | null) {
		try {
			const res = await RPC.orpc.plugins.runJobNow.call({ pluginId, jobId, serverId, key })
			if (res.code === 'ok') toast(...tr.toast(PLUGINS_Msgs.jobStarted(jobId)))
			else if (res.code === 'err:permission-denied') RbacClient.handlePermissionDenied(res)
			else if (res.code === 'err:blocked') toast.warning(...tr.toast(PLUGINS_Msgs.jobBlocked(jobId, res.message)))
			else toast.error(...tr.toast(PLUGINS_Msgs.jobActionFailed(res.message)))
		} catch (err) {
			toast.error(...tr.toast(PLUGINS_Msgs.jobActionFailed(err instanceof Error ? err.message : String(err))))
		}
		void RPC.queryClient.invalidateQueries({ queryKey: jobsQuery(pluginId).queryKey })
	}

	export async function cancelJobRun(pluginId: string, jobId: string, serverId: string | null, key: string) {
		try {
			const res = await RPC.orpc.plugins.cancelJobRun.call({ pluginId, jobId, serverId, key })
			if (res.code === 'ok') toast(...tr.toast(res.stopping ? PLUGINS_Msgs.jobStopRequested(key) : PLUGINS_Msgs.jobCancelled(key)))
			else if (res.code === 'err:permission-denied') RbacClient.handlePermissionDenied(res)
			else toast.error(...tr.toast(PLUGINS_Msgs.jobActionFailed(res.code)))
		} catch (err) {
			toast.error(...tr.toast(PLUGINS_Msgs.jobActionFailed(err instanceof Error ? err.message : String(err))))
		}
		void RPC.queryClient.invalidateQueries({ queryKey: jobsQuery(pluginId).queryKey })
	}
}

export function setup(builtinPlugins: BuiltinClientPlugin[]) {
	builtins = builtinPlugins
	ClientOnlySettings.Store.subscribe((s, prev) => {
		if (s.pluginUiDisabled === prev.pluginUiDisabled) return
		applyStyles()
		bumpVersion()
	})
	Store.setState((s) => ({ ...s, manifests: Object.fromEntries(builtinPlugins.map((e) => [e.manifest.id, e.manifest])) }))
	RPC.observe('plugins.watchPlugins', () => RPC.orpc.plugins.watchPlugins.call()).subscribe((next) => {
		const infos = next.plugins as PLG.RuntimeInfo[]
		Store.setState((s) => ({ ...s, plugins: infos, leftoverData: next.leftoverData as PLG.LeftoverData[] }))
		void reconcile(infos)
	})
}

async function reconcile(infos: PLG.RuntimeInfo[]) {
	prefetchPackaged(infos)
	for (const info of infos) {
		if (info.manifestEntry && !requestedManifests.has(info.manifestEntry)) {
			requestedManifests.add(info.manifestEntry)
			await loadManifest(info)
		}
		const active = info.status === 'active'
		if (active && info.hasClient) {
			const source = info.clientEntry ?? BUILTIN
			const previous = evaluatedFrom.get(info.id)
			if (previous !== undefined && previous !== source) {
				promptReload(info)
				continue
			}
			await syncStyles(info, info.clientStyles)
			if (liveClients.has(info.id)) continue
			liveClients.add(info.id)
			evaluatedFrom.set(info.id, source)
			await loadClient(info)
		} else if (!active && liveClients.has(info.id)) {
			liveClients.delete(info.id)
			void syncStyles(info, null)
			for (const undo of undoByPlugin.get(info.id) ?? []) undo()
			undoByPlugin.delete(info.id)
			bumpVersion()
		}
	}
}

// reconcile evaluates bundles one at a time, in order, and each waits on the api registry. Preloading every bundle and
// stylesheet reconcile will need downloads them together with the registry rather than one after another. A preload
// only fetches, so nothing evaluates before the registry is published.
const prefetched = new Set<string>()
function prefetchPackaged(infos: PLG.RuntimeInfo[]) {
	let anyBundle = false
	for (const info of infos) {
		if (info.manifestEntry && !requestedManifests.has(info.manifestEntry)) {
			prefetch(info.manifestEntry, 'modulepreload')
			anyBundle = true
		}
		if (info.status !== 'active' || !info.hasClient || evaluatedFrom.has(info.id)) continue
		if (info.clientEntry) {
			prefetch(info.clientEntry, 'modulepreload')
			anyBundle = true
		}
		if (info.clientStyles) prefetch(info.clientStyles, 'preload')
	}
	// a failure is retried and reported by the load that awaits the registry
	if (anyBundle) ensureApiRegistry().catch(() => {})
}

function prefetch(href: string, rel: 'modulepreload' | 'preload') {
	if (prefetched.has(href)) return
	prefetched.add(href)
	const link = document.createElement('link')
	link.rel = rel
	// a stylesheet is fetched and parsed by syncStyles, and only a preload that matches fetch()'s defaults is reused
	if (rel === 'preload') {
		link.as = 'fetch'
		link.crossOrigin = 'anonymous'
	}
	link.href = href
	document.head.append(link)
}

// A packaged bundle's `slm/*` and react shims read the registry as they evaluate, so it is published before the
// first such import. It is imported lazily because it holds whole namespaces (all of lucide, zod and rxjs), which
// would otherwise ship unshaken on every page load.
let apiRegistry: Promise<void> | null = null
function ensureApiRegistry() {
	apiRegistry ??= import('@/systems/plugin-api-registry.client').then(
		(m) => m.setup(),
		(err: unknown) => {
			apiRegistry = null
			throw err
		},
	)
	return apiRegistry
}

async function loadManifest(info: PLG.RuntimeInfo) {
	try {
		await ensureApiRegistry()
		const mod = (await import(/* @vite-ignore */ info.manifestEntry!)) as { default: PLG.Manifest }
		Store.setState((s) => ({ ...s, manifests: { ...s.manifests, [info.id]: mod.default } }))
	} catch (err) {
		pluginLogger(info).error(err, 'loading its manifest failed')
	}
}

async function loadClient(info: PLG.RuntimeInfo) {
	try {
		if (info.clientEntry) await ensureApiRegistry()
		const mod = info.clientEntry
			? ((await import(/* @vite-ignore */ info.clientEntry)) as { default: ClientModule }).default
			: (await builtins.find((e) => e.manifest.id === info.id)?.client?.())?.default
		if (!mod) return
		mod.setup({ plugin: { id: info.id, manifest: Store.getState().manifests[info.id] ?? mod.manifest }, log: pluginLogger(info) })
		bumpVersion()
	} catch (err) {
		pluginLogger(info).error(err, 'client setup failed')
	}
}

// The page holds the old bundle and cannot let go of it, so the only honest fix is a reload. Asked
// for rather than taken: an admin may be halfway through a queue edit.
function promptReload(info: PLG.RuntimeInfo) {
	if (reloadPrompted.has(info.id)) return
	reloadPrompted.add(info.id)
	toast.warning(tr.text(PLUGINS_Msgs.clientUpdated(info.name)), {
		duration: Infinity,
		action: { label: tr.text(PLUGINS_Msgs.reload()), onClick: () => window.location.reload() },
	})
}
