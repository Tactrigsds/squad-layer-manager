import type * as Im from 'immer'
import React from 'react'

import * as LayerQueuePrt from '@/frame-partials/layer-queue.partial'
import type * as ListHostPrt from '@/frame-partials/list-host.partial'
import * as ServerSettingsPrt from '@/frame-partials/server-settings.partial'
import { frameManager } from '@/frames/frame-manager'
import * as GenVoteFrame from '@/frames/gen-vote.frame'
import * as RotationEditorFrame from '@/frames/rotation-editor.frame'
import * as SelectLayersFrame from '@/frames/select-layers.frame'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Lifecycle from '@/lib/lifecycle'
import * as MapUtils from '@/lib/map-utils'
import * as Obj from '@/lib/object-utils'
import * as ODSM from '@/lib/odsm'
import * as ReactRx from '@/lib/react-rxjs'
import * as RSel from '@/lib/reselect'
import * as Rx from '@/lib/rxjs'
import { assertNever } from '@/lib/type-guards'
import * as Zus from '@/lib/zustand'
import * as LL from '@/models/layer-list.models'
import type * as L from '@/models/layer.models'
import * as UP from '@/models/user-presence.models'
import type * as USR from '@/models/users.models'
import * as RPC from '@/orpc.client'
import * as ConfigClient from '@/systems/config.client'
import * as LayerDataClient from '@/systems/layer-data.client'
import * as SettingsClient from '@/systems/settings.client'
import * as SquadServerClient from '@/systems/squad-server.client'
import * as UsersClient from '@/systems/users.client'

// -------- Loader types --------
type ActivityLoaderConfig<Name extends string = string, Key = any, Data = any> = Lifecycle.LoaderConfig<
	Name,
	Key,
	Data,
	Store,
	UP.RootActivity
>
export type LoaderCacheEntry<Config extends ActivityLoaderConfig, Loaded extends boolean = boolean> = Lifecycle.LoaderCacheEntry<
	Config,
	Loaded
>
export type LoaderData<Config extends ActivityLoaderConfig> = Lifecycle.LoaderData<Config>
export type LoaderCacheKey<Config extends ActivityLoaderConfig> = Lifecycle.LoaderKey<Config>

// reads the currently-active squadServer frame from non-component code. Relies on the frame already being alive (set
// up by the servers/$serverId route loader), and peeks rather than taking a reference: this runs on every presence
// update.
function layerListOf(state: LayerQueuePrt.Store | undefined): LL.Item[] {
	return state ? LayerQueuePrt.Sel.layerList(state) : []
}

function getCurrentLayerList(host: LL.ListHost): LL.Item[] {
	switch (host.type) {
		case 'server': {
			const serverConfig = SettingsClient.getSettings()?.servers.find((s) => s.id === host.serverId)
			if (!SettingsClient.isServerUsable(serverConfig)) return []
			return layerListOf(frameManager.peekState(SquadServerFrame.frame, SquadServerFrame.createInput(serverConfig.id)))
		}
		case 'rotation':
			return layerListOf(frameManager.peekState(RotationEditorFrame.frame, RotationEditorFrame.createInput(host.rotationId)))
		case 'new-rotation':
			return layerListOf(frameManager.peekState(RotationEditorFrame.frame, RotationEditorFrame.createInput(null)))
		default:
			assertNever(host)
	}
}

// the frame holding the list a loader's activity is about, set up if it is not already
function ensureListHost(host: LL.ListHost): ListHostPrt.Key {
	switch (host.type) {
		case 'server':
			return frameManager.ensureSetup(SquadServerFrame.frame, SquadServerFrame.createInput(host.serverId))
		case 'rotation':
			return frameManager.ensureSetup(RotationEditorFrame.frame, RotationEditorFrame.createInput(host.rotationId))
		case 'new-rotation':
			return frameManager.ensureSetup(RotationEditorFrame.frame, RotationEditorFrame.createInput(null))
		default:
			assertNever(host)
	}
}

export type ConfiguredLoaders = typeof ACTIVITY_LOADER_CONFIGS
export type ConfiguredLoaderConfig = ConfiguredLoaders[number]

/** Discriminated union of all loaded activity states - narrows automatically on `name` check */
export type LoadedActivityState = Lifecycle.LoaderCacheEntryUnion<ConfiguredLoaders, true>

