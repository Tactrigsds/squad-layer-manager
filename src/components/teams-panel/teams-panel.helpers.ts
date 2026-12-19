import React from 'react'

import type * as RC from '@/components/feed/render-context'
import { statMetricLabel } from '@/components/stats-sort-options.helpers'
import * as ChatPrt from '@/frame-partials/chat.partial'
import * as TeamsPanelPrt from '@/frame-partials/teams-panel.partial'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as DomTable from '@/lib/dom-table'
import type * as FitCols from '@/lib/fitted-columns'
import * as RSel from '@/lib/reselect'
import * as Zus from '@/lib/zustand'
import * as SM_Msgs from '@/messages/squad.messages'
import type * as CHAT from '@/models/chat.models'
import * as MH from '@/models/match-history.models'
import * as PG from '@/models/player-groupings.models'
import * as SM from '@/models/squad.models'
import type * as TeamsPanelModels from '@/models/teams-panel.models'
import * as BattlemetricsClient from '@/systems/battlemetrics.client'
import { tr } from '@/systems/messages.client'
import * as SettingsClient from '@/systems/settings.client'
import * as TSWClient from '@/systems/teamswaps.client'

// The phone sort sheet's choices. A stats choice sorts through TeamsPanelPrt.Actions.setStatsSort, and is active only
// while its metric is picked.
export type PhoneSort = {
	key: string
	sorting: DomTable.Sort
	stats?: { scope: CHAT.StatsSortScope; metric: CHAT.StatMetric }
	label: () => string
	spoiler?: boolean
}

export const PHONE_SORTS: PhoneSort[] = [
	{ key: 'squad', sorting: TeamsPanelPrt.DEFAULT_COMBINED_SORTING, label: () => tr.text(SM_Msgs.sortSquad()) },
	{ key: 'name', sorting: [{ id: 'name', desc: false }], label: () => tr.text(SM_Msgs.sortName()) },
	{ key: 'tks', sorting: [{ id: 'tks', desc: true }], label: () => tr.text(SM_Msgs.sortTeamKills()) },
	...(['players', 'squads'] as const).flatMap((scope) =>
		(['kills', 'kd'] as const).map((metric): PhoneSort => ({
			key: `${scope}-${metric}`,
			sorting: TeamsPanelPrt.statsSorting(scope, true),
			stats: { scope, metric },
			label: () => tr.text(SM_Msgs.statsSortLabel(scope, tr.text(statMetricLabel(metric)))),
			spoiler: true,
		})),
	),
]

// the first sort entry other than faction, which is what the sheet's choices differ in
function leadingSortId(sorting: DomTable.Sort) {
	return sorting.find((s) => s.id !== 'faction')?.id ?? 'squad'
}

export function isPhoneSortActive(option: PhoneSort, sorting: DomTable.Sort, metric: CHAT.StatMetric) {
	return leadingSortId(option.sorting) === leadingSortId(sorting) && (option.stats === undefined || option.stats.metric === metric)
}

// shift+click anywhere in the squad/role/group cell selects the players sharing it
export function shiftClickCellProps(
	columnId: string,
	player: TeamsPanelModels.EnrichedPlayer,
	stores: SquadServerFrame.KeyProp,
): Pick<React.HTMLAttributes<HTMLElement>, 'onClickCapture' | 'title'> {
	if (columnId === 'squad' && player.squadId !== null) {
		return {
			title: tr.text(SM_Msgs.squadCellHint()),
			onClickCapture: (e) => {
				if (!e.shiftKey) return
				// the (SL) indicator has its own shift+click handler (select squad leaders); let it win
				if ((e.target as HTMLElement).closest('[data-select-squad-leaders]')) return
				e.preventDefault()
				e.stopPropagation()
				SquadServerFrame.Actions.selectSquad(stores, SM.PlayerIds.getPlayerId(player.ids))
			},
		}
	}
	if (columnId === 'role' && player.roleName !== '') {
		const role = player.roleName
		return {
			title: tr.text(SM_Msgs.roleCellHint()),
			onClickCapture: (e) => {
				if (!e.shiftKey) return
				e.preventDefault()
				e.stopPropagation()
				SquadServerFrame.Actions.selectAllWithRole(stores, role, e.ctrlKey ? undefined : (player.teamId ?? undefined))
			},
		}
	}
	if (columnId === 'group' && player.group) {
		const group = player.group
		return {
			title: tr.text(SM_Msgs.groupCellHint()),
			onClickCapture: (e) => {
				if (!e.shiftKey) return
				e.preventDefault()
				e.stopPropagation()
				SquadServerFrame.Actions.selectGroup(stores, group, e.ctrlKey ? undefined : (player.teamId ?? undefined))
			},
		}
	}
	return {}
}

