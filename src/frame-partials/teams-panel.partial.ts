import type { OnChangeFn, SortingState, Updater } from '@tanstack/react-table'

import * as ChatPrt from '@/frame-partials/chat.partial'
import type * as FRM from '@/lib/frame'
import * as RSel from '@/lib/reselect'
import * as Str from '@/lib/string-utils'
import { assertNever } from '@/lib/type-guards'
import * as Zus from '@/lib/zustand'
import type * as BM from '@/models/battlemetrics.models'
import * as CHAT from '@/models/chat.models'
import * as MH from '@/models/match-history.models'
import * as SM from '@/models/squad.models'
import * as TeamsPanelModels from '@/models/teams-panel.models'
import type * as ClientOnlySettings from '@/systems/client-only-settings.client'
import type { PublicSettings } from '@/systems/settings.server'

// A/B are the two per-team tables; 'combined' is the single table the panel falls back to when those are too cramped,
// and the phone layout. Squad filters are per-table because a squad id only means something within one team's roster.
export type SquadFilterTarget = MH.NormedTeamId | 'combined'
export type FilterColumn = 'role' | 'group' | 'squad'
// sorting either per-team table sorts both, so A and B share the 'teams' entry
export type SortingTarget = 'teams' | 'combined'

export const FILTER_ALL = '__all__'
// sentinel filter value matching players with no group ("Other") or no squad ("Unassigned")
export const FILTER_NONE = '__none__'

export const DEFAULT_TEAM_SORTING: SortingState = [{ id: 'squad', desc: false }]
export const DEFAULT_COMBINED_SORTING: SortingState = [
	{ id: 'faction', desc: false },
	{ id: 'squad', desc: false },
]

// Sorts players, or squads by their players' summed stats, by the metric in TeamsPanel.statsMetric. The squad entry
// keeps each squad's players in role order.
export function statsSorting(scope: CHAT.StatsSortScope, desc: boolean): SortingState {
	switch (scope) {
		case 'players':
			return [{ id: 'stats', desc }]
		case 'squads':
			return [
				{ id: 'squadStats', desc },
				{ id: 'squad', desc: false },
			]
		default:
			assertNever(scope)
	}
}

// sorts that would leak combat stats while spoilers are hidden
const SPOILER_SORT_IDS = ['stats', 'squadStats']

export type TeamsPanel = {
	searchQuery: string
	showSelected: boolean
	adminsOnly: boolean
	// role and group are deliberately shared across the tables so a filter set on one applies to both
	roleFilter: string | null
	groupFilter: string | null
	squadFilters: Record<SquadFilterTarget, string | null>
	sorting: Record<SortingTarget, SortingState>
	// what the 'stats' and 'squadStats' sorts compare
	statsMetric: Record<SortingTarget, CHAT.StatMetric>
	// the phone list shows one side or both; a tap on its team button cycles through the three
	phoneTeam: 'both' | MH.NormedTeamId
	// squad rows fold their players away: the button sets the base for every squad, a tap on one row overrides it
	// for that squad (keyed by squadGroupKey) until the base changes again
	squadsCollapsed: boolean
	squadCollapseOverrides: Record<string, boolean>
	// whether each team gets its own table rather than sharing the combined one. See Actions.reportTeamTableFit.
	splitTables: boolean
	// px. The narrowest each team's table can get without squeezing a column below its minimum, as last measured.
	teamTableMinWidths: Record<MH.NormedTeamId, number | null>
}

export type Store = { teamsPanel: TeamsPanel }

// read off the enclosing frame: the panel's filters compose with the roster and with the shared player selection
export type Deps = ChatPrt.Store & { playerSelection: Record<SM.PlayerId, boolean>; showSpoilers: boolean }

export type Key = FRM.InstanceKeyOfState<Store & Deps>
export type KeyProp = { teamsPanel: Key }

export type Args = FRM.SetupArgs<{ serverId: string }, Store, Store & Deps>