function createActivityLoaderConfig<Name extends string, Key extends object>(
	name: Name,
	match: (state: UP.RootActivity) => Key | undefined,
) {
	return <Data>(config: Lifecycle.LoaderConfigOptions<Key, Data, Store>) =>
		Lifecycle.createLoaderConfig<Name, Key, UP.RootActivity>(name, match)<Data, Store>(config)
}

export const ACTIVITY_LOADER_CONFIGS = [
	createActivityLoaderConfig('selectLayers', (s) => {
		const host = UP.activityListHost(s)
		const edit = UP.editingQueue(s)
		if (host && (edit?.code === 'ADDING_ITEM' || edit?.code === 'EDITING_ITEM')) return { host, ...edit }
		return undefined
	})({
		unloadOnLeave: true,
		// a preloaded frame re-queries the layer worker on every queue change until it is unloaded
		staleTime: 30_000,

		load(args) {
			const listHost = ensureListHost(args.key.host)
			let editedLayerId: L.LayerId | undefined
			if (args.key.code === 'EDITING_ITEM') {
				const layerList = layerListOf(frameManager.getState(listHost))
				const { item } = Obj.destrNullable(LL.findItemById(layerList, args.key.itemId))
				if (item) editedLayerId = item.layerId
			}
			const input = SelectLayersFrame.createInput({
				cursor: args.key.cursor,
				initialEditedLayerId: editedLayerId,
				listHost,
			})
			const frameKey = frameManager.ensureSetup(SelectLayersFrame.frame, input)
			return { selectLayersFrame: frameKey, activity: args.key }
		},
		onEnter(_args) {},
		onUnload(args) {
			if (args.data) void requestIdleCallback(() => frameManager.teardown(args.data!.selectLayersFrame))
		},
		checkShouldUnload(args) {
			if (args.key.cursor.type !== 'item-relative') return false
			const itemId = args.key.cursor.itemId
			return !LL.findItemById(getCurrentLayerList(args.key.host), itemId)
		},
	}),
	createActivityLoaderConfig('genVote', (s) => {
		const host = UP.activityListHost(s)
		const edit = UP.editingQueue(s)
		if (host && edit?.code === 'GENERATING_VOTE') return { host, ...edit }
		return undefined
	})({
		unloadOnLeave: true,
		// without it, a frame preloaded on hover and never opened lives for the life of the page, and keeps alive the
		// squadServer frame its input holds
		staleTime: 30_000,
		load(args) {
			const input = GenVoteFrame.createInput({ cursor: { type: 'start' }, server: ensureListHost(args.key.host) })
			const frameKey = frameManager.ensureSetup(GenVoteFrame.frame, input)
			return { genVoteFrame: frameKey, activity: args.key }
		},
		onUnload(args) {
			if (args.data) void requestIdleCallback(() => frameManager.teardown(args.data!.genVoteFrame))
		},
	}),
	createActivityLoaderConfig('addRotation', (s) => {
		const edit = UP.editingQueue(s)
		if (edit?.code === 'ADD_ROTATION') return edit
		return undefined
	})({
		unloadOnLeave: true,
		load(args) {
			return { activity: args.key }
		},
	}),
] as const

// -------- PresenceStore --------

export type Store = {
	userPresence: Map<bigint, UP.ClientPresence>

	hoveredActivityUserId: USR.UserId | null

	activityLoaderCache: LoaderCacheEntry<ConfiguredLoaderConfig>[]

	session: ODSM.Client.Session<UP.Op, UP.State>

	presence: UP.PresenceState
	editors: Set<USR.UserId>
	teamswapEditors: Set<USR.UserId>
	layerRequestEditors: Set<USR.UserId>
	// derived: resolved per-user presence (latest session wins per userId)
}

// assigned during createPresenceStore -- module-level so Actions.preloadActivity can reach it
let loaderCtx: Lifecycle.LoaderManagerContext<ConfiguredLoaderConfig, Store>

// the server opens with an 'init' update, so silence here is a genuine fault rather than an idle event feed
const [_usePresenceUpdate, presenceUpdate$] = ReactRx.bind<UP.PresenceUpdate>(
	'userPresence.presenceUpdate',
	RPC.observe('userPresence.watchUpdates', () => RPC.orpc.userPresence.watchUpdates.call(), {
		apply: Rx.tap((update) => handleIncomingPresenceUpdate(update)),
	}),
)

export const Store = createPresenceStore()

