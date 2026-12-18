import * as ChatPrt from '@/frame-partials/chat.partial'
import * as HistoricalTeamsPrt from '@/frame-partials/historical-teams.partial'
import * as LayerQueuePrt from '@/frame-partials/layer-queue.partial'
import * as ListHostPrt from '@/frame-partials/list-host.partial'
import * as ServerSettingsPrt from '@/frame-partials/server-settings.partial'
import * as SRQPrt from '@/frame-partials/switch-requests.partial'
import * as TeamsPanelPrt from '@/frame-partials/teams-panel.partial'
import * as TeamswapsPrt from '@/frame-partials/teamswaps.partial'
import type * as FRM from '@/lib/frame'
import * as ODSM from '@/lib/odsm'
import * as ReactRx from '@/lib/react-rxjs'
import * as RSel from '@/lib/reselect'
import * as Rx from '@/lib/rxjs'
import * as Zus from '@/lib/zustand'
import * as F_Msgs from '@/messages/filter.messages'
import * as FPM from '@/models/filter-problems.models'
import type * as F from '@/models/filter.models'
import * as LQY from '@/models/layer-queries.models'
import type * as MH from '@/models/match-history.models'
import * as RRS from '@/models/repeat-rulesets.models'
import * as SETTINGS from '@/models/settings.models'
import * as SLL from '@/models/shared-layer-list.models'
import * as SM from '@/models/squad.models'
import * as TeamsPanelModels from '@/models/teams-panel.models'
import * as BattlemetricsClient from '@/systems/battlemetrics.client'
import type { FilterProblems } from '@/systems/filter-entity.server'
import * as LayerQueueClient from '@/systems/layer-queue.client'
import * as MatchHistoryClient from '@/systems/match-history.client'
import * as SettingsClient from '@/systems/settings.client'
import * as SquadServerClient from '@/systems/squad-server.client'
import * as SRQClient from '@/systems/switch-requests.client'
import * as VoteClient from '@/systems/vote.client'

import { frameManager } from './frame-manager'

export type Input = { serverId: string }

export type State = ChatPrt.Store &
	HistoricalTeamsPrt.Store &
	ServerSettingsPrt.Store &
	LayerQueuePrt.Store &
	ListHostPrt.Store &
	TeamswapsPrt.Store &
	SRQPrt.Store &
	TeamsPanelPrt.Store & {
		// the teams-panel player selection every bulk admin action reads from
		playerSelection: Record<SM.PlayerId, boolean>
		// reveals everything that is hidden by default because it can give an in-game advantage: the roster's role,
		// vehicle and K/W/D, and the live match's scoreline and tickets
		showSpoilers: boolean
		// whether showSpoilers was turned on by the current match reaching post-game rather than by the user
		spoilersShownAutomatically: boolean
		// the selection once it stops moving. drag-to-select writes playerSelection once per row the cursor crosses, and
		// consumers that do real work per change (the activity feed re-filters its whole event buffer) read this instead.
		settledSelectedPlayerIds: Set<SM.PlayerId>
	}
export type Types = {
	name: 'squadServer'
	key: FRM.RawInstanceKey<{ serverId: string }>
	input: Input
	state: State
}

export type Key = FRM.InstanceKey<Types>
export type KeyProp = FRM.KeyProp<Types>
export type Frame = FRM.Frame<Types>

export function createInput(serverId: string): Input {
	return { serverId }
}