// Must be initialized after the frame sets `playerSelection`: the sync below reads it on the very first update,
// and every partial's own init emits one.
export function initTeamsPanel(args: Args) {
	const set = Zus.toPartialSetter(args.set, 'teamsPanel')

	set({
		searchQuery: '',
		showSelected: false,
		adminsOnly: false,
		roleFilter: null,
		groupFilter: null,
		squadFilters: { A: null, B: null, combined: null },
		sorting: { teams: DEFAULT_TEAM_SORTING, combined: DEFAULT_COMBINED_SORTING },
		statsMetric: { teams: 'kills', combined: 'kills' },
		phoneTeam: 'both',
		squadsCollapsed: false,
		squadCollapseOverrides: {},
		splitTables: true,
		teamTableMinWidths: { A: null, B: null },
	} satisfies TeamsPanel)

	args.cleanup.push(
		args.update$.subscribe(([state, prev]) => {
			// the toggle is disabled while nothing is selected, so an emptied selection has to switch it back off or the
			// tables would keep filtering to a selection the user can no longer see
			if (state.teamsPanel.showSelected && !hasSelection(state)) set({ showSelected: false })
			// the chat feed's ADMIN filter turns the roster filter on with it, and never back off: the two are one
			// intent on the way in, but clearing one is not a request to clear the other. Only the transition
			// matters: this state lives on the frame now, so there is no remount to catch up on the way a mount
			// effect had to.
			if (ChatPrt.Sel.secondaryFilterState(state) === 'ADMIN' && ChatPrt.Sel.secondaryFilterState(prev) !== 'ADMIN') {
				set({ adminsOnly: true })
			}
		}),
	)
}

function sortingEquals(a: SortingState, b: SortingState) {
	return a.length === b.length && a.every((s, i) => s.id === b[i].id && s.desc === b[i].desc)
}

// a player outside the selection has no entry, which the record's type does not say
function isSelected(selection: Record<SM.PlayerId, boolean>, playerId: SM.PlayerId) {
	return (selection[playerId] as boolean | undefined) ?? false
}

function hasSelection(state: Deps) {
	for (const id in state.playerSelection) {
		if (state.playerSelection[id]) return true
	}
	return false
}

// Player search: incremental/substring match on usernames, strict (exact whole-value) match on every
// other identifier (steam/eos/epic/playerController). Returns the set of matched indices in `players`.
export function matchPlayersBySearch<T extends { ids: SM.PlayerIds.Type }>(players: T[], searchQuery: string): Set<number> {
	const names = players.map((p) => p.ids.usernameNoTag ?? p.ids.username ?? '')
	const matched = new Set(Str.simpleStringMatch(names, searchQuery))
	if (searchQuery.trim()) {
		for (let i = 0; i < players.length; i++) {
			if (!matched.has(i) && SM.PlayerIds.matchesStrictSearch(players[i].ids, searchQuery)) matched.add(i)
		}
	}
	return matched
}

// displayIndex is the team's left-to-right position, so the faction column sorts into the same order the
// teams are laid out in (see MH.getDisplayedTeamOrder)
export type CombinedPlayer = TeamsPanelModels.EnrichedPlayer & { normedTeam: MH.NormedTeamId; displayIndex: number }

export type SquadWithTeam = { squad: SM.UniqueSquad; normedTeam: MH.NormedTeamId }

// identifies a squad-group header row, and the entry holding that squad's real size in Sel.squadSizes
export function squadGroupKey(normedTeam: MH.NormedTeamId, squadId: number | null) {
	return `${normedTeam}:${squadId ?? 'unassigned'}`
}

// reused per enriched player for the same reason as the enrichment itself (see TeamsPanelModels)
const toCombinedPlayer = RSel.memoizeEach(
	(player: TeamsPanelModels.EnrichedPlayer, normedTeam: MH.NormedTeamId, displayIndex: number): CombinedPlayer => ({
		...player,
		normedTeam,
		displayIndex,
	}),
)
const toSquadWithTeam = RSel.memoizeEach((squad: SM.UniqueSquad, normedTeam: MH.NormedTeamId): SquadWithTeam => ({ squad, normedTeam }))

function digits(n: number) {
	return String(n).length
}

// enough for anything reading the raw roster rather than the enriched players
type RosterInputs = [store: Store & Deps, currentMatch: MH.MatchDetails | undefined]

type Inputs = [
	store: Store & Deps,
	currentMatch: MH.MatchDetails | undefined,
	bmData: BM.PublicPlayerBmData,
	bmStore: BM.StoreState,
	settings: PublicSettings | undefined,
]

