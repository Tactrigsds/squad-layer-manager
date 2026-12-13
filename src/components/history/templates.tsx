// The history page's player and match result rows, as inert jsx the server renders to html (see
// history.server.ts). No interactivity of their own: every interaction is an attribute the delegated handlers
// read (see feed/interactions.ts).

import React from 'react'

import * as Atoms from '@/components/feed/atoms'
import { Icon } from '@/components/feed/icons'
import * as MatchSummary from '@/components/feed/match-summary'
import * as RC from '@/components/feed/render-context'
import { PlayerName } from '@/components/player-name'
import * as MsgFmt from '@/messages/format'
import * as HistoryMsgs from '@/messages/history.messages'
import * as I18n from '@/messages/i18n'
import * as SM_Msgs from '@/messages/squad.messages'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import type * as HQ from '@/models/history.models'
import type * as MH from '@/models/match-history.models'

// align-top so a row whose events are expanded keeps its own columns beside the first of them, rather than
// centring them against the whole expansion
const CELL = 'px-2 py-1 align-top whitespace-nowrap'
const NUM_CELL = `${CELL} text-end tabular-nums`
const ID_CELL = `${CELL} font-mono text-muted-foreground`

/**
 * A results row and the panel that shows the events behind its count.
 *
 * Two sibling rows rather than a disclosure inside a cell: the events want the width of the whole table, and
 * anything inside a cell makes that cell's column grow to fit them. Rendered hidden and inert -- the row
 * names itself with a key, and interactions.ts fills and reveals the panel (see ROW_EVENTS_ATTR).
 */
function ExpandableRow(props: { rowKey: string; count: number; columns: number; menu: RC.MenuTarget; children: React.ReactNode }) {
	// the whole row rather than the name in it: every cell of a results row is about the same subject, so
	// there is nowhere in one where the row's menu is the wrong answer
	const menu = RC.menuAttrs(props.menu)
	// no events, no panel: a chevron that opens an empty tray is worse than no chevron
	if (props.count === 0) {
		return (
			<tr className="border-b border-border hover:bg-accent/30 text-xs" {...menu}>
				<td className={`${CELL} w-6 text-muted-foreground`} />
				{props.children}
				<td className={NUM_CELL}>0</td>
			</tr>
		)
	}
	return (
		<>
			<tr
				className="border-b border-border hover:bg-accent/30 text-xs cursor-pointer [&[data-open]_.chevron]:rotate-90 rtl:[&[data-open]_.chevron]:-rotate-90"
				{...menu}
				{...{ [RC.ROW_EVENTS_ATTR]: props.rowKey }}
			>
				<td className={`${CELL} w-6 text-muted-foreground`}>
					<span className="chevron inline-block transition-transform">&#8250;</span>
				</td>
				{props.children}
				<td className={NUM_CELL}>{MsgFmt.formatNumber(props.count)}</td>
			</tr>
			<tr hidden {...{ [RC.ROW_EVENTS_PANEL_ATTR]: props.rowKey }} className="border-b border-border">
				<td colSpan={props.columns} className="px-2 py-1">
					<div {...{ [RC.ROW_EVENTS_SLOT_ATTR]: '' }} className="flex flex-col gap-0.5 ps-6" />
				</td>
			</tr>
		</>
	)
}

// the player details window's CopyIdButton, minus its hooks: the click and the "Copied!" feedback ride the
// delegated handlers (see interactions.ts), and the kind label stays in the column header rather than the cell
function CopyId(props: { title: string; id: string; label?: string }) {
	return (
		<button
			type="button"
			className="inline-flex items-center gap-1 hover:text-foreground transition-colors cursor-pointer"
			title={props.title}
			{...RC.copyAttrs(props.id)}
		>
			<span className="font-mono ltr-isolate">{props.label ?? props.id}</span>
			<Icon name="Copy" className="h-3 w-3" />
		</button>
	)
}

// chevron, the row's own columns, then the events count: PLAYER_ROW_COLUMNS counts all three groups, without the
// group column a query naming a grouping adds
export const PLAYER_ROW_COLUMNS = 9