export const frame = frameManager.createFrame<Types>({
	name: 'squadServer',
	createKey: (frameId, input) => ({ frameId, serverId: input.serverId }),
	setup(args) {
		ChatPrt.initChat(args)
		HistoricalTeamsPrt.initHistoricalTeams(args)
		ServerSettingsPrt.initServerSettings(args)
		LayerQueuePrt.initLayerQueue(args, { type: 'server', serverId: args.input.serverId })
		TeamswapsPrt.initTeamswaps(args)
		SRQPrt.initSwitchRequests(args)

		// keeps the read-only, per-server oRPC streams (serverInfo/serverRolling/layersStatus, vote state,
		// match history, unexpected-next-layer) hot for the lifetime of this frame instance
		SquadServerClient.watchServer(args.input.serverId, args.cleanup)
		VoteClient.watchServer(args.input.serverId, args.cleanup)
		MatchHistoryClient.watchServer(args.input.serverId, args.cleanup)
		LayerQueueClient.watchServer(args.input.serverId, args.cleanup)
		args.set({
			...ListHostPrt.INITIAL,
			listHost: { type: 'server', serverId: args.input.serverId },
			playerSelection: {},
			showSpoilers: false,
			spoilersShownAutomatically: false,
			settledSelectedPlayerIds: new Set<SM.PlayerId>(),
		})
		// after the set above: its sync reads playerSelection on the first update, and every init emits one
		TeamsPanelPrt.initTeamsPanel(args)

		args.cleanup.push(
			Zus.toObservable(args.key, true)
				.pipe(
					Rx.map(([state]) => state.playerSelection),
					Rx.distinctUntilChanged(),
					Rx.debounceTime(SELECTION_SETTLE_MS),
					Rx.map((selection) => toSelectedIds(selection)),
					// consumers key their caches on the emitted set's identity, so compare by contents: a drag that ends
					// where it started shouldn't invalidate anything
					Rx.distinctUntilChanged(sameSelection),
				)
				.subscribe((settledSelectedPlayerIds) => args.set({ settledSelectedPlayerIds })),
		)

		// Post-game scores are public, so spoilers show by themselves once each match ends. A reveal made that way is taken
		// back when the next match starts; one the user made stays.
		let lastMatchId: number | null = null
		let autoShownFor: number | null = null
		args.cleanup.push(
			MatchHistoryClient.currentMatch$(args.input.serverId)
				.pipe(ReactRx.retryHot())
				.subscribe((match) => {
					if (!match) return
					if (match.historyEntryId !== lastMatchId) {
						lastMatchId = match.historyEntryId
						if (args.get().spoilersShownAutomatically) args.set({ showSpoilers: false, spoilersShownAutomatically: false })
					}
					if (match.status === 'post-game' && autoShownFor !== match.historyEntryId) {
						autoShownFor = match.historyEntryId
						if (!args.get().showSpoilers) args.set({ showSpoilers: true, spoilersShownAutomatically: true })
					}
				}),
		)

		args.cleanup.push(
			LayerQueueClient.layerItemsState$(args.input.serverId)
				.pipe(ReactRx.retryHot())
				.subscribe((layerItemsState) => args.set({ layerItemsState })),
		)

		const state$ = Zus.toObservable(args.key, true)
		args.cleanup.push(
			Rx.combineLatest([
				state$.pipe(
					Rx.map(([state]) => state.settings.saved.queue.mainPool.repeatRulesetId),
					Rx.distinctUntilChanged(),
				),
				Zus.toStream(SettingsClient.PublicSettingsStore, SettingsClient.selectRepeatRulesets, { fireImmediately: true }),
			]).subscribe(([repeatRulesetId, rulesets]) => args.set({ repeatRules: [...RRS.rulesFor(rulesets, repeatRulesetId)] })),
		)
		ListHostPrt.initStatuses(args)
	},
})

// the frame's own keys, beside those of its partials
const FRAME_KEYS = ['playerSelection', 'showSpoilers', 'spoilersShownAutomatically', 'settledSelectedPlayerIds'] as const
export const Slice = Zus.slice<State>()(...FRAME_KEYS)
const SettingsSlice = Zus.slice<State>()('settings')
const RepeatRulesSlice = Zus.slice<State>()('repeatRules')
const ResetSlice = Zus.slice<State>()(...FRAME_KEYS, 'teamsPanel')
const ChatSlice = Zus.slice<State>()('chat')
const SelectionChatSlice = Zus.slice<State>()(...FRAME_KEYS, 'chat')
const QueueWarningsSlice = Zus.slice<State>()('layerItemStatuses', 'savedQueueWarnings', 'queue')
const ConfigProblemsSlice = Zus.slice<State>()('listHost', 'settings')
const QueueHeaderSlice = Zus.slice<State>()('queue', 'settings')

export namespace Sel {
	export const settings = SettingsSlice.select((s) => s.settings.saved)
	// with no server the fallback is the catalog rather than the schema defaults: a dialog opened outside a server
	// describes every layer that exists, not the ones a hypothetical vanilla server could load
	export const settingsOrDefault = SettingsSlice.selectOptional((s) => s?.settings.saved ?? SETTINGS.catalogSettings())

	const NO_RULES: readonly RRS.RepeatRuleConfig[] = []
	// with no server, no repeat rules apply
	export const repeatRulesOrNone = RepeatRulesSlice.selectOptional((s) => s?.repeatRules ?? NO_RULES)

