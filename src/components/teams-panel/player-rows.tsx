import * as Icons from 'lucide-react'
import React from 'react'

import { RowCheckbox } from '@/components/dom-table-body'
import PlayerBulkContextMenuOptions from '@/components/player-bulk-context-menu-options'
import PlayerContextMenuOptions from '@/components/player-context-menu-options'
import SquadContextMenuOptions from '@/components/squad-context-menu-options'
import { SquadDisplay } from '@/components/squad-display'
import {
	type BaseRowMeta,
	MENU_ANCHOR_STYLE,
	type RowCellProps,
	type RowCellRenderer,
	type RowMenuTarget,
	shiftClickCellProps,
} from '@/components/teams-panel/teams-panel.helpers'
import { Button } from '@/components/ui/button'
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu'
import { TableCell } from '@/components/ui/table'
import * as ChatPrt from '@/frame-partials/chat.partial'
import * as TeamsPanelPrt from '@/frame-partials/teams-panel.partial'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Str from '@/lib/string-utils'
import { cn } from '@/lib/utils.ts'
import * as Zus from '@/lib/zustand'
import * as SM_Msgs from '@/messages/squad.messages'
import type * as MH from '@/models/match-history.models'
import * as SM from '@/models/squad.models'
import type * as TeamsPanelModels from '@/models/teams-panel.models'
import { tr } from '@/systems/messages.client'

// The cells of the row above each squad's players while squad groups are on: the squad's id and name, its member
// count and creator, and a checkbox for every shown member. A click elsewhere on the row folds the squad, and
// right-click opens its menu; the table body handles both. The "Unassigned" group (null squad) has no menu.
export function SquadHeaderCells(props: {
	item: TeamsPanelPrt.SquadRowItem
	colSpan: number
	phone: boolean
	stores: SquadServerFrame.KeyProp
	// the faction label of a combined table's squad
	factionOf?: (normedTeam: MH.NormedTeamId) => { label: string; color: string }
}) {
	const { item, stores } = props
	const { squad, creatorName, normedTeam, totalSize, score } = item.info
	const toggle = () => {
		const selection = SquadServerFrame.Sel.playerSelection(Zus.getState(stores.squadServer!))
		const allSelected = item.playerIds.every((id) => selection[id])
		TeamsPanelPrt.Actions.setPlayersSelected({ teamsPanel: stores.squadServer! }, item.playerIds, !allSelected)
	}
	const chevron = (
		<span className="ms-auto flex shrink-0 items-center gap-2">
			{score && (
				<span
					className="font-mono text-muted-foreground whitespace-nowrap"
					title={tr.text(SM_Msgs.squadScoreHint(Str.formatRatio(score.kills, score.deaths)))}
				>
					{score.kills}/{score.wounds}/{score.deaths}
					<span className="ms-1.5">{Str.formatRatio(score.kills, score.deaths)}</span>
				</span>
			)}
			<Icons.ChevronDown
				className={cn('size-3.5 shrink-0 text-text-3 transition-transform', item.collapsed && '-rotate-90 rtl:rotate-90')}
			/>
		</span>
	)
	const checkbox = (
		<RowCheckbox
			onToggle={toggle}
			aria-label={tr.text(squad ? SM_Msgs.selectSquadCheckbox(squad.squadId) : SM_Msgs.selectUnassignedCheckbox())}
		/>
	)
	const labelContent = (
		<>
			{squad ? (
				<SquadDisplay stores={stores} squad={squad} matchId={0} showMenu={false} className="min-w-0" />
			) : (
				<span className="font-semibold">{tr.text(SM_Msgs.unassignedSquad())}</span>
			)}
			<span className="shrink-0 text-muted-foreground">{tr.text(SM_Msgs.squadRowCount(item.playerIds.length, totalSize))}</span>
			{creatorName && (
				<span className="min-w-0 truncate text-muted-foreground" title={tr.text(SM_Msgs.createdBy(creatorName))}>
					{tr.text(SM_Msgs.createdBy(creatorName))}
				</span>
			)}
		</>
	)
	const faction = normedTeam && props.factionOf?.(normedTeam)
	const factionLabel = faction && (
		<span className="shrink-0 text-xs font-semibold" style={{ color: faction.color }}>
			{faction.label}
		</span>
	)
	// the label takes its width from the cell, so a long squad name truncates rather than widening the table.
	// combined desktop table: keep the faction in its own cell so it lines up under the faction column. A phone row
	// is one cell, so the faction goes inline.
	if (factionLabel && !props.phone) {
		return (
			<>
				<TableCell>{checkbox}</TableCell>
				<TableCell>{factionLabel}</TableCell>
				<TableCell colSpan={props.colSpan - 2}>
					<div className="flex items-center gap-2 text-xs [contain:inline-size]">
						{labelContent}
						{chevron}
					</div>
				</TableCell>
			</>
		)
	}
	return (
		<TableCell colSpan={props.colSpan}>
			<div className="flex items-center gap-2 overflow-hidden text-xs [contain:inline-size]">
				{checkbox}
				{factionLabel}
				{labelContent}
				{chevron}
			</div>
		</TableCell>
	)
}