// console access for dev-instance verification of presence state
if (import.meta.env.DEV && typeof window !== 'undefined') (window as any).__upStore = Store

function createPresenceStore() {
	const store = Zus.createStore<Store>((set, get, store) => {
		loaderCtx = {
			configs: ACTIVITY_LOADER_CONFIGS,
			getCache: (draft: Im.Draft<Store>) => draft.activityLoaderCache as Lifecycle.LoaderCacheEntry<ConfiguredLoaderConfig>[],
			setCache: (draft: Im.Draft<Store>, cache: Lifecycle.LoaderCacheEntry<ConfiguredLoaderConfig>[]) => {
				draft.activityLoaderCache = cache
			},
			set: (updater: (state: Store) => Store) => set(updater),
			getCurrentState: () => get(),
		}

		store.subscribe((state, prev) => {
			const presence = state.session.localState.presence
			let toUpdate: Partial<Store> = {}
			if (presence !== state.presence) {
				toUpdate.presence = presence
				toUpdate.userPresence = UP.resolveUserPresence(presence)
				const config = ConfigClient.getConfig()
				if (config) {
					const wsClientId = config.wsClientId
					const prevClientActivityState = prev.presence.get(wsClientId)?.activityState ?? null
					const clientActivityState = presence.get(wsClientId)?.activityState ?? null
					// compare by value, not reference: a reconnect re-inits from a fresh server snapshot, so an
					// activityState preserved through a connection interruption comes back as a new (deep-equal)
					// object. Reference equality would spuriously re-fire loader events and reload the frames.
					if (!Obj.deepEqual(prevClientActivityState, clientActivityState)) {
						Lifecycle.dispatchLoaderEvents(loaderCtx, clientActivityState, prevClientActivityState, false)
					}
				}
				const editors = new Set<USR.UserId>()
				const teamswapEditors = new Set<USR.UserId>()
				const layerRequestEditors = new Set<USR.UserId>()
				for (const client of presence.values()) {
					const activity = client.activityState
					// the queue's editors; a rotation's are counted by Sel.listEditorUserIds
					if (UP.dashRoot(activity)?.editingQueue) editors.add(client.userId)
					if (UP.editingTeamswaps(activity)) teamswapEditors.add(client.userId)
					if (UP.editingLayerRequests(activity)) layerRequestEditors.add(client.userId)
				}
				if (!Obj.deepEqual(editors, state.editors)) {
					toUpdate.editors = editors
				}
				if (!Obj.deepEqual(teamswapEditors, state.teamswapEditors)) {
					toUpdate.teamswapEditors = teamswapEditors
				}
				if (!Obj.deepEqual(layerRequestEditors, state.layerRequestEditors)) {
					toUpdate.layerRequestEditors = layerRequestEditors
				}
			}

			if (!Obj.isEmpty(toUpdate)) {
				set(toUpdate)
			}

			Lifecycle.checkAndUnloadStaleEntries(loaderCtx, state)
		})

		const session = ODSM.Client.initSession<UP.Op, UP.State>(UP.initState())
		return {
			session,
			presence: session.localState.presence,
			editors: new Set(),
			teamswapEditors: new Set(),
			layerRequestEditors: new Set(),
			userPresence: new Map(),
			activityLoaderCache: [],

			hoveredActivityUserId: null,
		}
	})

	return store
}

function handleIncomingPresenceUpdate(update: UP.PresenceUpdate) {
	const prev = Store.getState().session
	// presence has no client-side side effects, so the onSideEffects hook is omitted
	const next = ODSM.Client.applyUpdate(prev, update, UP.reducer, {
		onDiverged: (phase, error) =>
			console.error(`${phase === 'op' ? 'incoming' : 'acked'} presence ops diverged from the server:`, error.data),
		onRejected: (reason) => {
			if (reason !== 'noop') console.error('presence ops rejected by the server:', reason)
		},
		onUnknownAcks: (opIds) => console.warn('received ack for unknown presence ops', opIds),
	})
	if (next !== prev) Store.setState({ session: next })
}

export namespace Actions {
	export function setHoveredActivityUserId(userId: USR.UserId, hovered: boolean) {
		if (!hovered) {
			if (userId !== Store.getState().hoveredActivityUserId) return
			Store.setState({ hoveredActivityUserId: null })
			return
		}
		Store.setState({ hoveredActivityUserId: userId })
	}