// the combined table lays both teams out in one list, so it additionally needs the displayed team order
type CombinedInputs = [...Inputs, clientSettings: ClientOnlySettings.ClientOnlySettingsStore]

const teamOrder = (...[, currentMatch, , , , clientSettings]: CombinedInputs) =>
	MH.getDisplayedTeamOrder(currentMatch?.ordinal ?? 0, clientSettings.displayTeamsNormalized)

const enrichedForTeam =
	(teamId: MH.NormedTeamId) =>
	(...[store, currentMatch, bmData, bmStore, settings]: CombinedInputs) =>
		TeamsPanelModels.Sel.playersForTeam(teamId)(store, currentMatch, bmData, bmStore, settings)

const matchesTeamSquadFilter = (player: TeamsPanelModels.EnrichedPlayer, squadFilter: string) =>
	squadFilter === FILTER_NONE ? player.squadId === null : player.squadId === Number(squadFilter)

const matchesCombinedSquadFilter = (player: CombinedPlayer, squadFilter: string) =>
	squadFilter === FILTER_NONE ? player.squadId === null : squadFilter === `${player.normedTeam}:${player.squadId}`

function applyFilters<T extends TeamsPanelModels.EnrichedPlayer>(
	players: T[],
	query: string,
	role: string | null,
	group: string | null,
	squad: string | null,
	adminsOnly: boolean,
	matchesSquadFilter: (player: T, squadFilter: string) => boolean,
): T[] {
	let result = players
	if (query.trim()) {
		const matched = matchPlayersBySearch(players, query)
		result = players.filter((_, i) => matched.has(i))
	}
	if (role !== null) result = result.filter((p) => p.roleName === role)
	if (group !== null) result = result.filter((p) => (group === FILTER_NONE ? p.group == null : p.group === group))
	if (squad !== null) result = result.filter((p) => matchesSquadFilter(p, squad))
	if (adminsOnly) result = result.filter((p) => p.isAdmin)
	return result
}

function applyShowSelected<T extends TeamsPanelModels.EnrichedPlayer>(
	players: T[],
	showSelected: boolean,
	selection: Record<SM.PlayerId, boolean>,
): T[] {
	return showSelected ? players.filter((p) => selection[SM.PlayerIds.getPlayerId(p.ids)]) : players
}

export const Slice = Zus.slice<Store>()('teamsPanel')
const PanelSlice = Zus.slice<Store & Deps>()('teamsPanel', 'chat', 'playerSelection', 'showSpoilers')

export namespace Sel {
	export const searchQuery = Slice.select((store) => store.teamsPanel.searchQuery)
	export const showSelected = Slice.select((store) => store.teamsPanel.showSelected)
	export const adminsOnly = Slice.select((store) => store.teamsPanel.adminsOnly)
	export const phoneTeam = Slice.select((store) => store.teamsPanel.phoneTeam)
	export const squadsCollapsed = Slice.select((store) => store.teamsPanel.squadsCollapsed)
	export const splitTables = Slice.select((store) => store.teamsPanel.splitTables)
	export const roleFilter = Slice.select((store) => store.teamsPanel.roleFilter)
	export const groupFilter = Slice.select((store) => store.teamsPanel.groupFilter)

	export const squadCollapse = PanelSlice.createSelector(
		[squadsCollapsed, (store: Store) => store.teamsPanel.squadCollapseOverrides],
		(base, overrides) => ({ base, overrides }),
	)
	export function isSquadCollapsed(collapse: { base: boolean; overrides: Record<string, boolean> }, key: string) {
		return collapse.overrides[key] ?? collapse.base
	}
	export function squadFilter(target: SquadFilterTarget) {
		return Slice.select((store) => store.teamsPanel.squadFilters[target])
	}
	// The sort in effect. A sort by combat stats gives way to the default while spoilers are hidden, since the row
	// order alone would give the stats away. The stored sort is kept, so showing spoilers again restores it.
	export const sorting = RSel.memoizeFactory((target: SortingTarget) =>
		PanelSlice.createSelector(
			[(store: Store) => store.teamsPanel.sorting[target], (store: Pick<Deps, 'showSpoilers'>) => store.showSpoilers],
			(sort, showSpoilers) =>
				showSpoilers || !sort.some((s) => SPOILER_SORT_IDS.includes(s.id))
					? sort
					: target === 'teams'
						? DEFAULT_TEAM_SORTING
						: DEFAULT_COMBINED_SORTING,
		),
	)