	export const playerSelection = Slice.select((s) => s.playerSelection)
	// memoized on the selection object, which setSelection replaces wholesale, so the Set stays reference-stable
	export const selectedPlayerIds = Slice.createSelector([playerSelection], toSelectedIds)
	export const showSpoilers = Slice.select((s) => s.showSpoilers)
	export const settledSelectedPlayerIds = Slice.select((s) => s.settledSelectedPlayerIds)
	export const selectedPlayerCount = Slice.select((s) => selectedPlayerIds(s).size)
	export const hasSelection = Slice.select((s) => selectedPlayerCount(s) > 0)
	export const teamsPanelIsReset = ResetSlice.select((s) => TeamsPanelPrt.Sel.isReset(s) && !hasSelection(s))

	// mirrors the server's admin-target rule so the warn boxes can default their "notify admins" toggle to match
	export function allTargetsAreAdmins(targets: Iterable<SM.PlayerId>) {
		return ChatSlice.select((s) => targetsAreAdmins(targets, ChatPrt.Sel.chatState(s).players))
	}

	export const selectionIsAllAdmins = SelectionChatSlice.createSelector(
		[selectedPlayerIds, (s) => ChatPrt.Sel.chatState(s).players],
		targetsAreAdmins,
	)

	// The warnings this edit session is answerable for: repeat-rule violations and pool-filter warnings on items it
	// touched, plus repeat violations its deletions and moves created between items it did not (see
	// LQY.filterEditInducedWarnings). Warnings the saved queue already carried on layers nobody touched are the
	// responsibility of whoever saved them, so they are left out.
	//
	// Null means "nothing to warn about", which is also what an unloaded status set reports, so callers that must not
	// skip a warning wait for current statuses first (see awaitCurrentStatuses).
	export const queueWarnings = RSel.memoizeFactory((userDiscordId: bigint | undefined) =>
		QueueWarningsSlice.createDeepSelector(
			[
				(s) => s.layerItemStatuses?.warns,
				(s) => s.savedQueueWarnings,
				(s) => LayerQueuePrt.Sel.layerList(s),
				(s) => LayerQueuePrt.Sel.mutations(s),
				(s) => LayerQueuePrt.Sel.isModified(s),
				(s) => s.queue.rbSession,
			],
			(warns, savedWarns, list, mutations, isModified, rbSession): LQY.QueueWarning[] | null => {
				if (!warns || warns.length === 0 || !userDiscordId) return null
				if (!isModified || !SLL.hasUserMutations(ODSM.Client.localOps(rbSession), rbSession.localState, userDiscordId)) return null
				const induced = LQY.filterEditInducedWarnings(warns, savedWarns, list, mutations)
				return induced.length > 0 ? induced : null
			},
		),
	)

	const NO_ERRORS: F.NodeValidationError[] = []
	// the filters of this server's configuration that cannot be applied, each with what the configuration uses it for
	export const configProblemRows = ConfigProblemsSlice.createSelector(
		[
			(_s, problems: FilterProblems) => problems.filters,
			(s, problems: FilterProblems) => problems.installedMods[s.listHost.type === 'server' ? s.listHost.serverId : ''] ?? NO_ERRORS,
			(s) => s.settings.saved.queue.mainPool,
		],
		FPM.configProblemRows,
	)

	export const configProblemsTitle = ConfigProblemsSlice.createSelector([configProblemRows], (rows) => {
		const filterCount = rows.filter((row) => row.filterId !== null).length
		return filterCount > 0 ? F_Msgs.configProblemsTitle(filterCount) : F_Msgs.installedModsProblemsTitle()
	})

	// the counts and limits the queue header reads
	export const queueHeader = QueueHeaderSlice.createDeepSelector(
		[(s) => LayerQueuePrt.Sel.layerList(s), (s) => LayerQueuePrt.Sel.mutations(s), (s) => LayerQueuePrt.Sel.isModified(s), settings],
		(list, mutations, isModified, settings) => ({
			isModified,
			mutations,
			queueLength: list.length,
			maxQueueSize: settings.queue.maxQueueSize,
		}),
	)
}

// ---------------------------- player selection ----------------------------

const SELECTION_SETTLE_MS = 200

function toSelectedIds(selection: Record<SM.PlayerId, boolean>): Set<SM.PlayerId> {
	return new Set(Object.keys(selection).filter((id) => selection[id]))
}

function targetsAreAdmins(targets: Iterable<SM.PlayerId>, roster: ReadonlyMap<SM.PlayerId, SM.Player>): boolean {
	let any = false
	for (const target of targets) {
		any = true
		if (!roster.get(target)?.isAdmin) return false
	}
	return any
}