	export function dispatch(...newOps: UP.NewClientOp[]) {
		const userId = UsersClient.loggedInUserId
		const config = ConfigClient.getConfig()
		if (!config || !userId) return
		const ops: UP.ClientOp[] = []
		for (const newOp of newOps) {
			const op: UP.ClientOp = {
				...newOp,
				userId,
				clientId: config.wsClientId,
				time: Date.now(),
				opId: UP.createOpId(),
			} as UP.ClientOp
			ops.push(op)
		}
		const prev = Store.getState().session
		const res = ODSM.Client.processOutgoingOps(prev, ops, UP.reducer)
		if (res.rejected) {
			// batch is a no-op (or an op threw) against local state; drop it without sending
			const rejection = res.error.data as UP.Rejection
			if (rejection.code === 'op-error') console.error('presence op errored:', rejection.error)
			return
		}
		Store.setState({ session: res.session })
		void RPC.orpc.userPresence.dispatchOp.call(ops)
	}

	export function updateActivity(...updates: UP.ActivityUpdate[]) {
		dispatch(...updates.map((update): UP.NewClientOp => ({ code: 'update-activity', update })))
	}

	// enters or leaves an activity, doing nothing when this client is already in that state
	export function setActivityActive<P>(transitions: UP.ActivityTransitions<P>, active: boolean) {
		const config = ConfigClient.getConfig()
		const state = config ? Store.getState().presence.get(config.wsClientId)?.activityState : undefined
		const alreadyActive = !!transitions.match(state ?? null)
		if (active && !alreadyActive) updateActivity(transitions.create())
		if (!active && alreadyActive) updateActivity(transitions.destroy())
	}

	// remotely reset one of the current user's OTHER clients (clears its activity, marks it away). the
	// reducer enforces same-user ownership.
	export function resetClient(targetClientId: string) {
		dispatch({ code: 'reset-client', targetClientId })
	}

	// reset every one of the current user's clients except this one
	export function resetOtherClients() {
		const config = ConfigClient.getConfig()
		const userId = UsersClient.loggedInUserId
		if (!config || !userId) return
		const ops: UP.NewClientOp[] = []
		for (const [clientId, presence] of Store.getState().presence) {
			if (presence.userId !== userId || clientId === config.wsClientId) continue
			ops.push({ code: 'reset-client', targetClientId: clientId })
		}
		if (ops.length > 0) dispatch(...ops)
	}

	// Establishes (or corrects) the local client's dashboard presence so it reflects the panel they're
	// viewing. Idempotent: only dispatches when the dashboard or panel differs, so it never clobbers a
	// sub-activity (queue settings, player dialogue) when the panel is already correct. Used by the
	// dashboard route once the client is engaged (navigated in, or has interacted).
	export function ensureViewingPanel(serverId: string, panel: 'VIEWING_QUEUE' | 'VIEWING_TEAMS') {
		const config = ConfigClient.getConfig()
		if (!config) return
		const activity = Store.getState().presence.get(config.wsClientId)?.activityState ?? null
		const onDashboard = UP.Trans.onDashboard(serverId).match(activity)
		const currentPanel = UP.Trans.viewingQueue(serverId).match(activity)
			? 'VIEWING_QUEUE'
			: UP.Trans.viewingTeams(serverId).match(activity)
				? 'VIEWING_TEAMS'
				: null
		const updates: UP.ActivityUpdate[] = []
		if (!onDashboard) updates.push({ code: 'enter-server-dashboard', serverId })
		if (currentPanel !== panel) updates.push({ code: 'set-primary-panel', to: panel, serverId })
		if (updates.length > 0) updateActivity(...updates)
	}

	// Establishes the local client's presence on a filter page. Idempotent, so a re-render or a navigation
	// back to a filter already being edited doesn't clear the editing session.
	export function ensureOnFilter(filterId: string) {
		const config = ConfigClient.getConfig()
		if (!config) return
		const activity = Store.getState().presence.get(config.wsClientId)?.activityState ?? null
		if (UP.Trans.onFilter(filterId).match(activity)) return
		updateActivity({ code: 'enter-filter', filterId })
	}

	// Registers the local client as editing, so an edit made without pressing "Start Editing" still claims
	// an editing session. Idempotent, so they never clobber a sub-activity already in progress.
	export function ensureEditingQueue(serverId: string) {
		ensureEditing(UP.Trans.editingQueue(serverId))
	}

