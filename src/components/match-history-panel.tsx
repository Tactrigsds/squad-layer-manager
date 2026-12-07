import * as dateFns from 'date-fns'
import * as Icons from 'lucide-react'
import React from 'react'

import { contextMenuSlots } from '@/components/player-context-menu-options'
import { ServerActionMenuItems } from '@/components/server-actions-dropdown'
import { SpoilerRedaction } from '@/components/spoiler-redaction'
import { getTeamsDisplay } from '@/components/teams-display'
import * as Typo from '@/components/typography'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu'
import { Table, TableBody, TableCell as ShadcnTableCell, TableHead as ShadcnTableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import * as ChatPrt from '@/frame-partials/chat.partial'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Browser from '@/lib/browser'
import * as Str from '@/lib/string-utils'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as CHAT_Msgs from '@/messages/chat.messages'
import * as MsgFmt from '@/messages/format'
import * as LH_Msgs from '@/messages/layer-history.messages'
import * as L_Msgs from '@/messages/layer.messages'
import * as MH_Msgs from '@/messages/match-history.messages'
import * as UI_Msgs from '@/messages/ui.messages'
import * as DH from '@/models/display-helpers.models'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import * as LQY from '@/models/layer-queries.models'
import * as L from '@/models/layer.models'
import * as MH from '@/models/match-history.models'
import * as StatsModels from '@/models/stats-panel.models'
import { GlobalSettingsStore, Store as ClientOnlySettingsStore } from '@/systems/client-only-settings.client'
import * as DndKit from '@/systems/dndkit.client'
import { useOpenOrFocusWindow } from '@/systems/draggable-window.client'
import * as LayerQueriesClient from '@/systems/layer-queries.client'
import * as MatchHistoryClient from '@/systems/match-history.client'
import { tr } from '@/systems/messages.client'
import * as PluginsClient from '@/systems/plugins.client'
import * as SquadServerClient from '@/systems/squad-server.client'

import { ConstraintEvalTooltip } from './constraint-matches-indicator'
import type { HistoricalTeamsWindowProps } from './historical-teams-window.helpers'
import LayerContextMenuOptions from './layer-context-menu-options'
import type { LayerHistoryWindowProps } from './layer-history-window.helpers'
import LayerSourceDisplay from './layer-source-display'
import MapLayerDisplay from './map-layer-display'
import { Timer } from './timer'
import { Badge } from './ui/badge'
import { Button } from './ui/button'

void import('@/components/layer-history-window')
void import('@/components/historical-teams-window')

const STD_PADDING = 'px-1.5'

const MAX_PAGES = 30
const MATCH_LIMIT = 8

// Going back to columns costs a relayout and moves what the reader was looking at, so it asks for headroom,
// while stacking only needs the columns to stop fitting. One number both ways would flip on a scrollbar
// arriving or leaving.
const UNSTACK_HEADROOM_PX = 24

/**
 * Whether a match takes a compact block or eight columns, from whether the eight columns fit.
 *
 * What they cost is measured rather than assumed: it is the widest layer and faction names on the page that
 * decide it, and those move with the day being shown and with the density setting. The same two rows want
 * 435px on one page and 669px on another, so any fixed number is wrong on most of them.
 *
 * Measured rather than a container query, too, because the two layouts share their pieces -- the decoration
 * tooltips, the live K/D subscription -- and rendering both to let CSS pick would mount each of those twice.
 */
function useStackedRows(boxRef: React.RefObject<HTMLElement | null>, tableRef: React.RefObject<HTMLElement | null>) {
	const [stacked, setStacked] = React.useState(false)
	const needed = React.useRef(0)

	// `probe` re-prices the columns, which costs a forced layout of the table. Only a render can change that price;
	// a resize changes only what is available.
	const measure = React.useCallback(
		(probe: boolean) => {
			const available = boxRef.current?.clientWidth
			// zero means it is not on screen to measure, which is not news about how wide it is
			if (!available) return
			const table = tableRef.current
			// Only the eight-column layout can price the eight columns; stacked, the table is one cell wide and
			// the last reading stands. The probe restores the width before yielding, so nothing paints mid-probe.
			if (probe && table && !stacked) {
				const restore = table.style.width
				table.style.width = 'min-content'
				needed.current = table.getBoundingClientRect().width
				table.style.width = restore
			}
			if (!needed.current) return
			setStacked(available < needed.current + (stacked ? UNSTACK_HEADROOM_PX : 0))
		},
		[boxRef, tableRef, stacked],
	)

	// after every render, since what the columns cost moves with the rows on the page, not just with the width
	React.useLayoutEffect(() => {
		measure(true)
	})

	React.useLayoutEffect(() => {
		const box = boxRef.current
		if (!box) return
		const observer = new ResizeObserver(() => measure(false))
		observer.observe(box)
		return () => observer.disconnect()
	}, [boxRef, measure])

	return stacked
}

export function MatchHistoryPanelContent(props: { stores: SquadServerFrame.KeyProp }) {
	const globalSettings = Zus.useStore(GlobalSettingsStore)
	const historyState = MatchHistoryClient.useMatchHistoryState(props.stores.squadServer!.serverId)
	const history = historyState.recentMatches
	const [showFullDay, setShowFullDay] = React.useState(false)
	const tableBoxRef = React.useRef<HTMLDivElement>(null)
	const tableRef = React.useRef<HTMLTableElement>(null)
	const stacked = useStackedRows(tableBoxRef, tableRef)
	type MatchesByDate = [string, MH.MatchDetails[]][]
	const [matchesByDate, currentMatchOrdinal] = React.useMemo(() => {
		const matchesByDate: MatchesByDate = []

		// We can't resolve a day of matches without any previous dates to go by so we just skip those
		let firstMatchIndex = history.findIndex((m) => m.startTime)
		if (firstMatchIndex === -1) {
			firstMatchIndex = history.findIndex((m) => m.createdAt)
		}

		const firstMatch: MH.MatchDetails | undefined = history[firstMatchIndex]
		const firstMatchDate = firstMatch?.startTime ?? firstMatch?.createdAt ?? new Date()

		const allDaysSinceFirstMatch = dateFns.eachDayOfInterval({ start: firstMatchDate, end: new Date() })
		for (const day of allDaysSinceFirstMatch.slice(Math.max(0, allDaysSinceFirstMatch.length - MAX_PAGES))) {
			const dayString = dateFns.format(day, 'yyyy-MM-dd')
			matchesByDate.push([dayString, []])
		}

		let lastDate = firstMatchDate
		for (const entry of history.slice(firstMatchIndex)) {
			let date = entry.startTime ?? entry.createdAt
			if (date) lastDate = date
			else date = lastDate
			if (!date) {
				console.warn(`entry ${entry.historyEntryId} filtered out due to missing date`)
				continue
			}

			const dateStr = dateFns.format(date, 'yyyy-MM-dd')
			for (const [key, matches] of matchesByDate) {
				if (key === dateStr) {
					matches.push(entry)
					break
				}
			}
		}

		const currentMatchOrdinal = history[history.length - 1]?.ordinal ?? 0
		return [matchesByDate, currentMatchOrdinal]
	}, [history])

	// -------- Page-based navigation --------
	const [currentPage, setCurrentPage] = React.useState(1)

	const [currentDate, currentEntries] = React.useMemo(() => {
		const [date, entries] = matchesByDate[matchesByDate.length - currentPage] ?? ['', []]
		// On today's page, always include the current in-progress match even if it started yesterday
		if (currentPage === 1) {
			const currentMatch = history[history.length - 1]
			if (currentMatch?.isCurrentMatch && !entries.includes(currentMatch)) {
				return [date, [currentMatch, ...entries]]
			}
		}
		return [date, entries]
	}, [matchesByDate, currentPage, history])

	const historyRef = React.useRef(history)
	const matchesByDateRef = React.useRef(matchesByDate)
	React.useLayoutEffect(() => {
		historyRef.current = history
		matchesByDateRef.current = matchesByDate
	})

	React.useEffect(() => {
		return Zus.resolveReadStore(props.stores.squadServer!).subscribe((state, prevState) => {
			if (state.chat.selectedMatchOrdinal === prevState.chat.selectedMatchOrdinal) return
			const ordinal = state.chat.selectedMatchOrdinal
			if (ordinal === null) {
				setCurrentPage(1)
				return
			}
			const match = historyRef.current.find((m) => m.ordinal === ordinal)
			if (!match) return
			const date = match.startTime ?? match.createdAt
			if (!date) return
			const dateStr = dateFns.format(date, 'yyyy-MM-dd')
			const idx = matchesByDateRef.current.findIndex(([key]) => key === dateStr)
			if (idx === -1) return
			setCurrentPage(matchesByDateRef.current.length - idx)
		})
	}, [props.stores.squadServer])

	const onFirstPage = currentPage === 1
	const totalPages = matchesByDate.length
	const onLastPage = currentPage === totalPages

	const hasMore = onFirstPage && currentEntries.length > MATCH_LIMIT
	const displayedEntries = hasMore && !showFullDay ? currentEntries.slice(currentEntries.length - MATCH_LIMIT) : currentEntries

	// -------- Page navigation --------
	const goToFirstPage = () => {
		setCurrentPage(1)
		setShowFullDay(false)
	}
	const goToPrevPage = () => {
		setCurrentPage((prev) => Math.max(prev - 1, 1))
		setShowFullDay(true)
	}
	const goToNextPage = () => {
		setCurrentPage((prev) => Math.min(prev + 1, totalPages))
		setShowFullDay(true)
	}
	const goToLastPage = () => {
		setCurrentPage(totalPages)
		setShowFullDay(true)
	}

	// -------- Date display helpers --------
	const getDateDisplayText = () => {
		if (!currentDate) return tr.text(MH_Msgs.noMatchesOnAnyDay())

		const date = new Date(currentDate + 'T00:00:00')
		const today = new Date()
		today.setHours(0, 0, 0, 0)

		if (dateFns.isSameDay(date, today)) {
			return tr.text(MH_Msgs.today())
		} else if (dateFns.isSameDay(date, dateFns.subDays(today, 1))) {
			return tr.text(MH_Msgs.yesterday())
		} else {
			return MsgFmt.formatDate(date, 'date')
		}
	}

	return (
		<>
			<CardHeader data-tour="match-history" className="max-phone:flex-wrap max-phone:justify-center max-phone:gap-y-1 max-phone:py-1.5">
				<CardTitle className="max-phone:w-full">{tr.text(MH_Msgs.title())}</CardTitle>
				<span className="flex-1 max-phone:hidden" />
				{/* gap-2 is the header's own gap, so grouping the pager for the tour does not move it */}
				<span data-tour="mh-days" className="flex items-center gap-2 max-phone:flex-wrap max-phone:justify-center max-phone:gap-y-1">
					<span className="fd-grp">
						<Button size="icon-sm" onClick={goToLastPage} disabled={onLastPage}>
							<Icons.ChevronsLeft className="rtl:-scale-x-100" />
						</Button>
						<Button size="icon-sm" onClick={goToNextPage} disabled={onLastPage}>
							<Icons.ChevronLeft className="rtl:-scale-x-100" />
						</Button>
					</span>
					<span className="text-sm font-mono font-normal min-w-[90px] text-center">{getDateDisplayText()}</span>
					<span className="fd-grp">
						<Button size="icon-sm" onClick={goToPrevPage} disabled={onFirstPage}>
							<Icons.ChevronRight className="rtl:-scale-x-100" />
						</Button>
						<Button size="icon-sm" onClick={goToFirstPage} disabled={onFirstPage}>
							<Icons.ChevronsRight className="rtl:-scale-x-100" />
						</Button>
					</span>
				</span>
			</CardHeader>
			<CardContent ref={tableBoxRef} data-tour="match-history" className="p-0 pb-1">
				<Table ref={tableRef} className="[&_th]:h-[calc(var(--row)-2px)] [&_td]:h-[calc(var(--row)-2px)]">
					<TableHeader>
						<TableRow className={cn('font-medium', stacked && 'hidden')}>
							<TableHead className="w-[34px] text-end"></TableHead>
							<TableHead>{tr.text(MH_Msgs.timeColumn())}</TableHead>
							<TableHead>{tr.text(MH_Msgs.layerColumn())}</TableHead>
							<TableHead>{tr.text(L_Msgs.teamName(globalSettings.displayTeamsNormalized ? 'A' : 1))}</TableHead>
							<TableHead className="text-center">{tr.text(MH_Msgs.scoresColumn())}</TableHead>
							<TableHead>{tr.text(L_Msgs.teamName(globalSettings.displayTeamsNormalized ? 'B' : 2))}</TableHead>
							<TableHead className="text-center w-14" title={tr.text(MH_Msgs.layerIndicatorsColumn())}>
								<Icons.Flag className="inline size-3" />
							</TableHead>
							<TableHead className="w-[30px] text-center" title={tr.text(MH_Msgs.setByColumn())}>
								<Icons.User className="inline size-3" />
							</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{currentEntries.length === 0 ? (
							<TableRow>
								<TableCell colSpan={8} className="text-center text-text-3 h-16!">
									{tr.text(MH_Msgs.noMatches())}
								</TableCell>
							</TableRow>
						) : (
							<>
								{hasMore && (
									<TableRow>
										<TableCell colSpan={8} className="text-center">
											<Button variant="ghost" size="sm" onClick={() => setShowFullDay(!showFullDay)} className="text-text-3">
												{tr.text(
													showFullDay ? UI_Msgs.showLess() : MH_Msgs.showMoreMatches(currentEntries.length - MATCH_LIMIT),
												)}
											</Button>
										</TableCell>
									</TableRow>
								)}
								{displayedEntries.map((entry) => (
									<MatchHistoryRow
										key={entry.historyEntryId}
										entry={entry}
										currentMatchOffset={entry.ordinal - currentMatchOrdinal}
										stacked={stacked}
										stores={props.stores}
									/>
								))}
							</>
						)}
					</TableBody>
				</Table>
			</CardContent>
		</>
	)
}

interface MatchHistoryRowProps {
	entry: MH.MatchDetails
	currentMatchOffset: number
	// a compact block instead of eight columns, where the columns do not fit (see useStackedRows)
	stacked: boolean
	stores: SquadServerFrame.KeyProp
}

function MatchHistoryRow({ entry, currentMatchOffset, stacked, stores }: MatchHistoryRowProps) {
	const globalSettings = Zus.useStore(GlobalSettingsStore)
	const openWindow = useOpenOrFocusWindow()
	const serverRolling = !!SquadServerClient.useServerRolling(stores.squadServer!.serverId)
	const selectedMatchOrdinalFromStore = Zus.useStore(stores.squadServer!, (s) => s.chat.selectedMatchOrdinal)
	const showSpoilers = Zus.useStore(stores.squadServer!, SquadServerFrame.Sel.showSpoilers)
	// the current match's tickets, outcome and K/D are spoilers
	const spoilersHidden = entry.isCurrentMatch && !showSpoilers

	// Determine if this match is being viewed in the activity panel
	const isViewingThisMatch =
		selectedMatchOrdinalFromStore === null ? entry.isCurrentMatch : selectedMatchOrdinalFromStore === entry.ordinal

	// the phone layout shows one panel at a time, so there is no queue to drop a match on. A long press opens the
	// context menu instead.
	const phone = Browser.useIsSmallViewport()
	const { ref: dragRef, isDragging } = DndKit.useDraggable(
		{
			type: 'history-entry',
			id: entry.historyEntryId,
		},
		{ disabled: phone },
	)

	// Track mouse down/up to detect clicks vs drags
	const mouseDownPosRef = React.useRef<{ x: number; y: number } | null>(null)

	const handleMouseDown = React.useCallback((e: React.MouseEvent) => {
		if (e.button === 0) {
			// Left click only
			mouseDownPosRef.current = { x: e.clientX, y: e.clientY }
		}
	}, [])

	const handleMouseUp = React.useCallback(
		(e: React.MouseEvent) => {
			if (e.button === 0 && mouseDownPosRef.current) {
				// Left click only
				const dx = e.clientX - mouseDownPosRef.current.x
				const dy = e.clientY - mouseDownPosRef.current.y
				const distance = Math.sqrt(dx * dx + dy * dy)

				// If mouse moved less than 5 pixels, treat as click (not drag)
				if (distance < 5) {
					// Switch to this match's events
					if (entry.isCurrentMatch) {
						void ChatPrt.Actions.setSelectedMatchOrdinal({ chat: stores.squadServer! }, null)
					} else {
						void ChatPrt.Actions.setSelectedMatchOrdinal({ chat: stores.squadServer! }, entry.ordinal)
					}
				}
				mouseDownPosRef.current = null
			}
		},
		[entry.ordinal, entry.isCurrentMatch, stores.squadServer],
	)

	const handleMouseLeave = React.useCallback(() => {
		mouseDownPosRef.current = null
	}, [])
	const statusData = LayerQueriesClient.useLayerItemStatusData(entry.historyEntryId, stores.squadServer)

	const decorations = PluginsClient.useDecorations('match-history:row', {
		serverId: stores.squadServer!.serverId,
		matchId: entry.historyEntryId,
		layerId: entry.layerId,
		ordinal: entry.ordinal,
	})
	const rowTint = topTint(decorations)
	// one icon per level tripped, most severe first, each carrying its own level's alerts. A decoration
	// that named no tint reads as info rather than vanishing.
	const decorationsByTint = React.useMemo(() => {
		const groups = new Map<PluginsClient.Tint, PluginsClient.DecorationEntry[]>()
		for (const deco of decorations) {
			const tint = deco.tint ?? 'info'
			groups.set(tint, [...(groups.get(tint) ?? []), deco])
		}
		return [...groups].toSorted(([a], [b]) => TINT_PRIORITY[b] - TINT_PRIORITY[a])
	}, [decorations])

	const violationDisplayElt = statusData && (
		<ConstraintEvalTooltip
			queriedConstraints={statusData.queriedConstraints}
			matchDescriptors={statusData.matchingDescriptors}
			padEmpty={true}
			layerItem={LQY.getLayerItemForMatchHistoryEntry(entry)}
			itemParity={entry.ordinal}
		/>
	)

	const extraLayerStyles = React.useMemo(() => {
		return DH.getAllExtraStyles(
			entry.layerId,
			entry.ordinal,
			globalSettings.displayTeamsNormalized,
			statusData?.highlightedMatchDescriptors,
		)
	}, [entry.layerId, entry.ordinal, globalSettings.displayTeamsNormalized, statusData?.highlightedMatchDescriptors])

	const layer = L.toLayer(entry.layerId)

	// Build status badge and outcome display
	let statusBadge: React.ReactNode = null
	let outcomeDisp: React.ReactNode = null

	if (entry.isCurrentMatch) {
		// in-progress gets no badge: the gutter's play icon marks it
		if (serverRolling) {
			statusBadge = (
				<Badge variant="info" className="flex items-center whitespace-nowrap">
					<Icons.Loader2 className="me-1 h-3 w-3 animate-spin" />
					<span>{tr.text(MH_Msgs.switchingLayer())}</span>
				</Badge>
			)
		} else if (entry.status === 'post-game') {
			statusBadge = (
				<Badge variant="outline" className="whitespace-nowrap">
					{tr.text(MH_Msgs.postGame())}
				</Badge>
			)
		}
	}

	// Build outcome display if available
	if (spoilersHidden) {
		outcomeDisp = (
			<OutcomeSlot>
				<SpoilerRedaction stores={stores} className="h-4 min-w-[9ch] col-span-full" />
			</OutcomeSlot>
		)
	} else if (entry.status === 'post-game') {
		if (entry.outcome.type === 'draw') {
			outcomeDisp = (
				<OutcomeSlot>
					<span className="col-span-full text-center">{tr.text(MH_Msgs.draw())}</span>
				</OutcomeSlot>
			)
		} else if (entry.outcome.type === 'unknown') {
			outcomeDisp = (
				<OutcomeSlot>
					<span className="col-start-3 text-center">-</span>
				</OutcomeSlot>
			)
		} else {
			// Determine win/loss status
			let team1Status = entry.outcome.type === 'team1' ? 'W' : 'L'
			let team2Status = entry.outcome.type === 'team2' ? 'W' : 'L'
			let team1Tickets = entry.outcome.team1Tickets
			let team2Tickets = entry.outcome.team2Tickets

			if (globalSettings.displayTeamsNormalized && entry.ordinal % 2 === 1) {
				// Swap status if normalized
				;[team1Status, team2Status] = [team2Status, team1Status]
				;[team1Tickets, team2Tickets] = [team2Tickets, team1Tickets]
			}

			outcomeDisp = (
				<OutcomeSlot>
					<span className="text-end">{team1Tickets}</span>{' '}
					<b className={cn('text-center', team1Status === 'W' ? 'text-ok' : 'text-[#ef7c7a]')}>
						{tr.text(MH_Msgs.resultMark(team1Status === 'W'))}
					</b>{' '}
					<span className="text-center">-</span>{' '}
					<b className={cn('text-center', team2Status === 'W' ? 'text-ok' : 'text-[#ef7c7a]')}>
						{tr.text(MH_Msgs.resultMark(team2Status === 'W'))}
					</b>{' '}
					<span className="text-start">{team2Tickets}</span>
				</OutcomeSlot>
			)
		}
	} else if (!entry.isCurrentMatch) {
		outcomeDisp = (
			<OutcomeSlot>
				<span className="col-start-3 text-center">-</span>
			</OutcomeSlot>
		)
	} else {
		outcomeDisp = (
			<React.Suspense fallback={<OutcomeSlot />}>
				<LiveMatchTickets stores={stores} parity={entry.ordinal} normalized={globalSettings.displayTeamsNormalized} />
			</React.Suspense>
		)
	}

	const [leftTeam, rightTeam] = getTeamsDisplay(layer, entry.ordinal, globalSettings.displayTeamsNormalized, extraLayerStyles)

	const gameRuntime =
		entry.startTime && entry.status === 'post-game' && entry.endTime !== 'unknown'
			? entry.endTime.getTime() - entry.startTime.getTime()
			: undefined

	// Determine background color and hover state based on plugin decorations or current match
	let bgColor = ''
	if (isViewingThisMatch && entry.status === 'in-progress') {
		bgColor = '[&>td]:bg-[rgba(95,183,106,0.16)]'
	} else if (isViewingThisMatch) {
		bgColor = '[&>td]:bg-[rgba(91,141,239,0.12)]'
	} else if (rowTint) {
		bgColor = TINT_DISPLAY[rowTint].bg
	}

	const timeDisp = (
		<span data-tour="mh-time" className="inline-block">
			{entry.isCurrentMatch && entry.startTime && entry.status === 'in-progress' && (
				<span className="font-mono font-light">
					<Timer zeros start={entry.startTime.getTime()} />
				</span>
			)}
			{entry.isCurrentMatch && entry.startTime && entry.status === 'post-game' && (
				<span className="font-mono font-light">
					{formatMatchTimeAndDuration(entry.startTime, gameRuntime)}
					{entry.endTime !== 'unknown' && (
						<span className="text-text-3 flex flex-nowrap items-baseline">
							+<Timer start={entry.endTime.getTime()} className="font-mono" />
						</span>
					)}
				</span>
			)}
			{!entry.isCurrentMatch && entry.startTime && (
				<span className="font-mono font-light">{formatMatchTimeAndDuration(entry.startTime, gameRuntime)}</span>
			)}
			{!entry.startTime && <span>-</span>}
		</span>
	)

	const gutterMarker = (
		<>
			{isViewingThisMatch && <Icons.Eye className="size-[11px] text-[#6ea8ff]" />}
			{entry.isCurrentMatch && entry.status === 'in-progress' ? (
				<>
					<Icons.Play aria-hidden className="size-[11px] text-ok" />
					<span className="sr-only">{tr.text(MH_Msgs.inProgress())}</span>
				</>
			) : entry.isCurrentMatch && entry.status === 'post-game' ? (
				<Icons.Check className="size-[11px]" />
			) : (
				currentMatchOffset.toString()
			)}
		</>
	)

	const kd = spoilersHidden ? (
		<KdPlaceholder />
	) : entry.isCurrentMatch ? (
		<React.Suspense fallback={<KdPlaceholder />}>
			<LiveMatchKd stores={stores} parity={entry.ordinal} normalized={globalSettings.displayTeamsNormalized} />
		</React.Suspense>
	) : entry.combatStats ? (
		<MatchKd stats={entry.combatStats} parity={entry.ordinal} normalized={globalSettings.displayTeamsNormalized} />
	) : (
		<KdPlaceholder />
	)
	const matchKd = (
		<span data-tour="mh-kd" className="inline-flex">
			{kd}
		</span>
	)
	const setBy = (
		<span data-tour="mh-set-by" className="inline-flex">
			<LayerSourceDisplay source={entry.layerSource} />
		</span>
	)

	const decorationIcons = decorationsByTint.map(([tint, decos]) => (
		<Tooltip key={tint}>
			<TooltipTrigger asChild>
				<Button variant="ghost" size="icon-sm" className={TINT_DISPLAY[tint].text}>
					{React.createElement(TINT_DISPLAY[tint].icon, { className: 'size-3' })}
				</Button>
			</TooltipTrigger>
			<TooltipContent className="w-auto max-w-sm overflow-y-auto p-0 border-0 bg-transparent shadow-none flex flex-col gap-1">
				{decos.map((deco) => (
					<Alert key={deco.regKey} variant={TINT_DISPLAY[tint].variant} className="w-full">
						{deco.title && (
							<AlertTitle className="flex items-center space-x-2">
								{React.createElement(TINT_DISPLAY[tint].icon, { className: 'h-4 w-4 me-2' })}
								{deco.title}
							</AlertTitle>
						)}
						{deco.body && <AlertDescription>{deco.body}</AlertDescription>}
					</Alert>
				))}
			</TooltipContent>
		</Tooltip>
	))

	return (
		<ContextMenu key={entry.historyEntryId}>
			<ContextMenuTrigger asChild>
				<TableRow
					title={tr.text(MH_Msgs.rowActions())}
					// dnd-kit's accessibility plugin stamps role="button" on any draggable that has no role of
					// its own, which would make this <tr> a button wrapping <td> cells: invalid, and it drops the
					// row out of the table's accessibility tree. Declaring the real role keeps dnd-kit off it.
					role="row"
					data-tour="mh-row"
					data-tour-current={entry.isCurrentMatch || undefined}
					ref={phone ? undefined : dragRef}
					data-is-dragging={isDragging}
					onMouseDown={handleMouseDown}
					onMouseUp={handleMouseUp}
					onMouseLeave={handleMouseLeave}
					className={cn(
						Typo.LayerText,
						'whitespace-nowrap data-[is-dragging=true]:outline-solid group select-none',
						phone ? 'cursor-pointer [-webkit-touch-callout:none]' : 'cursor-grab',
						bgColor,
					)}
				>
					{stacked ? (
						<TableCell colSpan={8} className="h-auto! whitespace-nowrap px-2 py-1.5">
							{/* What the match was, then how it went. The gutter marks the whole match rather than its first
								    line, so it sits beside both and centres against them. */}
							<div className="flex items-stretch gap-2 [contain:inline-size]">
								{/* the two 11px glyphs of a live match being watched, which is the widest a marker gets. A fixed
									    width rather than a spacing step, because the step moves with the density setting and the glyphs do not */}
								<span className="w-[24px] shrink-0 flex justify-end items-center gap-0.5 text-text-3 font-mono text-xs">
									{gutterMarker}
								</span>
								<div className="flex-1 min-w-0 flex flex-col gap-1">
									<div className="flex items-center gap-2 min-w-0">
										<span className="flex-1 min-w-0 truncate">
											<MapLayerDisplay layer={layer.Layer!} extraLayerStyles={extraLayerStyles} />
										</span>
										<span className="shrink-0 flex items-center">
											{decorationIcons}
											{violationDisplayElt}
											{setBy}
										</span>
										<span className="shrink-0 text-xs">{timeDisp}</span>
									</div>
									{/* the teams and the result each wrap as a unit, so a narrow panel puts the result on its own line
									    rather than clipping the faction names */}
									<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 min-w-0">
										<span className="flex flex-wrap items-center gap-x-1.5 min-w-0 max-w-full">
											<span className="flex items-center gap-x-1.5 min-w-0 max-w-full">
												<span className="min-w-0 truncate">{leftTeam}</span>
												<span className="shrink-0 text-pri">{tr.text(MH_Msgs.versus())}</span>
											</span>
											<span className="min-w-0 max-w-full truncate">{rightTeam}</span>
										</span>
										{/* the column layout lines outcomes up across rows and reserves the K/D badge's room; a lone
										    result needs neither */}
										<span className="ms-auto flex items-center gap-2 [&_[data-mh-outcome]]:flex [&_[data-mh-outcome]]:gap-x-[0.5ch] [&_[data-kd-placeholder]]:hidden">
											{statusBadge}
											{outcomeDisp}
											{matchKd}
										</span>
									</div>
								</div>
							</div>
						</TableCell>
					) : (
						<>
							<TableCell className="font-mono text-xs relative text-end">
								<div className="opacity-0 group-data-[is-editing=true]:group-hover:opacity-100 absolute inset-0 flex items-center justify-end pe-1.5">
									<Icons.GripVertical className="h-4 w-4" />
								</div>
								<div className="group-data-[is-editing=true]:group-hover:opacity-0 flex justify-end items-center gap-0.5 text-text-3">
									{gutterMarker}
								</div>
							</TableCell>
							<TableCell className="text-xs">{timeDisp}</TableCell>
							<TableCell>
								<MapLayerDisplay layer={layer.Layer!} extraLayerStyles={extraLayerStyles} />
							</TableCell>
							<TableCell>{leftTeam}</TableCell>
							<TableCell className="text-center">
								<div className="flex items-center justify-center gap-2">
									{statusBadge}
									{outcomeDisp}
									{matchKd}
								</div>
							</TableCell>
							<TableCell>{rightTeam}</TableCell>

							<TableCell className="text-center">
								<div className="flex flex-row flex-nowrap group-data-[is-dragging=true]:invisible">
									{decorationIcons}
									{violationDisplayElt}
								</div>
							</TableCell>

							<TableCell>
								<span className="w-full flex justify-center">{setBy}</span>
							</TableCell>
						</>
					)}
				</TableRow>
			</ContextMenuTrigger>
			<ContextMenuContent>
				{entry.isCurrentMatch && (
					<>
						<ServerActionMenuItems stores={stores} slots={contextMenuSlots} />
						<ContextMenuSeparator />
					</>
				)}
				<LayerContextMenuOptions layerIds={[entry.layerId]} historyEntryIds={[entry.historyEntryId]} labelled={entry.isCurrentMatch} />
				<ContextMenuSeparator />
				<ContextMenuItem
					onClick={() =>
						openWindow(WINDOW_ID.enum['layer-history'], {
							serverId: entry.serverId,
							layerId: entry.layerId,
							itemId: entry.lqItemId ?? undefined,
							matchId: entry.historyEntryId,
						} satisfies LayerHistoryWindowProps)
					}
				>
					<Icons.History />
					{tr.text(LH_Msgs.viewHistory())}
				</ContextMenuItem>
				{!entry.isCurrentMatch && (
					<>
						<ContextMenuItem onClick={() => ChatPrt.Actions.showHistoricalTeams({ chat: stores.squadServer! }, entry.ordinal)}>
							<Icons.Users />
							{tr.text(CHAT_Msgs.showTeams())}
						</ContextMenuItem>
						<ContextMenuItem
							onClick={() => openWindow(WINDOW_ID.enum['historical-teams'], { match: entry } satisfies HistoricalTeamsWindowProps)}
						>
							<Icons.AppWindow />
							{tr.text(CHAT_Msgs.openTeamsInWindow())}
						</ContextMenuItem>
					</>
				)}
			</ContextMenuContent>
		</ContextMenu>
	)
}

// the current match's tickets as the server last reported them, in the row's team order
function LiveMatchTickets(props: { stores: SquadServerFrame.KeyProp; parity: number; normalized: boolean }) {
	const squadServer = props.stores.squadServer!
	const serverId = squadServer.serverId
	const tickets = Zus.useStore_Susp(
		squadServer,
		MatchHistoryClient.currentMatch$(serverId),
		MatchHistoryClient.recentMatches$(serverId),
		ClientOnlySettingsStore,
		StatsModels.Sel.liveTickets,
	)
	if (!tickets) return <OutcomeSlot />
	const [left, right] = props.normalized && props.parity % 2 === 1 ? [tickets[1], tickets[0]] : tickets
	return (
		<OutcomeSlot label={tr.text(MH_Msgs.tickets())}>
			<span className="text-end">{left}</span> <span className="col-start-3 text-center">-</span>{' '}
			<span className="col-start-5 text-start">{right}</span>
		</OutcomeSlot>
	)
}

// One grid for every kind of outcome: tickets, result marks and the dash take the same tracks in every row, so they
// line up down the column. The minimums fit three-digit tickets and one-character marks. The spaces between items take
// no room in a grid, and keep the text readable when copied or read aloud.
function OutcomeSlot(props: { label?: string; children?: React.ReactNode }) {
	return (
		<span
			data-tour="mh-outcome"
			data-mh-outcome
			aria-label={props.label}
			className="inline-grid shrink-0 grid-cols-[minmax(3ch,auto)_minmax(1ch,auto)_minmax(1ch,auto)_minmax(1ch,auto)_minmax(3ch,auto)] items-center gap-x-[1ch] font-mono whitespace-nowrap"
		>
			{props.children}
		</span>
	)
}

// The match in progress has no stored tally yet, so its row counts the live feed as it plays.
function LiveMatchKd(props: { stores: SquadServerFrame.KeyProp; parity: number; normalized: boolean }) {
	const squadServer = props.stores.squadServer!
	const serverId = squadServer.serverId
	const stats = Zus.useStore_Susp(
		squadServer,
		MatchHistoryClient.currentMatch$(serverId),
		MatchHistoryClient.recentMatches$(serverId),
		ClientOnlySettingsStore,
		StatsModels.Sel.liveCombatStats,
	)
	if (!stats) return <KdPlaceholder />
	return <MatchKd stats={stats} parity={props.parity} normalized={props.normalized} />
}

// A match's scoreline in one number: the K/D of the team that came out ahead, coloured for and pointing at that
// team. Everything it is drawn from is in the tooltip.
function MatchKd(props: { stats: MH.MatchCombatStats; parity: number; normalized: boolean }) {
	if (!MH.hasCombat(props.stats)) return <KdPlaceholder />
	const sides = MH.getDisplayedTeamOrder(props.parity, props.normalized).map((normedTeam) => {
		const teamId = MH.getDenormedTeamId(normedTeam, props.parity)
		return {
			teamId,
			label: tr.text(L_Msgs.teamName(props.normalized ? normedTeam : teamId)),
			color: DH.getTeamColor(teamId, props.parity, props.normalized),
			stats: teamId === 1 ? props.stats.team1 : props.stats.team2,
		}
	})
	const [start, end] = sides
	const favoursStart = kdOf(start.stats) >= kdOf(end.stats)
	const favoured = favoursStart ? start : end

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<span
					// the tint follows the number, so the badge reads as the favoured team's without a second colour to keep in sync
					style={{ color: favoured.color, backgroundColor: 'color-mix(in oklab, currentColor 14%, transparent)' }}
					className={KD_BADGE_CLASS}
				>
					{/* both chevrons always take their space, and the ratio a fixed minimum, so every badge is one width */}
					<Icons.ChevronLeft className={cn('rtl:-scale-x-100', !favoursStart && 'invisible')} />
					<span className="min-w-[4ch] text-center">{Str.formatRatio(favoured.stats.kills, favoured.stats.deaths)}</span>
					<Icons.ChevronRight className={cn('rtl:-scale-x-100', favoursStart && 'invisible')} />
				</span>
			</TooltipTrigger>
			<TooltipContent>
				<table className="font-mono text-xs border-separate border-spacing-x-3 border-spacing-y-0.5 -mx-1">
					<thead>
						<tr>
							<th className="text-start font-medium text-text-3">{tr.text(MH_Msgs.scoreline())}</th>
							{sides.map((side) => (
								<th key={side.teamId} className="text-end font-semibold" style={{ color: side.color }}>
									{side.label}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{SCORELINE_ROWS.map((row) => (
							<tr key={row.key}>
								<th className="text-start font-normal text-text-2">{tr.text(row.label())}</th>
								{sides.map((side) => (
									<td key={side.teamId} className="text-end tabular-nums">
										{row.value(side.stats)}
									</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</TooltipContent>
		</Tooltip>
	)
}

const KD_BADGE_CLASS = 'inline-flex items-center gap-px h-4 px-1 rounded-sm font-mono text-[11px] [&_svg]:size-2.5'

// takes a badge's room in a match with no K/D to show, so the outcome and badge pair is one width in every row
function KdPlaceholder() {
	return (
		<span aria-hidden data-kd-placeholder className={cn(KD_BADGE_CLASS, 'invisible')}>
			<Icons.ChevronLeft />
			<span className="min-w-[4ch]" />
			<Icons.ChevronRight />
		</span>
	)
}

const SCORELINE_ROWS = [
	{ key: 'kd', label: MH_Msgs.kdRatio, value: (stats: MH.TeamCombatStats) => Str.formatRatio(stats.kills, stats.deaths) },
	{ key: 'wd', label: MH_Msgs.woundRatio, value: (stats: MH.TeamCombatStats) => Str.formatRatio(stats.wounds, stats.deaths) },
	{ key: 'kills', label: MH_Msgs.killsDealt, value: (stats: MH.TeamCombatStats) => stats.kills },
	{ key: 'wounds', label: MH_Msgs.woundsDealt, value: (stats: MH.TeamCombatStats) => stats.wounds },
	{ key: 'deaths', label: MH_Msgs.deathsSuffered, value: (stats: MH.TeamCombatStats) => stats.deaths },
]

function kdOf(stats: MH.TeamCombatStats) {
	return stats.deaths === 0 ? (stats.kills > 0 ? Infinity : 0) : stats.kills / stats.deaths
}

const TINT_DISPLAY = {
	violation: {
		icon: Icons.AlertOctagon,
		variant: 'destructive',
		text: 'text-[#ef7c7a]',
		bg: '[&>td]:bg-[rgba(210,65,63,0.10)]',
	},
	warn: {
		icon: Icons.AlertTriangle,
		variant: 'warning',
		text: 'text-warn',
		bg: '[&>td]:bg-[rgba(224,180,58,0.08)]',
	},
	info: { icon: Icons.Info, variant: 'info', text: 'text-info', bg: '[&>td]:bg-[rgba(91,141,239,0.08)]' },
} satisfies Record<PluginsClient.Tint, { icon: unknown; variant: 'destructive' | 'warning' | 'info'; text: string; bg: string }>

const TINT_PRIORITY: Record<PluginsClient.Tint, number> = { violation: 3, warn: 2, info: 1 }

function topTint(decorations: PluginsClient.Decoration[]): PluginsClient.Tint | undefined {
	let top: PluginsClient.Tint | undefined
	for (const deco of decorations) {
		if (deco.tint && (!top || TINT_PRIORITY[deco.tint] > TINT_PRIORITY[top])) top = deco.tint
	}
	return top
}

function TableHead({ className = '', ...props }: React.ComponentProps<typeof ShadcnTableHead>) {
	return <ShadcnTableHead className={`${STD_PADDING} ${className}`} {...props} />
}

function TableCell({ className = '', ...props }: React.ComponentProps<typeof ShadcnTableCell>) {
	return <ShadcnTableCell className={`${STD_PADDING} ${className}`} {...props} />
}

function formatMatchTimeAndDuration(startTime: Date, gameRuntime?: number) {
	const formattedStartTime = MsgFmt.formatDate(startTime, 'clock')

	// Calculate time difference from now
	const difference = dateFns.differenceInHours(new Date(), startTime)
	const ago = tr.text(
		difference === 0
			? MH_Msgs.minutesAgo(Math.floor(dateFns.differenceInMinutes(new Date(), startTime)))
			: MH_Msgs.hoursAgo(Math.floor(difference)),
	)

	const matchLengthMinutes = gameRuntime !== undefined ? Math.max(1, Math.round(gameRuntime / (1000 * 60))) : undefined
	return (
		<span
			title={tr.text(
				matchLengthMinutes !== undefined ? MH_Msgs.startedAndLasted(ago, matchLengthMinutes) : MH_Msgs.startedUnknownLength(ago),
			)}
		>
			{formattedStartTime}
			<span className="text-text-3">({gameRuntime !== undefined ? MsgFmt.formatIntervalCompact(gameRuntime) : '???'})</span>
		</span>
	)
}