	export function statsMetric(target: SortingTarget) {
		return Slice.select((store) => store.teamsPanel.statsMetric[target])
	}

	// squad-separator rows are only coherent while the sort keeps same-squad rows contiguous
	export function squadGroupsEnabled(target: SortingTarget) {
		return PanelSlice.select((store) => {
			const sort = sorting(target)(store)
			if (sort[0]?.id === 'squadStats') return true
			return target === 'teams' ? sort[0]?.id === 'squad' : sort[0]?.id === 'faction' && sort[1]?.id === 'squad'
		})
	}

	// whether everything Actions.reset clears is already at its initial value
	export const isReset = Slice.select((store) => {
		const p = store.teamsPanel
		return (
			p.searchQuery === '' &&
			!p.adminsOnly &&
			p.roleFilter === null &&
			p.groupFilter === null &&
			p.squadFilters.A === null &&
			p.squadFilters.B === null &&
			p.squadFilters.combined === null &&
			sortingEquals(p.sorting.teams, DEFAULT_TEAM_SORTING) &&
			sortingEquals(p.sorting.combined, DEFAULT_COMBINED_SORTING)
		)
	})

	// the column-header filter values as one stable object, so a table reads them in a single subscription
	export const columnFilters = RSel.memoizeFactory((target: SquadFilterTarget) =>
		PanelSlice.createSelector([roleFilter, groupFilter, squadFilter(target)], (role, group, squad) => ({ role, group, squad })),
	)

	// what the panel header reads, likewise as one subscription
	export const headerState = PanelSlice.createSelector(
		[showSelected, adminsOnly, (store: Store & Pick<Deps, 'showSpoilers'>) => store.showSpoilers, roleFilter],
		(showSelected, adminsOnly, showSpoilers, roleFilter) => ({ showSelected, adminsOnly, showSpoilers, roleFilter }),
	)

	// filter options are drawn from both teams so the shared role/group filters offer every value. Deep, because
	// the roster changes on every kill and the group colors and table meta built from these must not.
	export const availableRoles = PanelSlice.createListSelector(
		[(...args: Inputs) => TeamsPanelModels.Sel.allEnrichedPlayers(...args)],
		(players) => [...new Set(players.map((p) => p.roleName).filter((r) => r !== ''))].sort(),
	)
	export const availableGroups = PanelSlice.createListSelector(
		[(...args: Inputs) => TeamsPanelModels.Sel.allEnrichedPlayers(...args)],
		(players) => [...new Set(players.map((p) => p.group).filter((g): g is string => g != null))].sort(),
	)

	export const filterOptions = PanelSlice.createSelector([availableRoles, availableGroups], (roles, groups) => ({ roles, groups }))

	// squad creator eos ids resolved to display names, for the squad group-header rows. Both variants share one map:
	// a squad's creator is always on its own team, so the extra entries are never looked up.
	export const playerNamesById = PanelSlice.createDeepSelector(
		[ChatPrt.Sel.players],
		(players) => new Map(players.map((p) => [SM.PlayerIds.getPlayerId(p.ids), p.ids.usernameNoTag ?? p.ids.username ?? ''])),
	)

	// Squad sizes off the unfiltered roster: counting the rows a squad-group header covers would report what the
	// active filters left of the squad rather than the squad.
	export const squadSizes = PanelSlice.createSelector(
		[
			(...[store, currentMatch]: RosterInputs) => ChatPrt.Sel.playersForTeam('A')(store, currentMatch),
			(...[store, currentMatch]: RosterInputs) => ChatPrt.Sel.playersForTeam('B')(store, currentMatch),
		],
		(playersA, playersB) => {
			const sizes = new Map<string, number>()
			for (const [normedTeam, players] of [
				['A', playersA],
				['B', playersB],
			] as const) {
				for (const player of players) {
					const key = squadGroupKey(normedTeam, player.squadId)
					sizes.set(key, (sizes.get(key) ?? 0) + 1)
				}
			}
			return sizes
		},
	)