	export function ensureEditingList(host: LL.ListHost) {
		ensureEditing(UP.Trans.editingList(host))
	}

	export function ensureOnNewRotation() {
		const config = ConfigClient.getConfig()
		if (!config) return
		const activity = Store.getState().presence.get(config.wsClientId)?.activityState ?? null
		if (UP.Trans.onNewRotation.match(activity)) return
		updateActivity({ code: 'enter-new-rotation' })
	}

	export function ensureOnRotation(rotationId: string) {
		const config = ConfigClient.getConfig()
		if (!config) return
		const activity = Store.getState().presence.get(config.wsClientId)?.activityState ?? null
		if (UP.Trans.onRotation(rotationId).match(activity)) return
		updateActivity({ code: 'enter-rotation', rotationId })
	}

	// Holding an editing session is what keeps a filter's shared draft alive: once the last one goes away the
	// server discards it (see editingFilterAbandoned$).
	export function ensureEditingFilter(filterId: string) {
		ensureEditing(UP.Trans.editingFilter(filterId))
	}

	export function ensureEditingLayerRequests(serverId: string) {
		ensureEditing(UP.Trans.editingLayerRequests(serverId))
	}

	function ensureEditing(trans: UP.ActivityTransitions) {
		const config = ConfigClient.getConfig()
		if (!config) return
		const activity = Store.getState().presence.get(config.wsClientId)?.activityState ?? null
		if (trans.match(activity)) return
		updateActivity(trans.create())
	}

	// Wraps an async player-management flow: marks the given player dialogue active for presence, then
	// clears it once the flow settles (resolves, rejects, or is cancelled). Callers should still call
	// ensureViewingTeams() themselves before invoking, since not every flow needs it.
	export async function withPlayerDialogue<T>(dialog: UP.PlayerDialogueId, fn: () => Promise<T>): Promise<T> {
		updateActivity({ code: 'set-player-dialogue', dialog })
		try {
			return await fn()
		} finally {
			updateActivity({ code: 'clear-player-dialogue' })
		}
	}

	export function preloadActivity(update: UP.ActivityUpdate) {
		requestIdleCallback(() => {
			const config = ConfigClient.getConfig()
			if (!config) return
			const prev = Store.getState().presence.get(config.wsClientId)?.activityState ?? null
			const next = UP.applyActivityUpdate(prev, update)
			Lifecycle.dispatchLoaderEvents(loaderCtx, next, prev, true)
		})
	}
}

// -------- Hooks --------

export function useItemPresence(itemId: LL.ItemId) {
	const [presence, activityHovered] = Zus.useStore(
		Store,
		Zus.useDeep((state) => {
			let itemActivity: UP.ItemOwnedActivity | undefined
			const res = MapUtils.find(state.presence, (_, v) => {
				const edit = UP.editingQueue(v.activityState)
				if (!edit || !UP.isItemOwnedActivity(edit) || edit.itemId !== itemId) return false
				itemActivity = edit
				return true
			})
			if (!res || !itemActivity) return [undefined, undefined] as const
			const presence = { ...res[1], itemActivity }
			const hovered = state.hoveredActivityUserId === presence.userId
			return [presence, hovered] as const
		}),
	)

	const user = UsersClient.useUser(presence?.userId)

	if (!presence || !user) return [undefined, undefined, undefined] as const

	return [presence, user, activityHovered] as const
}
export namespace Sel {
	// locked for the local client: a lock we hold ourselves (e.g. via CONFIGURING_VOTE) shouldn't block our own editing
	export const isSllItemLocked = (itemId: string) => (state: Store) => {
		const lockedClientId = state.session.localState.itemLocks.get(itemId)
		if (!lockedClientId) return false
		const config = ConfigClient.getConfig()
		return !config || lockedClientId !== config.wsClientId
	}

	// config comes from ConfigClient.Store -- use with Zus.useStore(ConfigClient.Store, UPClient.Store, Sel.clientPresence)
	export function clientPresence(config: ReturnType<typeof ConfigClient.getConfig>, state: Store) {
		return config ? state.presence.get(config.wsClientId) : undefined
	}

	// clients (not users) whose activity the caller cares about, so each of a user's tabs/devices is listed separately
	export const matchingClientPresence = (matchActivity: UP.Resolver | undefined) => (state: Store) =>
		MapUtils.filter(state.presence, (_clientId, presence) => (matchActivity ? matchActivity(presence.activityState) : true))