// the row's group under the query's grouping, with the color the roster gives it. `undefined` when the query names
// no grouping, and null when the player is in none of its groups.
export type RowGroup = { name: string; color: string } | null

export function PlayerRow(props: { row: HQ.PlayerRow; timeZone: string; group?: RowGroup }) {
	const { row, group } = props
	return (
		<ExpandableRow
			rowKey={`player:${row.playerId}`}
			count={row.events}
			columns={PLAYER_ROW_COLUMNS + (group === undefined ? 0 : 1)}
			menu={{ kind: 'player', playerId: row.playerId }}
		>
			<td className={CELL}>
				{/* what the feed's player names open, minus the group colour: a results row spans servers and
				    matches, so there is no roster to colour it against. The menu is on the row */}
				<button
					type="button"
					className="font-medium hover:underline"
					{...RC.windowAttrs({
						windowId: WINDOW_ID.enum['player-details'],
						arg: { playerId: row.playerId },
						frame: 'attach',
						preload: true,
					})}
				>
					{row.username ? <PlayerName username={row.username} tag={row.tag} tagClassName="font-light" /> : row.playerId}
				</button>
			</td>
			{group !== undefined && (
				<td className={CELL}>
					{group && (
						<span className="inline-flex items-center gap-1.5">
							<span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: group.color }} />
							{group.name}
						</span>
					)}
				</td>
			)}
			<td className={ID_CELL}>{row.steamId && <CopyId title={I18n.ambient.text(SM_Msgs.copyIdHint('steam'))} id={row.steamId} />}</td>
			<td className={ID_CELL}>
				<CopyId title={I18n.ambient.text(SM_Msgs.copyIdHint('eos'))} id={row.playerId} />
			</td>
			<td className={NUM_CELL}>{row.matches}</td>
			<td className={NUM_CELL}>{row.chatMessages}</td>
			<td className={CELL}>{MsgFmt.formatDate(row.lastSeen, 'dateTime', undefined, props.timeZone)}</td>
			<td className={NUM_CELL}>{row.incidents}</td>
		</ExpandableRow>
	)
}

export const MATCH_ROW_COLUMNS = 13

export function MatchRow(props: {
	details: MH.MatchDetails
	displayTeamsNormalized: boolean
	events: number
	incidents: number
	setBy: string
	timeZone: string
}) {
	const { details } = props
	const time = MatchSummary.matchTime(details)
	return (
		<ExpandableRow
			rowKey={`match:${details.historyEntryId}`}
			count={props.events}
			columns={MATCH_ROW_COLUMNS}
			menu={{ kind: 'layer', layerIds: [details.layerId], historyEntryIds: [details.historyEntryId] }}
		>
			<td className={ID_CELL}>
				<CopyId
					title={I18n.ambient.text(HistoryMsgs.copyMatchId())}
					id={String(details.historyEntryId)}
					label={`#${details.historyEntryId}`}
				/>
			</td>
			<td className={CELL}>{time ? MsgFmt.formatDate(time, 'dateTime', undefined, props.timeZone) : ''}</td>
			<td className={CELL}>{details.serverId}</td>
			<td className="px-2 py-1 align-top">
				<Atoms.ShortLayerName
					normalized={props.displayTeamsNormalized}
					layerId={details.layerId}
					teamParity={details.ordinal % 2}
					historyEntryId={details.historyEntryId}
					className="text-xs"
				/>
			</td>
			<td className={CELL}>{MatchSummary.outcomeText(details)}</td>
			<td className={CELL}>{MatchSummary.ticketDiffText(details)}</td>
			<td className={CELL}>{MatchSummary.killsText(details)}</td>
			<td className={CELL}>{MatchSummary.killDiffText(details)}</td>
			<td className={CELL}>{MatchSummary.durationText(details)}</td>
			<td className={CELL}>{props.setBy}</td>
			<td className={NUM_CELL}>{props.incidents}</td>
		</ExpandableRow>
	)
}