// What the body cells read besides the player. Each variant extends it with its squad-lookup shape. Kept apart from
// the header meta, whose filter options change with the roster, so the memoized rows only see what they render.
export type BaseRowMeta = {
	matchId: number
	groupColorByName: Map<string, string>
	stores: SquadServerFrame.KeyProp
	// one per table rather than one per name: a ctx subscribes to the match history, settings and users
	renderCtx: RC.RenderCtx
}

// shared across both table variants' headers
export type BasePlayerTableMeta = BaseRowMeta & {
	// the grouping mode the group column shows, which names its no-group option
	groupingId: string | null
	filters: { role: string | null; group: string | null; squad: string | null }
	// which of the panel's per-table squad filters this table's header writes
	squadFilterTarget: TeamsPanelPrt.SquadFilterTarget
	availableRoles: string[]
	availableGroups: string[]
	statsSort: StatsSortState
	// whether every displayed player is selected, and the header checkbox's setter for all of them
	allSelected: boolean
	setAllSelected: (checked: boolean) => void
	// SLM was restarted mid-match, so combat stats are incomplete -- surfaced as a disclaimer on the stats header
	statsMayBeInaccurate: boolean
}

// the column headers and cells dispatch straight to the panel partial rather than being handed setters through meta
export function panelStoresOf(meta: BaseRowMeta): TeamsPanelPrt.KeyProp {
	return { teamsPanel: meta.stores.squadServer! }
}

export type TeamRowMeta = BaseRowMeta & { squads: SM.UniqueSquad[] }

export type TeamPlayerTableMeta = BasePlayerTableMeta & TeamRowMeta & { teamId: SM.TeamId }

export type CombinedPlayer = TeamsPanelPrt.CombinedPlayer

export type CombinedRowMeta = BaseRowMeta & {
	squadsWithTeam: TeamsPanelPrt.SquadWithTeam[]
	getFaction: (normedTeam: MH.NormedTeamId) => string
	getTeamColor: (normedTeam: MH.NormedTeamId) => string
}

export type CombinedTableMeta = BasePlayerTableMeta & CombinedRowMeta

// A body cell renders from plain values. Selection is not one of them: DomTable writes it onto the row.
export type RowCellProps<T, M> = { player: T; playerId: SM.PlayerId; meta: M }

export type RowCellRenderer<T, M> = (props: RowCellProps<T, M>) => React.ReactNode

// A header is a component, so it can subscribe to what it shows. Its identity must be stable: a new one remounts the
// header, closing any popover it has open.
export type HeaderComponent = React.ComponentType<{ meta: BasePlayerTableMeta }>

// `sortable` columns sort on a header click, by the sort key of the same id (TeamsPanelPrt).
export type PlayerColumn<T, M> = { id: string; Header?: HeaderComponent; cell: RowCellRenderer<T, M>; sortable?: boolean }

export type SquadGroupInfo = TeamsPanelPrt.SquadGroupInfo

const FILTERED_COLUMN_IDS = ['role', 'group', 'squad']

// middle-click on a header resets that column's sort and filter
export function headerResetProps(
	column: { id: string; sortable?: boolean },
	meta: BasePlayerTableMeta,
	sortingTarget: TeamsPanelPrt.SortingTarget,
): Pick<React.HTMLAttributes<HTMLElement>, 'title' | 'onMouseDown' | 'onAuxClick'> {
	const hasFilter = FILTERED_COLUMN_IDS.includes(column.id)
	if (!column.sortable && !hasFilter) return {}
	return {
		title: hasFilter
			? column.sortable
				? 'Middle-click: reset sort and filter'
				: 'Middle-click: reset filter'
			: 'Middle-click: reset sort',
		// prevent middle-click autoscroll
		onMouseDown: (e) => {
			if (e.button === 1) e.preventDefault()
		},
		onAuxClick: (e) => {
			if (e.button !== 1) return
			if (column.sortable)
				TeamsPanelPrt.Actions.setSorting(panelStoresOf(meta), sortingTarget, (old) => DomTable.removeSort(old, column.id))
			TeamsPanelPrt.Actions.clearColumnFilter(panelStoresOf(meta), meta.squadFilterTarget, column.id)
		},
	}
}