	// the user's clients other than `exceptClientId` that hold an editing session, away or not, since an away
	// client's session still holds item locks and keeps shared drafts alive. Drives the "reset my other sessions" toast.
	export const editingOtherClientCount = (userId: USR.UserId | undefined, exceptClientId: string | undefined) => (state: Store) => {
		if (!userId) return 0
		let count = 0
		for (const [clientId, presence] of state.presence) {
			if (presence.userId !== userId || clientId === exceptClientId) continue
			if (UP.holdsEditingSession(presence.activityState)) count++
		}
		return count
	}

	// whether stopping the user's other clients' editing discards a draft that no one else is editing
	export const stoppingOtherClientsDiscardsDrafts =
		(userId: USR.UserId | undefined, exceptClientId: string | undefined) => (state: Store) => {
			if (!userId) return false
			const clientIds = new Set<string>()
			for (const [clientId, presence] of state.presence) {
				if (presence.userId === userId && clientId !== exceptClientId) clientIds.add(clientId)
			}
			return UP.endingSessionsDiscardsDrafts(state.presence, clientIds)
		}

	export const stoppingClientDiscardsDrafts = RSel.memoizeFactoryLru(
		(clientId: string) => (state: Store) => UP.endingSessionsDiscardsDrafts(state.presence, new Set([clientId])),
		32,
	)

	// clients (not users) holding an editing session on one of the server's shared drafts. The server discards
	// the draft once this reaches zero, so the last one out is who has to be warned before they leave.
	export const editingClientCount = (serverId: string, scope: 'queue' | 'layer-requests') => (state: Store) => {
		const trans = scope === 'queue' ? UP.Trans.editingQueue(serverId) : UP.Trans.editingLayerRequests(serverId)
		let count = 0
		for (const presence of state.presence.values()) {
			if (presence.activityState && trans.match(presence.activityState)) count++
		}
		return count
	}

	// the same count for a filter's shared draft
	export const filterEditingClientCount = (filterId: string) => (state: Store) => {
		const trans = UP.Trans.editingFilter(filterId)
		let count = 0
		for (const presence of state.presence.values()) {
			if (presence.activityState && trans.match(presence.activityState)) count++
		}
		return count
	}

	// the users holding an editing session on the given list, whichever client they hold it from
	export const listEditorUserIds = (host: LL.ListHost) => (state: Store) => {
		const trans = UP.Trans.editingList(host)
		const ids = new Set<USR.UserId>()
		for (const presence of state.presence.values()) {
			if (presence.activityState && trans.match(presence.activityState)) ids.add(presence.userId)
		}
		return ids
	}

	export const userPresence = (userId: USR.UserId) => (store: Store) => {
		if (!userId) return
		return store.userPresence.get(userId)
	}

	export const isEditing = (userId: USR.UserId) => (store: Store) => {
		return !!UP.editingQueue(userPresence(userId)(store)?.activityState)
	}

	export const hoveredActivityUserId = (state: Store) => state.hoveredActivityUserId

	export function loadedActivities(state: Store) {
		const loadedEntries = state.activityLoaderCache.filter((entry) => !!entry.data)
		return loadedEntries as unknown as LoadedActivityState[]
	}

	export function activityLoaded(state: Store) {
		return state.activityLoaderCache.some((entry) => entry.data !== undefined)
	}
}

export function useEditingQueueState(serverId: string) {
	return useActivityState(UP.Trans.editingQueue(serverId))
}

export function useEditingTeamswapsState(serverId: string) {
	return useActivityState(UP.Trans.editingTeamswaps(serverId))
}

export function useEditingLayerRequestsState(serverId: string) {
	return useActivityState(UP.Trans.editingLayerRequests(serverId))
}

export function useIsEditing() {
	const user = UsersClient.useLoggedInUser()
	return Zus.useStore(Store, (store) => (user ? Sel.isEditing(user.discordId)(store) : false))
}