function sameSelection(a: Set<SM.PlayerId>, b: Set<SM.PlayerId>): boolean {
	if (a === b) return true
	if (a.size !== b.size) return false
	for (const id of a) {
		if (!b.has(id)) return false
	}
	return true
}

// Player ids currently on screen (after search/filters) in the teams-panel tables, per frame instance and then per
// table, so each team/combined table publishes its own displayed rows independently. Selection-adding actions
// intersect against the union so "select all X" only ever draws on what's currently visible. Kept out of the frame
// state because only actions read it, and a write there would re-run every subscriber of the frame.
const visiblePlayersByTable = new WeakMap<object, Map<string, SM.PlayerId[]>>()

// null means no table has registered visible rows, so callers should not constrain to visibility
function visiblePlayerSet(stores: KeyProp): Set<SM.PlayerId> | null {
	const byTable = visiblePlayersByTable.get(Zus.resolveReadStore(stores.squadServer!))
	if (!byTable?.size) return null
	const set = new Set<SM.PlayerId>()
	for (const ids of byTable.values()) {
		for (const id of ids) set.add(id)
	}
	return set
}

export namespace Actions {
	function store(stores: KeyProp) {
		return Zus.resolveStore<State>(stores.squadServer!)
	}

	export function setShowSpoilers(stores: KeyProp, showSpoilers: boolean) {
		store(stores).setState({ showSpoilers, spoilersShownAutomatically: false })
	}

	export function setSelection(
		stores: KeyProp,
		updater: Record<SM.PlayerId, boolean> | ((old: Record<SM.PlayerId, boolean>) => Record<SM.PlayerId, boolean>),
	) {
		const s = store(stores)
		const next = typeof updater === 'function' ? updater(s.getState().playerSelection) : updater
		s.setState({ playerSelection: next })
	}

	// additive: merges into the existing selection rather than replacing it. Only ever draws on rows
	// currently visible in the teams panel, so "select all X" respects the active search/filters.
	export function selectPlayers(stores: KeyProp, playerIds: SM.PlayerId[]) {
		const s = store(stores)
		const visible = visiblePlayerSet(stores)
		const constrained = visible ? playerIds.filter((id) => visible.has(id)) : playerIds
		s.setState((state) => ({
			playerSelection: { ...state.playerSelection, ...Object.fromEntries(constrained.map((id) => [id, true])) },
		}))
	}

	// Selecting from somewhere that is not the teams panel -- the stats breakdown naming the players behind a bar.
	// Deliberately not constrained to the panel's visible rows the way selectPlayers is: the caller is naming
	// players by hand, and it is usually changing the panel's filters in the same gesture, so the rows it would be
	// constrained to are the ones from before the click.
	export function selectPlayerIds(stores: KeyProp, playerIds: SM.PlayerId[]) {
		store(stores).setState((state) => ({
			playerSelection: { ...state.playerSelection, ...Object.fromEntries(playerIds.map((id) => [id, true])) },
		}))
	}