	// Each squad's summed K/W/D, by squadGroupKey, off its current members on the unfiltered roster. Players who left
	// the squad take their stats with them. Squadless players have no entry.
	export const squadScores = PanelSlice.createSelector(
		[
			(...[store, currentMatch]: RosterInputs) => ChatPrt.Sel.playersForTeam('A')(store, currentMatch),
			(...[store, currentMatch]: RosterInputs) => ChatPrt.Sel.playersForTeam('B')(store, currentMatch),
			(...[store]: RosterInputs) => ChatPrt.Sel.chatState(store).playerStats,
		],
		(playersA, playersB, playerStats) => {
			const statsBySquad = new Map<string, CHAT.PlayerStats[]>()
			for (const [normedTeam, players] of [
				['A', playersA],
				['B', playersB],
			] as const) {
				for (const player of players) {
					if (player.squadId === null) continue
					const key = squadGroupKey(normedTeam, player.squadId)
					const stats = playerStats[SM.PlayerIds.getPlayerId(player.ids)]
					if (!stats) continue
					const members = statsBySquad.get(key)
					if (members) members.push(stats)
					else statsBySquad.set(key, [stats])
				}
			}
			const scores = new Map<string, CHAT.PlayerStats>()
			for (const [key, members] of statsBySquad) scores.set(key, CHAT.sumPlayerStats(members))
			return scores
		},
	)

	export const squadsWithTeam = PanelSlice.createListSelector(
		[
			(...[store, currentMatch]: CombinedInputs) => ChatPrt.Sel.squadsForTeam('A')(store, currentMatch),
			(...[store, currentMatch]: CombinedInputs) => ChatPrt.Sel.squadsForTeam('B')(store, currentMatch),
			teamOrder,
		],
		(squadsA, squadsB, order): SquadWithTeam[] =>
			order.flatMap((normedTeam) => (normedTeam === 'A' ? squadsA : squadsB).map((squad) => toSquadWithTeam(squad, normedTeam))),
	)

	const combinedPlayers = PanelSlice.createListSelector(
		[enrichedForTeam('A'), enrichedForTeam('B'), teamOrder],
		(playersA, playersB, order): CombinedPlayer[] =>
			order.flatMap((normedTeam, displayIndex) =>
				(normedTeam === 'A' ? playersA : playersB).map((p) => toCombinedPlayer(p, normedTeam, displayIndex)),
			),
	)

	// Search + role/group/squad/admin filters. Kept separate from the "show selected" pass below so a moving
	// selection (drag-select writes one entry per row the cursor crosses) does not re-run the whole chain.
	const filteredTeamPlayers = RSel.memoizeFactory((teamId: MH.NormedTeamId) =>
		PanelSlice.createSelector(
			[
				(...args: Inputs) => TeamsPanelModels.Sel.playersForTeam(teamId)(...args),
				(...[store]: Inputs) => store.teamsPanel.searchQuery,
				(...[store]: Inputs) => store.teamsPanel.roleFilter,
				(...[store]: Inputs) => store.teamsPanel.groupFilter,
				(...[store]: Inputs) => store.teamsPanel.squadFilters[teamId],
				(...[store]: Inputs) => store.teamsPanel.adminsOnly,
			],
			(players, query, role, group, squad, adminsOnly) =>
				applyFilters(players, query, role, group, squad, adminsOnly, matchesTeamSquadFilter),
		),
	)

	export const displayedTeamPlayers = RSel.memoizeFactory((teamId: MH.NormedTeamId) =>
		PanelSlice.createSelector(
			[
				filteredTeamPlayers(teamId),
				(...[store]: Inputs) => store.teamsPanel.showSelected,
				(...[store]: Inputs) => store.playerSelection,
			],
			applyShowSelected,
		),
	)

	const filteredCombinedPlayers = PanelSlice.createSelector(
		[
			combinedPlayers,
			(...[store]: CombinedInputs) => store.teamsPanel.searchQuery,
			(...[store]: CombinedInputs) => store.teamsPanel.roleFilter,
			(...[store]: CombinedInputs) => store.teamsPanel.groupFilter,
			(...[store]: CombinedInputs) => store.teamsPanel.squadFilters.combined,
			(...[store]: CombinedInputs) => store.teamsPanel.adminsOnly,
			(...[store]: CombinedInputs) => store.teamsPanel.phoneTeam,
		],
		(players, query, role, group, squad, adminsOnly, phoneTeam) =>
			applyFilters(
				phoneTeam === 'both' ? players : players.filter((p) => p.normedTeam === phoneTeam),
				query,
				role,
				group,
				squad,
				adminsOnly,
				matchesCombinedSquadFilter,
			),
	)

