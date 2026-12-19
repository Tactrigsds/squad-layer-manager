import React from 'react'

import { DomTableBody } from '@/components/dom-table-body'
import * as RC from '@/components/feed/render-context'
import PlayerBulkContextMenuOptions from '@/components/player-bulk-context-menu-options'
import { PlayerMenuItems } from '@/components/player-context-menu-options'
import { StickyGroup } from '@/components/sticky-group.tsx'
import { PlayerCells, RowMenu, SquadHeaderCells } from '@/components/teams-panel/player-rows'
import {
	type BasePlayerTableMeta,
	type BaseRowMeta,
	decorateRow,
	displayedPlayerIds,
	headerResetProps,
	LONG_PRESS_MS,
	type PanelRow,
	type PlayerColumn,
	type RowMenuTarget,
	rowMenuTargetOf,
	rowPlayerId,
	rowSquadGroup,
	writeSavedSwap,
	writeSquadSelection,
} from '@/components/teams-panel/teams-panel.helpers'
import { MenuSheet, sheetMenuSlots } from '@/components/ui/menu-sheet'
import { Table, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import * as TeamsPanelPrt from '@/frame-partials/teams-panel.partial'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Browser from '@/lib/browser'
import * as DomTable from '@/lib/dom-table'
import * as FitCols from '@/lib/fitted-columns'
import { useTruncatedCellReveal } from '@/lib/use-truncated-cell-reveal'
import { cn } from '@/lib/utils.ts'
import * as Zus from '@/lib/zustand'
import * as SM_Msgs from '@/messages/squad.messages'
import type * as MH from '@/models/match-history.models'
import type * as SM from '@/models/squad.models'
import type * as TeamsPanelModels from '@/models/teams-panel.models'
import { useZIndex, ZI_OFFSETS } from '@/models/zindex.models'
import { tr } from '@/systems/messages.client'
import * as TSWClient from '@/systems/teamswaps.client'

// columns hidden while spoilers are
const SPOILER_COLUMN_IDS = ['role', 'vehicle', 'stats']

// Generic table shell shared by both variants: the header, drag-to-select, and the rows' shared context menu. The
// rows are a DomTable.Body fed straight from `rows`, so a roster or selection change never renders this component:
// a row whose player changed renders its own cells, and selection, saved swaps and order are written to the DOM.
export function PlayerTable<T extends TeamsPanelModels.EnrichedPlayer, M extends BaseRowMeta>(props: {
	rows: Zus.Watched<TeamsPanelPrt.RowItem<T>[]>
	allSelected: Zus.Watched<boolean>
	columns: PlayerColumn<T, M>[]
	meta: Omit<BasePlayerTableMeta, 'statsSort' | 'allSelected' | 'setAllSelected'>
	rowMeta: M
	// which of the panel's two sort states this table drives
	sortingTarget: TeamsPanelPrt.SortingTarget
	label: string
	stores: SquadServerFrame.KeyProp
	// names the faction of a combined table's squad header rows
	factionOf?: (normedTeam: MH.NormedTeamId) => { label: string; color: string }
	columnFit?: FitCols.Spec
	className?: string
}) {
	const { stores, sortingTarget } = props
	const squadServer = stores.squadServer!
	const panelStores: TeamsPanelPrt.KeyProp = { teamsPanel: squadServer }
	const sorting = Zus.useStore(squadServer, TeamsPanelPrt.Sel.sorting(sortingTarget))
	const showSpoilers = Zus.useStore(squadServer, SquadServerFrame.Sel.showSpoilers)
	const squadGroupsEnabled = Zus.useStore(squadServer, TeamsPanelPrt.Sel.squadGroupsEnabled(sortingTarget))
	const statsMetric = Zus.useStore(squadServer, TeamsPanelPrt.Sel.statsMetric(sortingTarget))
	const allSelected = Zus.useWatched(props.allSelected)
	const phone = Browser.useIsSmallViewport()
	const [menuFor, setMenuFor] = React.useState<SM.PlayerId | null>(null)
	// kept after the menu closes, so its content stays put through the exit animation
	const [rowMenu, setRowMenu] = React.useState<RowMenuTarget | null>(null)
	const [statsSortOpen, setStatsSortOpen] = React.useState(false)
	const menuAnchorRef = React.useRef<HTMLSpanElement | null>(null)
	const longPressRef = React.useRef<number | undefined>(undefined)
	React.useEffect(() => () => window.clearTimeout(longPressRef.current), [])
	const dragRef = React.useRef<{ index: number; select: boolean } | null>(null)
	const tableRef = React.useRef<HTMLTableElement | null>(null)
	const headersRef = React.useRef<HTMLTableSectionElement | null>(null)
	const revealRef = React.useRef<HTMLDivElement | null>(null)
	const revealZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)
	useTruncatedCellReveal(tableRef, revealRef)

	const [body] = React.useState(
		() =>
			new DomTable.Body<PanelRow>({
				key: (row) => row.key,
				decorate: decorateRow,
				flags: { selected: DomTable.writeSelected, savedSwap: writeSavedSwap },
			}),
	)

	// selection-adding actions draw only on the players on screen, so each table publishes its own under a stable id
	const visibleKey = React.useId()
	const widthSignature = React.useRef('')
	Zus.useWatch(props.rows as Zus.Watched<PanelRow[]>, (rows) => {
		body.setRows(rows)
		writeSquadSelection(body, SquadServerFrame.Sel.playerSelection(Zus.getState(squadServer)))
		SquadServerFrame.Actions.setVisiblePlayers(stores, visibleKey, displayedPlayerIds(body))
		const players: TeamsPanelModels.EnrichedPlayer[] = []
		for (const row of rows) if (row.kind === 'player') players.push(row.player)
		const signature = TeamsPanelPrt.Sel.columnWidthSignature(players)
		if (signature !== widthSignature.current) {
			widthSignature.current = signature
			FitCols.remeasure(tableRef.current)
		}
	})
	Zus.useWatch(Zus.selection(squadServer, SquadServerFrame.Sel.playerSelection), (selection) => {
		body.setFlag('selected', (key) => selection[key] ?? false)
		writeSquadSelection(body, selection)
	})
	Zus.useWatch(Zus.selection(squadServer, TSWClient.Sel.savedSwaps), (swaps) => {
		body.setFlag('savedSwap', (key) => swaps.has(key))
	})
	React.useEffect(() => () => SquadServerFrame.Actions.clearVisiblePlayers(stores, visibleKey), [stores, visibleKey])

	const columns = showSpoilers ? props.columns : props.columns.filter((c) => !SPOILER_COLUMN_IDS.includes(c.id))
	const columnIds = columns.map((c) => c.id)
	const columnIdsKey = columnIds.join(',')
	FitCols.useFittedColumns(tableRef, props.columnFit, [
		props.rowMeta,
		columnIdsKey,
		sorting,
		statsMetric,
		props.meta.statsMayBeInaccurate,
		props.meta.filters,
		props.meta.groupingId,
	])

	const meta: BasePlayerTableMeta = {
		...props.meta,
		allSelected,
		setAllSelected: (checked) => TeamsPanelPrt.Actions.setPlayersSelected(panelStores, displayedPlayerIds(body), checked),
		statsSort: {
			metric: statsMetric,
			scope: DomTable.sortDir(sorting, 'squadStats') ? 'squads' : DomTable.sortDir(sorting, 'stats') ? 'players' : null,
			dir: DomTable.sortDir(sorting, 'squadStats') || DomTable.sortDir(sorting, 'stats'),
			open: statsSortOpen,
			setOpen: setStatsSortOpen,
			set: (sort) => TeamsPanelPrt.Actions.setStatsSort(panelStores, sortingTarget, sort),
			clear: () => TeamsPanelPrt.Actions.setSorting(panelStores, sortingTarget, []),
		},
	}

	// the squad header row already names the faction while the sort keeps squads together
	const flat = !squadGroupsEnabled
	const cells = Object.fromEntries(props.columns.map((c) => [c.id, c.cell]))
	const renderRow = (row: PanelRow) =>
		row.kind === 'player' ? (
			<PlayerCells
				player={row.player as T}
				columnIds={columnIds}
				cells={cells}
				meta={props.rowMeta}
				phone={phone}
				flat={flat}
				onOpenMenu={setMenuFor}
			/>
		) : (
			<SquadHeaderCells item={row} colSpan={columnIds.length} phone={phone} stores={stores} factionOf={props.factionOf} />
		)

	// a phone shows a player's menu as a sheet rather than at the finger; a squad's menu opens at the finger everywhere
	const rowMenuTargetAt = (target: EventTarget) => {
		const menuTarget = rowMenuTargetOf(target, stores)
		return menuTarget?.kind === 'player' && phone ? null : menuTarget
	}
	const openRowMenu = (target: RowMenuTarget, clientX: number, clientY: number) => {
		setRowMenu(target)
		// radix's trigger places, opens and dismisses the menu, and all it reads off the event is the point
		menuAnchorRef.current?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX, clientY }))
	}
	const clearLongPress = (e: React.PointerEvent) => {
		if (e.pointerType !== 'mouse') window.clearTimeout(longPressRef.current)
	}

	// Row clicks, squad folding, drag-to-select and the context menu are delegated to the body, so no row holds a handler.
	const bodyHandlers: React.HTMLAttributes<HTMLTableSectionElement> = {
		onContextMenu: (e) => {
			window.clearTimeout(longPressRef.current)
			const playerId = phone ? rowPlayerId(e.target) : null
			const menuTarget = rowMenuTargetAt(e.target)
			if (menuTarget) {
				e.preventDefault()
				openRowMenu(menuTarget, e.clientX, e.clientY)
			} else if (playerId !== null) {
				e.preventDefault()
				setMenuFor(playerId)
			}
		},
		onPointerDown: (e) => {
			if (e.pointerType === 'mouse') return
			window.clearTimeout(longPressRef.current)
			const menuTarget = rowMenuTargetAt(e.target)
			if (!menuTarget) return
			const { clientX, clientY } = e
			longPressRef.current = window.setTimeout(() => openRowMenu(menuTarget, clientX, clientY), LONG_PRESS_MS)
		},
		onPointerMove: clearLongPress,
		onPointerUp: clearLongPress,
		onPointerCancel: clearLongPress,
		onClick: (e) => {
			if (RC.opensWindow(e.target)) return
			const group = rowSquadGroup(e.target)
			if (group !== null) {
				TeamsPanelPrt.Actions.toggleSquadCollapsed(panelStores, group)
				return
			}
			const playerId = rowPlayerId(e.target)
			if (playerId !== null) TeamsPanelPrt.Actions.togglePlayerSelected(panelStores, playerId)
		},
		onMouseDown: (e) => {
			if (e.button !== 0) return
			const playerId = rowPlayerId(e.target)
			if (playerId === null) return
			const selection = SquadServerFrame.Sel.playerSelection(Zus.getState(squadServer))
			dragRef.current = { index: body.indexOf(playerId), select: !selection[playerId] }
		},
		onMouseUp: () => {
			dragRef.current = null
		},
		onMouseOver: (e) => {
			const drag = dragRef.current
			if (!drag) return
			const playerId = rowPlayerId(e.target)
			const index = playerId === null ? -1 : body.indexOf(playerId)
			if (index === -1 || index === drag.index) return
			// indexes into the displayed order, so a drag selects the visually adjacent rows whatever the sort
			const rows = body.rows()
			const ids: SM.PlayerId[] = []
			for (let i = Math.min(drag.index, index); i <= Math.max(drag.index, index); i++) {
				const row = rows[i]
				if (row?.kind === 'player') ids.push(row.key)
			}
			TeamsPanelPrt.Actions.setPlayersSelected(panelStores, ids, drag.select)
			drag.index = index
		},
	}

	return (
		<StickyGroup stickyRef={headersRef}>
			<Table
				ref={tableRef}
				aria-label={props.label}
				className={cn(
					'[&_th]:px-1.5 [&_td]:px-1.5 max-phone:[&_td]:px-2.5 [&_th]:h-[calc(var(--row)-4px)] [&_td]:h-[calc(var(--row)-4px)] [&_td]:text-xs',
					props.columnFit && 'table-fixed [&_td]:overflow-hidden [&_td]:text-ellipsis [&_th]:overflow-hidden',
					props.className,
				)}
			>
				{props.columnFit && (
					<colgroup>
						{columnIds.map((id) => (
							<col key={id} data-col-id={id} />
						))}
					</colgroup>
				)}
				<TableHeader ref={headersRef} className="bg-panel-hi">
					<TableRow>
						{phone
							? null
							: columns.map((column) => {
									const sortDir = DomTable.sortDir(sorting, column.id)
									return (
										<TableHead
											key={column.id}
											data-tour={`players-col-${column.id}`}
											onClick={
												column.sortable
													? (e) =>
															TeamsPanelPrt.Actions.setSorting(panelStores, sortingTarget, (old) =>
																DomTable.toggleSort(old, column.id, {
																	descFirst: TeamsPanelPrt.SORT_DESC_FIRST.has(column.id),
																	multi: e.shiftKey,
																}),
															)
													: undefined
											}
											className={cn('align-top pt-[3px] h-auto!', column.sortable && 'cursor-pointer select-none')}
											{...headerResetProps(column, meta, sortingTarget)}
										>
											<span className="inline-flex items-start gap-0.5">
												{column.Header && <column.Header meta={meta} />}
												{sortDir === 'asc' ? ' ↑' : sortDir === 'desc' ? ' ↓' : null}
											</span>
										</TableHead>
									)
								})}
					</TableRow>
				</TableHeader>
				<DomTableBody className="[-webkit-touch-callout:none]" body={body} renderRow={renderRow} {...bodyHandlers} />
			</Table>
			{/* outside the body, so the re-fired event does not bubble back into its handlers */}
			<RowMenu target={rowMenu} anchorRef={menuAnchorRef} stores={stores} />
			<div
				ref={revealRef}
				hidden
				aria-hidden
				style={{ zIndex: revealZIndex }}
				className="pointer-events-none absolute flex w-max items-center gap-1 whitespace-nowrap text-xs shadow-[0_2px_8px_rgba(0,0,0,0.5)] [&_*]:max-w-none! [&_*]:overflow-visible! [&_*]:[text-overflow:clip]!"
			/>
			{phone && <PhoneRowMenu playerId={menuFor} onClose={() => setMenuFor(null)} body={body} stores={stores} />}
		</StickyGroup>
	)
}

// the phone's player menu, apart from the table so the selection it reads renders only the sheet
function PhoneRowMenu(props: {
	playerId: SM.PlayerId | null
	onClose: () => void
	body: DomTable.Body<PanelRow>
	stores: SquadServerFrame.KeyProp
}) {
	const { playerId, stores } = props
	const selectedIds = Zus.useStore(stores.squadServer!, SquadServerFrame.Sel.selectedPlayerIds)
	const bulk = playerId !== null && selectedIds.size >= 2 && selectedIds.has(playerId)
	const username = () => {
		for (const row of props.body.rows()) if (row.kind === 'player' && row.key === playerId) return row.player.ids.username ?? ''
		return ''
	}
	return (
		<MenuSheet
			open={playerId !== null}
			onOpenChange={(open) => {
				if (!open) props.onClose()
			}}
			title={bulk ? tr.text(SM_Msgs.selectedCount(selectedIds.size)) : username()}
		>
			{bulk ? (
				<PlayerBulkContextMenuOptions playerIds={[...selectedIds]} stores={stores} slots={sheetMenuSlots} />
			) : playerId ? (
				<PlayerMenuItems playerId={playerId} slots={sheetMenuSlots} stores={stores} />
			) : null}
		</MenuSheet>
	)
}