export const FILTER_ALL = TeamsPanelPrt.FILTER_ALL

export const FILTER_NONE = TeamsPanelPrt.FILTER_NONE

export type FilterOption = { value: string; label: string }

export function sameFilterOptions(a: FilterOption[], b: FilterOption[]) {
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i].value !== b[i].value || a[i].label !== b[i].label) return false
	}
	return true
}

// the letters of the stats column's K/W/D heading, each lit while its metric sorts the players
export const STATS_HEADING_LETTERS = [
	{ metric: 'kills', short: SM_Msgs.statsKillsShort },
	{ metric: 'wounds', short: SM_Msgs.statsWoundsShort },
	{ metric: 'deaths', short: SM_Msgs.statsDeathsShort },
] as const

// Flows into the stats header through table meta. `scope` is null while no stats sort is active.
export type StatsSortState = {
	metric: CHAT.StatMetric
	scope: CHAT.StatsSortScope | null
	dir: false | 'asc' | 'desc'
	open: boolean
	setOpen: (open: boolean) => void
	set: (sort: { scope: CHAT.StatsSortScope; metric: CHAT.StatMetric; desc: boolean }) => void
	clear: () => void
}

// the grouping modes on offer and the one in effect
export function useGroupingModes(): { groupings: PG.PlayerGroupings; ids: string[]; active: string | null } {
	const configured = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.playerGroupings)
	const groupings = configured ?? PG.EMPTY_PLAYER_GROUPINGS
	const ids = React.useMemo(() => PG.groupingIdsWithParty(groupings), [groupings])
	const active = Zus.useStore(BattlemetricsClient.Store, BattlemetricsClient.Sel.activeGroupingId(ids))
	return { groupings, ids, active }
}

// colors for the groups the roster falls into under the active grouping mode
export function useGroupColorByName(groups: string[], modes: ReturnType<typeof useGroupingModes>): Map<string, string> {
	const orgFlags = BattlemetricsClient.useOrgFlags()
	const { groupings, active } = modes
	return React.useMemo(() => {
		const result = new Map<string, string>()
		if (active === null) return result
		for (const group of groups) result.set(group, PG.groupColorOf(groupings, active, group, orgFlags))
		return result
	}, [groups, groupings, active, orgFlags])
}

export type PanelRow = TeamsPanelPrt.RowItem<TeamsPanelModels.EnrichedPlayer>

const PLAYER_ROW_CLASS =
	'cursor-pointer select-none data-saved-swap:[&>td]:bg-[rgba(230,180,34,0.16)]! data-saved-swap:data-[state=selected]:[&>td]:bg-[rgba(230,180,34,0.32)]!'
const SQUAD_ROW_CLASS = 'cursor-pointer [&>td]:h-[calc(var(--row)-6px)] [&>td]:bg-white/5 hover:[&>td]:bg-white/8'

function setData(el: HTMLElement, name: string, value: string | number | undefined) {
	if (value === undefined) delete el.dataset[name]
	else el.dataset[name] = String(value)
}

// a player table row's own attributes, which the body's delegated handlers and the tours read
export function decorateRow(tr: HTMLTableRowElement, row: PanelRow) {
	if (row.kind === 'player') {
		tr.className = PLAYER_ROW_CLASS
		tr.dataset.tour = 'player-row'
		setData(tr, 'tourPlayer', row.player.ids.username)
		tr.dataset.playerId = row.key
		return
	}
	tr.className = SQUAD_ROW_CLASS
	tr.dataset.tour = 'squad-header'
	setData(tr, 'tourSquad', row.info.squad?.squadName)
	setData(tr, 'squadMenu', row.info.squad?.uniqueId)
	tr.dataset.squadGroup = row.info.key
	setData(tr, 'collapsed', row.collapsed ? 'true' : undefined)
}

export const writeSavedSwap: DomTable.FlagWriter = (tr, on) => {
	tr.toggleAttribute('data-saved-swap', on)
}