	export const displayedCombinedPlayers = PanelSlice.createSelector(
		[
			filteredCombinedPlayers,
			(...[store]: CombinedInputs) => store.teamsPanel.showSelected,
			(...[store]: CombinedInputs) => store.playerSelection,
		],
		applyShowSelected,
	)

	// The longest content of each column that sizes to it, by characters. Fitted columns re-measure when this changes
	// rather than on every roster update, since measuring forces two synchronous layouts.
	export const columnWidthSignature = RSel.createSelector([(players: TeamsPanelModels.EnrichedPlayer[]) => players], (players) => {
		let name = 0
		let group = 0
		let squad = 0
		let role = 0
		let vehicle = 0
		let tks = 0
		let stats = 0
		for (const p of players) {
			name = Math.max(name, (p.ids.usernameNoTag ?? p.ids.username ?? '').length + (p.inAdminCam ? 2 : 0))
			group = Math.max(group, p.group?.length ?? 0)
			squad = Math.max(squad, (p.squadId === null ? 0 : digits(p.squadId)) + (p.isLeader ? 4 : 0))
			role = Math.max(role, p.roleName.length)
			vehicle = Math.max(vehicle, p.vehicle?.length ?? 0)
			tks = Math.max(tks, digits(p.stats?.teamkills ?? 0))
			stats = Math.max(stats, digits(p.stats?.kills ?? 0) + digits(p.stats?.wounds ?? 0) + digits(p.stats?.deaths ?? 0))
		}
		return `${name},${group},${squad},${role},${vehicle},${tks},${stats}`
	})
}

export namespace Actions {
	function slice(stores: KeyProp) {
		return Zus.toPartialStore(stores.teamsPanel, 'teamsPanel')
	}

	export function setSearchQuery(stores: KeyProp, searchQuery: string) {
		slice(stores).setState({ searchQuery })
	}

	// drag-to-select calls this once per row the cursor crosses, so a call that changes nothing writes nothing
	export function setPlayersSelected(stores: KeyProp, playerIds: Iterable<SM.PlayerId>, selected: boolean) {
		const store = Zus.resolveStore<Store & Deps>(stores.teamsPanel)
		const current = store.getState().playerSelection
		let next: Record<SM.PlayerId, boolean> | null = null
		for (const id of playerIds) {
			if (isSelected(current, id) === selected) continue
			next ??= { ...current }
			if (selected) next[id] = true
			else delete next[id]
		}
		if (next) store.setState({ playerSelection: next })
	}

	export function togglePlayerSelected(stores: KeyProp, playerId: SM.PlayerId) {
		const selection = Zus.resolveStore<Store & Deps>(stores.teamsPanel).getState().playerSelection
		setPlayersSelected(stores, [playerId], !isSelected(selection, playerId))
	}

	export function setShowSelected(stores: KeyProp, showSelected: boolean) {
		slice(stores).setState({ showSelected })
	}

	// turning the roster filter on turns the chat feed's ADMIN filter on with it; turning it off leaves the feed
	// alone, so narrowing both then widening one keeps the other where the user put it
	export function setAdminsOnly(stores: KeyProp, adminsOnly: boolean) {
		slice(stores).setState({ adminsOnly })
		if (adminsOnly) ChatPrt.Actions.setSecondaryFilterState({ chat: stores.teamsPanel }, 'ADMIN')
	}

	export function setRoleFilter(stores: KeyProp, roleFilter: string | null) {
		slice(stores).setState({ roleFilter })
	}

	export function setGroupFilter(stores: KeyProp, groupFilter: string | null) {
		slice(stores).setState({ groupFilter })
	}

	export function setSquadFilter(stores: KeyProp, target: SquadFilterTarget, value: string | null) {
		slice(stores).setState((s) => ({ squadFilters: { ...s.squadFilters, [target]: value } }))
	}

	// both, then each side in the order the panel lays them out
	export function cyclePhoneTeam(stores: KeyProp, order: [MH.NormedTeamId, MH.NormedTeamId]) {
		slice(stores).setState((s) => ({
			phoneTeam: s.phoneTeam === 'both' ? order[0] : s.phoneTeam === order[0] ? order[1] : 'both',
		}))
	}