// allows familiar useState binding to a presence activity
export function useActivityState<P>(opts: UP.ActivityTransitions<P>) {
	const { match: matchActivity, create: createActivity, destroy: removeActivity } = opts

	const createActivityRef = React.useRef(createActivity)
	const removeActivityRef = React.useRef(removeActivity)
	createActivityRef.current = createActivity
	removeActivityRef.current = removeActivity

	const predicate = Zus.useStore(
		Store,
		Zus.useDeep(
			React.useCallback(() => {
				const config = ConfigClient.getConfig()
				const state = (config ? Store.getState().presence.get(config?.wsClientId)?.activityState : undefined) ?? null
				return matchActivity(state)
			}, [matchActivity]),
		),
	)
	const setActive: React.Dispatch<React.SetStateAction<boolean>> = React.useCallback(
		(update) => {
			const config = ConfigClient.getConfig()
			const state = config ? Store.getState().presence.get(config?.wsClientId)?.activityState : undefined
			const alreadyActive = !!matchActivity(state ?? null)
			const newActive = typeof update === 'function' ? update(alreadyActive) : update
			Actions.setActivityActive(
				{ match: matchActivity, create: createActivityRef.current, destroy: removeActivityRef.current },
				newActive,
			)
		},
		[matchActivity],
	)
	return [!!predicate, setActive] as const
}

export function useActivityLoaderData<Loader extends ConfiguredLoaderConfig, O = LoaderCacheEntry<Loader>['data']>(opts: {
	loaderName: Loader['name']
	matchKey?: (predicate: LoaderCacheKey<Loader>) => boolean
	trace?: string
	select?: (data: LoaderCacheEntry<Loader> | undefined) => O
}) {
	const { loaderName, matchKey: matchPredicate = () => true, trace, select = (entry) => entry?.data } = opts
	return Zus.useStore(Store, (state) => {
		const loadedEntries = state.activityLoaderCache.filter((entry) => entry.name === loaderName && matchPredicate(entry.key as any))
		if (loadedEntries.length > 1) console.warn(`Multiple activities loaded for ${trace ?? loaderName}`)
		const entry = loadedEntries[0] as LoaderCacheEntry<Loader> | undefined
		return select(entry)
	}) as O
}

// -------- setup --------

export async function setup() {
	// the handler runs inside the watch (see the `apply` on presenceUpdate$); this subscription only keeps it hot
	presenceUpdate$.pipe(ReactRx.retryHot()).subscribe()

	// Presence after a websocket reconnect is re-established server-side: our new socket sends the id we
	// last held as `?prior=`, and the server reclaims that same wsClientId with its activity and locks
	// intact (see reclaimClientId in user-presence.server.ts). So there's nothing to replay from the client here.

	// the squad-server frame set up below applies queue ops, which parse layer ids against layer data
	const settingsModified$ = Rx.defer(() => LayerDataClient.setup()).pipe(
		Rx.switchMap(() =>
			Rx.combineLatest([
				Zus.toObservable(SquadServerClient.SelectedServerStore, true).pipe(Rx.map(([s]) => s.selectedServerId)),
				// see squad-server.client: toStream needs fireImmediately to carry the store's current value
				Zus.toStream(SettingsClient.PublicSettingsStore, undefined, { fireImmediately: true }),
			]).pipe(
				Rx.map(([serverId, settings]) => settings?.servers.find((s) => s.id === serverId)),
				Rx.distinctUntilChanged(),
				Rx.switchMap((serverConfig) => {
					// only track settings-modified for a usable server; otherwise there's no frame to read and no edits to flush
					if (!SettingsClient.isServerUsable(serverConfig)) return Rx.of(false)
					const key = frameManager.ensureSetup(SquadServerFrame.frame, SquadServerFrame.createInput(serverConfig.id))
					return Zus.toStream(Zus.resolveReadStore(key), undefined, { fireImmediately: true }).pipe(
						Rx.map(ServerSettingsPrt.Sel.modified),
						Rx.distinctUntilChanged(),
					)
				}),
			),
		),
	)
	const wsClientId$ = ConfigClient.fetchConfig().then((config) => config.wsClientId)
	settingsModified$.pipe(Rx.withLatestFrom(wsClientId$)).subscribe(([modified, wsClientId]) => {
		try {
			const currentActivity = Store.getState().presence.get(wsClientId)?.activityState
			const currentServerId = UP.activityServerId(currentActivity)
			const inChangingSettingsActivity = !!(currentServerId && UP.Trans.changingQueueSettings(currentServerId).match(currentActivity))
			if (!modified && inChangingSettingsActivity) {
				Actions.updateActivity({ code: 'clear-changing-queue-settings' })
			}
			if (modified) {
				Actions.updateActivity({ code: 'set-changing-queue-settings' })
			}
		} catch (error) {
			console.error('Error handling settings modification:', error)
		}
	})
}