	// Enter in the teams-panel search box adds every match to the selection. Takes the query rather than reading it
	// off the panel state, which the search input only writes debounced.
	export function selectSearchMatches(stores: KeyProp, searchQuery: string) {
		if (!searchQuery.trim()) return
		const players = ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
		const matched = TeamsPanelPrt.matchPlayersBySearch(players, searchQuery)
		selectPlayers(
			stores,
			players.filter((_, i) => matched.has(i)).map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	// the teams panel's reset button: the filters and sorting are the partial's, the selection is the frame's
	export function resetTeamsPanel(stores: KeyProp) {
		TeamsPanelPrt.Actions.reset({ teamsPanel: stores.squadServer! })
		clearSelection(stores)
	}

	export function clearSelection(stores: KeyProp) {
		setSelection(stores, {})
	}

	export function selectSquad(stores: KeyProp, playerId: SM.PlayerId) {
		const players = ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
		const player = SM.PlayerIds.find(players, (p) => p.ids, playerId)
		if (!player?.squadId || !player.teamId) return
		const squadIds = players
			.filter((p) => p.squadId === player.squadId && p.teamId === player.teamId)
			.map((p) => SM.PlayerIds.getPlayerId(p.ids))
		selectPlayers(stores, squadIds)
	}

	// teamId (raw): when given, only players on that team are selected
	export function selectAllAdmins(stores: KeyProp, teamId?: SM.TeamId) {
		const players = ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
		selectPlayers(
			stores,
			players.filter((p) => p.isAdmin && (teamId == null || p.teamId === teamId)).map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	export function selectAllInAdminCam(stores: KeyProp, teamId?: SM.TeamId) {
		const chatState = ChatPrt.Sel.chatState(Zus.getState(stores.squadServer!))
		selectPlayers(
			stores,
			ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
				.filter((p) => chatState.adminCamPlayerIds.includes(SM.PlayerIds.getPlayerId(p.ids)) && (teamId == null || p.teamId === teamId))
				.map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	export function selectAllSwitchRequesters(stores: KeyProp, teamId?: SM.TeamId) {
		selectPlayers(stores, SRQClient.switchRequesterIds(Zus.getState(stores.squadServer!), teamId))
	}

	// `roleName` as SM.toDedupedRoleName gives it, so one selection spans the role's variants and factions
	export function selectAllWithRole(stores: KeyProp, roleName: string, teamId?: SM.TeamId) {
		const players = ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
		selectPlayers(
			stores,
			players
				.filter((p) => SM.toDedupedRoleName(p.role) === roleName && (teamId == null || p.teamId === teamId))
				.map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	export function selectAllSquadLeaders(stores: KeyProp, teamId?: SM.TeamId) {
		const players = ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
		selectPlayers(
			stores,
			players.filter((p) => p.isLeader && (teamId == null || p.teamId === teamId)).map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	export function selectAllTeamPlayers(stores: KeyProp, teamId?: SM.TeamId) {
		const players = ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
		selectPlayers(
			stores,
			players.filter((p) => (teamId == null ? p.teamId !== null : p.teamId === teamId)).map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	export function selectGroup(stores: KeyProp, group: string, teamId?: SM.TeamId) {
		const enriched = getEnrichedPlayers(stores)
		selectPlayers(
			stores,
			enriched.filter((p) => p.group === group && (teamId == null || p.teamId === teamId)).map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	export function selectParty(stores: KeyProp, partyId: string, teamId?: SM.TeamId) {
		const players = ChatPrt.Sel.players(Zus.getState(stores.squadServer!))
		selectPlayers(
			stores,
			players
				.filter((p) => p.partyId === partyId && (teamId == null || p.teamId === teamId))
				.map((p) => SM.PlayerIds.getPlayerId(p.ids)),
		)
	}

	// teamId (raw): when given, only that team's players flip selected <-> unselected and the rest of
	// the selection is preserved; without it every on-team player flips and stale entries are dropped
	export function invertSelection(stores: KeyProp, teamId?: SM.TeamId) {
		const s = store(stores)
		const state = s.getState()
		const players = ChatPrt.Sel.players(state)
		const current = state.playerSelection
		const visible = visiblePlayerSet(stores)
		// without a teamId every on-team player flips and stale entries are dropped; but hidden players
		// must keep their current selection, so seed from `current` and only overwrite visible rows
		const next: Record<SM.PlayerId, boolean> = teamId == null && visible == null ? {} : { ...current }
		for (const player of players) {
			if (player.teamId === null || (teamId != null && player.teamId !== teamId)) continue
			const playerId = SM.PlayerIds.getPlayerId(player.ids)
			if (visible && !visible.has(playerId)) continue
			if (current[playerId]) delete next[playerId]
			else next[playerId] = true
		}
		s.setState({ playerSelection: next })
	}

	export function setVisiblePlayers(stores: KeyProp, tableKey: string, playerIds: SM.PlayerId[]) {
		const frameStore = Zus.resolveReadStore(stores.squadServer!)
		let byTable = visiblePlayersByTable.get(frameStore)
		if (!byTable) visiblePlayersByTable.set(frameStore, (byTable = new Map()))
		byTable.set(tableKey, playerIds)
	}

	export function clearVisiblePlayers(stores: KeyProp, tableKey: string) {
		visiblePlayersByTable.get(Zus.resolveReadStore(stores.squadServer!))?.delete(tableKey)
	}

	function getEnrichedPlayers(stores: KeyProp): TeamsPanelModels.EnrichedPlayer[] {
		const serverId = stores.squadServer!.serverId
		const frameState = Zus.getState(stores.squadServer!)
		const currentMatch = MatchHistoryClient.currentMatch$(serverId).getValue() as MH.MatchDetails
		const bmData = BattlemetricsClient.playerBmData$.getValue()
		const bmStore = BattlemetricsClient.Store.getState()
		const settings = SettingsClient.PublicSettingsStore.getState()
		return TeamsPanelModels.Sel.allEnrichedPlayers(frameState, currentMatch, bmData, bmStore, settings)
	}
}