// checks each squad header row's checkbox when all of its shown players are selected, and half-checks it when some are
export function writeSquadSelection(body: DomTable.Body<PanelRow>, selection: Record<SM.PlayerId, boolean>) {
	body.each((row, tr) => {
		if (row.kind !== 'squad') return
		let selected = 0
		for (const id of row.playerIds) if (selection[id]) selected++
		const state = selected > 0 && selected === row.playerIds.length ? true : selected > 0 ? 'mixed' : false
		if (tr.dataset.checked !== String(state)) DomTable.writeCheckbox(tr, state)
	})
}

// the players a table shows, including those folded under a squad header
export function displayedPlayerIds(body: DomTable.Body<PanelRow>): SM.PlayerId[] {
	const ids: SM.PlayerId[] = []
	body.each((row) => {
		if (row.kind === 'player') ids.push(row.key)
		else if (row.collapsed) ids.push(...row.playerIds)
	})
	return ids
}

// the squad header row a pointer event landed in, if any
export function rowSquadGroup(target: EventTarget): string | null {
	if (!(target instanceof Element)) return null
	return target.closest<HTMLElement>('tr[data-squad-group]')?.dataset.squadGroup ?? null
}

// the player row a pointer event landed in, if any. Events from a row's portalled menu have no row among their DOM
// ancestors, so they resolve to null.
export function rowPlayerId(target: EventTarget): SM.PlayerId | null {
	if (!(target instanceof Element)) return null
	return target.closest<HTMLElement>('tr[data-player-id]')?.dataset.playerId ?? null
}

// What a table's one context menu is showing. Rows and squad labels mount no menu of their own: right-click and
// long-press are delegated to the table body, which reads the target off the element hit, the same way the
// activity feed's rows work (docs/developers/architecture.md, "Send markup, not data").
export type RowMenuTarget = { kind: 'player'; playerId: SM.PlayerId } | { kind: 'squad'; squad: SM.UniqueSquad }

// a squad label or squad header row wins over the player row around it
export function rowMenuTargetOf(target: EventTarget, stores: SquadServerFrame.KeyProp): RowMenuTarget | null {
	if (!(target instanceof Element)) return null
	const squadEl = target.closest<HTMLElement>('[data-squad-menu]')
	if (squadEl) {
		const uniqueId = Number(squadEl.dataset.squadMenu)
		const squad = ChatPrt.Sel.squads(Zus.getState(stores.squadServer!)).find((sq) => sq.uniqueId === uniqueId)
		if (squad) return { kind: 'squad', squad }
	}
	const playerId = rowPlayerId(target)
	return playerId === null ? null : { kind: 'player', playerId }
}

export const LONG_PRESS_MS = 700

// off the page and out of the way of the pointer; radix places the menu from the point on the re-fired event
export const MENU_ANCHOR_STYLE: React.CSSProperties = { position: 'fixed', left: 0, top: 0, width: 0, height: 0, pointerEvents: 'none' }

export const SHRINKABLE_PLAYER_COLUMNS: FitCols.Spec['shrinkable'] = [
	{ id: 'name', minEm: 7 },
	{ id: 'group', minEm: 5.5 },
	{ id: 'role', minEm: 5 },
	{ id: 'vehicle', minEm: 5 },
]

type TeamCountsInputs = [frameState: SquadServerFrame.State, currentMatch: MH.MatchDetails | undefined]

export const teamCountsAfterSwap = RSel.createDeepSelector(
	[
		(...[frameState]: TeamCountsInputs) => TSWClient.Sel.localState(frameState).editedSwaps,
		(...[frameState]: TeamCountsInputs) => ChatPrt.Sel.players(frameState),
		(...[, currentMatch]: TeamCountsInputs) => currentMatch?.ordinal,
	],
	(editedSwaps, players, ordinal) => {
		const counts: Record<MH.NormedTeamId, number> = { A: 0, B: 0 }
		if (ordinal === undefined) return counts
		for (const player of players) {
			if (player.teamId === null) continue
			const playerId = SM.PlayerIds.getPlayerId(player.ids)
			const sw = editedSwaps.get(playerId)
			const destTeam = sw?.toTeam ?? MH.getNormedTeamId(player.teamId, ordinal)
			counts[destTeam]++
		}
		return counts
	},
)