// The cells of a player's row. Its selection and saved swap are written onto the row by DomTable rather than passed
// in, so neither renders anything.
export function PlayerCells<T extends TeamsPanelModels.EnrichedPlayer, M extends BaseRowMeta>(props: {
	player: T
	columnIds: string[]
	cells: Record<string, RowCellRenderer<T, M>>
	meta: M
	phone: boolean
	// the phone layout names the faction on each row unless squad header rows already do
	flat: boolean
	onOpenMenu: (playerId: SM.PlayerId) => void
}) {
	const { player, meta, columnIds, cells, phone, onOpenMenu } = props
	const playerId = SM.PlayerIds.getPlayerId(player.ids)
	const cellProps: RowCellProps<T, M> = { player, playerId, meta }
	const phoneCell = (id: string) =>
		columnIds.includes(id) ? (
			<span key={id} className="contents" {...shiftClickCellProps(id, player, meta.stores)}>
				{cells[id](cellProps)}
			</span>
		) : null
	if (!phone) {
		return columnIds.map((id) => (
			<TableCell key={id} {...shiftClickCellProps(id, player, meta.stores)}>
				{cells[id](cellProps)}
			</TableCell>
		))
	}
	return (
		<TableCell colSpan={columnIds.length} className="h-auto! px-2.5! pe-1! py-1.5 whitespace-normal">
			{/* the cell takes its width from the table rather than its content, so long names truncate */}
			<div className="flex items-center gap-1 [contain:inline-size]">
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<div className="flex items-center gap-2 min-w-0">
						{phoneCell('select')}
						{props.flat && phoneCell('faction')}
						<span className="min-w-0 truncate">{phoneCell('name')}</span>
						{phoneCell('group')}
						<span className="flex-1" />
						{phoneCell('squad')}
						{phoneCell('tks')}
					</div>
					{columnIds.some((id) => id === 'role' || id === 'vehicle' || id === 'stats') && (
						<div className="flex items-center gap-2 min-w-0 ps-7 text-xs text-text-2">
							<span className="min-w-0 truncate">{phoneCell('role')}</span>
							<span className="min-w-0 truncate">{phoneCell('vehicle')}</span>
							<span className="flex-1" />
							{phoneCell('stats')}
						</div>
					)}
				</div>
				<Button
					variant="ghost"
					size="icon-sm"
					className="shrink-0"
					title={tr.text(SM_Msgs.moreActions())}
					onMouseDown={(e) => e.stopPropagation()}
					onClick={(e) => {
						e.stopPropagation()
						onOpenMenu(playerId)
					}}
				>
					<Icons.EllipsisVertical />
				</Button>
			</div>
		</TableCell>
	)
}

// memoized, so the table re-rendering with the roster leaves the closed menu alone
export const RowMenu = React.memo(function RowMenu(props: {
	target: RowMenuTarget | null
	anchorRef: React.RefObject<HTMLSpanElement | null>
	stores: SquadServerFrame.KeyProp
}) {
	const { target, stores } = props
	return (
		<ContextMenu>
			<ContextMenuTrigger ref={props.anchorRef} aria-hidden style={MENU_ANCHOR_STYLE} />
			<ContextMenuContent>
				{target?.kind === 'player' && <PlayerRowMenuOptions playerId={target.playerId} stores={stores} />}
				{target?.kind === 'squad' && <SquadRowMenuOptions squad={target.squad} stores={stores} />}
			</ContextMenuContent>
		</ContextMenu>
	)
})

// mounted only while the menu is open, so the selection it reads does not re-render every row
function PlayerRowMenuOptions(props: { playerId: SM.PlayerId; stores: SquadServerFrame.KeyProp }) {
	const selectedIds = Zus.useStore(props.stores.squadServer!, SquadServerFrame.Sel.selectedPlayerIds)
	if (selectedIds.size >= 2 && selectedIds.has(props.playerId)) {
		return <PlayerBulkContextMenuOptions playerIds={[...selectedIds]} stores={props.stores} />
	}
	return <PlayerContextMenuOptions playerId={props.playerId} stores={props.stores} />
}

// the live squad, or the one the menu opened on once it has disbanded, so a fading menu keeps its content
function SquadRowMenuOptions(props: { squad: SM.UniqueSquad; stores: SquadServerFrame.KeyProp }) {
	const live = Zus.useStore(props.stores.squadServer!, (s) => ChatPrt.Sel.squads(s).find((sq) => sq.uniqueId === props.squad.uniqueId))
	return <SquadContextMenuOptions squad={live ?? props.squad} stores={props.stores} />
}