	export function setSquadsCollapsed(stores: KeyProp, squadsCollapsed: boolean) {
		slice(stores).setState({ squadsCollapsed, squadCollapseOverrides: {} })
	}

	export function toggleSquadCollapsed(stores: KeyProp, key: string) {
		slice(stores).setState((s) => ({
			squadCollapseOverrides: { ...s.squadCollapseOverrides, [key]: !(s.squadCollapseOverrides[key] ?? s.squadsCollapsed) },
		}))
	}

	export function setSorting(stores: KeyProp, target: SortingTarget, update: Updater<SortingState>) {
		slice(stores).setState((s) => ({
			sorting: { ...s.sorting, [target]: typeof update === 'function' ? update(s.sorting[target]) : update },
		}))
	}

	// Always writes a fresh sorting array: the table re-sorts on a change of sorting state, not of the column defs a new
	// metric rebuilds.
	export function setStatsSort(
		stores: KeyProp,
		target: SortingTarget,
		sort: { scope: CHAT.StatsSortScope; metric: CHAT.StatMetric; desc: boolean },
	) {
		slice(stores).setState((s) => ({
			sorting: { ...s.sorting, [target]: statsSorting(sort.scope, sort.desc) },
			statsMetric: { ...s.statsMetric, [target]: sort.metric },
		}))
	}

	export function onSortingChange(stores: KeyProp, target: SortingTarget): OnChangeFn<SortingState> {
		return (update) => setSorting(stores, target, update)
	}

	// The team tables give way to the combined table once either would squeeze a column below its minimum width. The
	// combined table hands back to them once half its width fits the wider of their minimums with SPLIT_MARGIN_EM to
	// spare, so a width near the threshold does not flip the layout back and forth.
	const SPLIT_MARGIN_EM = 1.5

	export function reportTeamTableFit(stores: KeyProp, team: MH.NormedTeamId, minWidth: number, available: number) {
		const state = slice(stores).getState()
		const splitTables = state.splitTables && minWidth <= available
		if (state.teamTableMinWidths[team] === minWidth && state.splitTables === splitTables) return
		slice(stores).setState({ splitTables, teamTableMinWidths: { ...state.teamTableMinWidths, [team]: minWidth } })
	}

	// `minWidth` leaves out the faction column, which the team tables lack. The combined table's squad labels carry the
	// faction, so `minWidth` overestimates what the team tables need, and the widths the team tables last reported cap it.
	export function reportCombinedTableFit(stores: KeyProp, minWidth: number, available: number, emPx: number) {
		const state = slice(stores).getState()
		if (state.splitTables) return
		const { A, B } = state.teamTableMinWidths
		const teamMinWidth = A !== null && B !== null ? Math.min(minWidth, Math.max(A, B)) : minWidth
		if (teamMinWidth <= available / 2 - SPLIT_MARGIN_EM * emPx) slice(stores).setState({ splitTables: true })
	}

	// middle-clicking a column header clears that column's filter along with its sort
	export function setColumnFilter(stores: KeyProp, target: SquadFilterTarget, column: FilterColumn, value: string | null) {
		switch (column) {
			case 'role':
				return setRoleFilter(stores, value)
			case 'group':
				return setGroupFilter(stores, value)
			case 'squad':
				return setSquadFilter(stores, target, value)
			default:
				assertNever(column)
		}
	}

	export function clearColumnFilter(stores: KeyProp, target: SquadFilterTarget, columnId: string) {
		if (columnId === 'role') setRoleFilter(stores, null)
		if (columnId === 'group') setGroupFilter(stores, null)
		if (columnId === 'squad') setSquadFilter(stores, target, null)
	}

	// deliberately leaves showSelected alone (a view preference rather than a filter), and
	// writes adminsOnly without touching the chat feed's own filter
	export function reset(stores: KeyProp) {
		slice(stores).setState({
			searchQuery: '',
			adminsOnly: false,
			roleFilter: null,
			groupFilter: null,
			squadFilters: { A: null, B: null, combined: null },
			sorting: { teams: DEFAULT_TEAM_SORTING, combined: DEFAULT_COMBINED_SORTING },
			statsMetric: { teams: 'kills', combined: 'kills' },
		})
	}
}
