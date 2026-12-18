import { useQuery } from '@tanstack/react-query'
import * as Icons from 'lucide-react'
import React from 'react'

import EventFilterSelect from '@/components/event-filter-select'
import { FeedList } from '@/components/feed/feed-list'
import HistoricalMatchBanner from '@/components/historical-match-banner'
import HistoricalTeamsView from '@/components/historical-teams-view'
import { RedactionNotice } from '@/components/redaction-notice'
import ServerChatBox from '@/components/server-chat-box'
import { SubtreeFindBar } from '@/components/subtree-find-bar'
import { Button } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useSubtreeFind } from '@/components/use-subtree-find'
import VoteBox from '@/components/vote-box'
import { WrapLinesToggle } from '@/components/wrap-lines-toggle'
import * as ChatPrt from '@/frame-partials/chat.partial'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Browser from '@/lib/browser'
import { useTailingScroll } from '@/lib/use-tailing-scroll'
import { cn } from '@/lib/utils.ts'
import * as Zus from '@/lib/zustand'
import * as CHAT_Msgs from '@/messages/chat.messages'
import * as CHAT from '@/models/chat.models'
import * as ER from '@/models/event-redaction.models'
import type * as MH from '@/models/match-history.models'
import { useZIndex, ZI_OFFSETS } from '@/models/zindex.models.ts'
import * as MatchHistoryClient from '@/systems/match-history.client'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'
import * as SquadServerClient from '@/systems/squad-server.client'

import { ServerUnreachable } from './server-offline-display.tsx'

function ServerChatEvents(props: {
	className?: string
	filteredEvents: CHAT.EventEnriched[] | null
	connectionError?: CHAT.ConnectionErrorEvent | null
	synced: boolean
	isLoadingHistorical: boolean
	stores: SquadServerFrame.KeyProp
}) {
	const selectedMatchOrdinal = Zus.useStore(props.stores.squadServer!, (s) => s.chat.selectedMatchOrdinal)
	const wrapLines = Zus.useStore(props.stores.squadServer!, (s) => s.chat.wrapLines)

	const { scrollAreaRef, contentRef: eventsContainerRef, showScrollButton, scrollToBottom } = useTailingScroll()
	const synced = props.synced
	const connectionError = props.connectionError

	// a match opens at its end, whichever way the reader arrived at it
	React.useEffect(() => {
		scrollToBottom()
	}, [selectedMatchOrdinal, scrollToBottom])

	// the loading overlay covers the scroll affordance, not the other way round
	const loaderZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)
	const scrollToBottomZIndex = loaderZIndex - 1
	const feedControlsZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)
	const { stores: findStores, scopeRef: findScopeRef } = useSubtreeFind()

	// "Selected Only" has nothing to match against until the teams panel has a selection, so the feed is
	// reduced to the pinned match markers. say why rather than looking broken
	const noPlayersSelected = Zus.useStore(
		props.stores.squadServer!,
		(s: SquadServerFrame.State) => s.chat.selectedOnly && SquadServerFrame.Sel.settledSelectedPlayerIds(s).size === 0,
	)

	return (
		<div ref={findScopeRef} className={cn(props.className, 'h-full relative flex flex-col @container')}>
			<div style={{ zIndex: feedControlsZIndex }} className="absolute inset-e-3 max-w-[calc(100%-1.5rem)] top-1 flex items-start gap-1">
				<SubtreeFindBar stores={findStores} />
				<WrapLinesToggle
					wrap={wrapLines}
					onToggle={() => ChatPrt.Actions.setWrapLines({ chat: props.stores.squadServer! }, !wrapLines)}
					className="h-7 w-7 shrink-0 max-phone:size-(--ctl-sm) shadow-md"
				/>
				{selectedMatchOrdinal === null && <VoteBox stores={props.stores} className="max-w-[calc(100cqw-5rem)]" />}
			</div>
			{!synced && selectedMatchOrdinal === null && (
				<div style={{ zIndex: loaderZIndex }} className="absolute inset-0 bg-panel/80 flex items-center justify-center">
					<span className="fd-spin size-6!" />
				</div>
			)}
			{selectedMatchOrdinal !== null && props.isLoadingHistorical && (
				<div style={{ zIndex: loaderZIndex }} className="absolute inset-0 bg-panel/80 flex items-center justify-center">
					<span className="fd-spin size-6!" />
				</div>
			)}
			<HistoricalMatchBanner stores={props.stores} className="flex-shrink-0" />
			<ScrollArea ref={scrollAreaRef} className="flex-1 min-h-0">
				{/* it's important that the only things which can significantly resize the scrollarea are in this container, otherwise the autoscroll will break */}
				<div
					ref={eventsContainerRef}
					data-tour="activity-feed"
					data-synced={synced ? '' : undefined}
					data-nowrap={wrapLines ? undefined : 'scroll'}
					className={cn('flex flex-col gap-px pe-3 min-h-0', wrapLines ? 'w-full [contain:inline-size]' : 'w-max min-w-full')}
				>
					{noPlayersSelected && <div className="text-text-3 text-sm text-center py-6">{tr.text(CHAT_Msgs.noPlayersSelected())}</div>}
					{!noPlayersSelected && props.filteredEvents && props.filteredEvents.length === 0 && (
						<div className="text-text-3 text-sm text-center py-6">
							{tr.text(CHAT_Msgs.noEventsYet(selectedMatchOrdinal === null ? 'current' : 'historical'))}
						</div>
					)}
					<FeedList events={props.filteredEvents} stores={props.stores} />
					{connectionError && (
						<div className="flex gap-2 py-1 text-destructive">
							{connectionError.code === 'CONNECTION_LOST' ? (
								<Icons.Loader2 className="h-4 w-4 animate-spin flex-shrink-0" />
							) : (
								<Icons.WifiOff className="h-4 w-4 flex-shrink-0" />
							)}
							<span className="text-xs">
								{connectionError.code === 'CONNECTION_LOST'
									? tr.text(CHAT_Msgs.connectionLost())
									: tr.text(CHAT_Msgs.reconnectionFailed())}
							</span>
						</div>
					)}
				</div>
			</ScrollArea>
			{showScrollButton && (
				<Button
					onClick={() => scrollToBottom()}
					size="sm"
					style={{ zIndex: scrollToBottomZIndex }}
					className="absolute bottom-0 inset-s-0 inset-e-0 w-full"
					title={tr.text(CHAT_Msgs.scrollToBottom())}
				>
					<Icons.ChevronDown />
					<span className="text-xs">{tr.text(CHAT_Msgs.scrollToBottom())}</span>
				</Button>
			)}
		</div>
	)
}

// the teams view of the historical match the panel has selected
function SelectedMatchTeams(props: { stores: SquadServerFrame.KeyProp; events: CHAT.EventEnriched[] | null }) {
	const squadServer = props.stores.squadServer!
	const serverId = squadServer.serverId
	const match = Zus.useStore_Susp(
		squadServer,
		MatchHistoryClient.currentMatch$(serverId),
		MatchHistoryClient.recentMatches$(serverId),
		ChatPrt.Sel.displayMatch,
	)
	if (!match || !props.events) return null
	return <HistoricalTeamsView stores={{ ...props.stores, historicalTeams: squadServer }} match={match} events={props.events} />
}

function ServerCounts(props: { stores: SquadServerFrame.KeyProp }) {
	const serverId = props.stores.squadServer!.serverId
	const serverInfoStatusRes = SquadServerClient.useServerInfoRes(serverId)
	const playerCount = Zus.useStore(props.stores.squadServer!, (s) =>
		s.chat.chatState.synced && !s.chat.chatState.connectionError ? s.chat.chatState.interpolatedState.players.size : null,
	)
	const tickRate = SquadServerClient.useTickRate(serverId)
	const tickRateThresholds = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.tickRateThresholds)

	if (serverInfoStatusRes.code !== 'ok') return <ServerUnreachable statusRes={serverInfoStatusRes} />

	const serverInfo = serverInfoStatusRes.data
	// flag degraded tick rate with color, using the admin-configured thresholds
	const tickRateColor =
		tickRate == null || !tickRateThresholds
			? undefined
			: tickRate >= tickRateThresholds.good
				? 'text-ok'
				: tickRate >= tickRateThresholds.warning
					? 'text-warn'
					: 'text-danger'

	const count = 'inline-flex items-center gap-[3px] font-mono font-normal text-xs text-text-3 whitespace-nowrap [&_svg]:size-3'
	return (
		<div className="inline-flex shrink-0 gap-x-2 items-center">
			<span className={count} title={tr.text(CHAT_Msgs.playersOnline())} aria-label={tr.text(CHAT_Msgs.playersOnline())}>
				<Icons.Users />
				{playerCount ?? '?'}/{serverInfo.maxPlayerCount}
			</span>
			<span className={count} title={tr.text(CHAT_Msgs.playersInQueue())} aria-label={tr.text(CHAT_Msgs.playersInQueue())}>
				<Icons.Hourglass />
				{serverInfo.queueLength}/{serverInfo.maxQueueLength}
			</span>
			{tickRate != null && (
				<span className={count} title={tr.text(CHAT_Msgs.serverTickRate())} aria-label={tr.text(CHAT_Msgs.serverTickRate())}>
					<Icons.Activity />
					<span className={tickRateColor}>{tickRate.toFixed(1)}</span>
				</span>
			)}
		</div>
	)
}

export default function ServerActivityPanel(props: { stores: SquadServerFrame.KeyProp }) {
	const stores = props.stores
	const synced = Zus.useStore(stores.squadServer!, (s) => s.chat.chatState.synced)
	const connectionError = Zus.useStore(stores.squadServer!, (s) => s.chat.chatState.connectionError)
	const selectedMatchOrdinal = Zus.useStore(stores.squadServer!, (s) => s.chat.selectedMatchOrdinal)
	const historicalView = Zus.useStore(stores.squadServer!, ChatPrt.Sel.historicalView)
	const serverId = stores.squadServer!.serverId
	const phone = Browser.useIsSmallViewport()
	const recentMatches = MatchHistoryClient.useRecentMatches(serverId)
	const currentMatch = MatchHistoryClient.useCurrentMatch(serverId)
	// Fetch historical events when viewing a past match
	const historicalEventsQuery = useQuery(MatchHistoryClient.matchEventsQueryOptions(serverId, selectedMatchOrdinal))

	// Reset to current match when a new match starts
	const prevCurrentMatchId = React.useRef<number | undefined>(undefined)
	React.useEffect(() => {
		if (currentMatch?.historyEntryId !== prevCurrentMatchId.current && currentMatch?.historyEntryId !== undefined) {
			const hadPreviousMatch = prevCurrentMatchId.current !== undefined
			prevCurrentMatchId.current = currentMatch?.historyEntryId
			// Reset to current match when a new match begins (but not on initial load)
			const currentSelectedOrdinal = Zus.getState(stores.squadServer!).chat.selectedMatchOrdinal
			if (hadPreviousMatch && currentSelectedOrdinal !== null) {
				void ChatPrt.Actions.setSelectedMatchOrdinal({ chat: stores.squadServer! }, null)
			}
		}
	}, [currentMatch?.historyEntryId, stores.squadServer])

	const displayMatch = Zus.useStore_Susp(
		stores.squadServer!,
		MatchHistoryClient.currentMatch$(serverId),
		MatchHistoryClient.recentMatches$(serverId),
		ChatPrt.Sel.displayMatch,
	)

	// Event filtering logic
	const liveFilter = React.useMemo(() => CHAT.createBufferFilter({ groupBursts: true }), [])

	const eventFilterState = Zus.useStore(stores.squadServer!, (s) => s.chat.secondaryFilterState)
	const selectedOnly = Zus.useStore(stores.squadServer!, ChatPrt.Sel.selectedOnly)
	const selectedPlayerIds = Zus.useStore(stores.squadServer!, SquadServerFrame.Sel.settledSelectedPlayerIds)
	// the selection only enters the filter when selectedOnly is set, so selection churn doesn't refilter otherwise
	const filterSelection = selectedOnly ? selectedPlayerIds : undefined

	const historicalEvents = selectedMatchOrdinal !== null ? historicalEventsQuery.data?.events : undefined
	const filteredEvents = React.useMemo(
		() =>
			historicalEvents
				? CHAT.groupBursts(
						historicalEvents.filter((event) =>
							CHAT.showEventInFeed(event, eventFilterState, { selectedPlayerIds: filterSelection, selectedOnly }),
						),
					)
				: null,
		[historicalEvents, eventFilterState, selectedOnly, filterSelection],
	)

	const liveMatchId = displayMatch?.historyEntryId
	const liveFilteredEvents = Zus.useStore(
		stores.squadServer!,
		React.useCallback(
			(s: SquadServerFrame.State) => {
				if (selectedMatchOrdinal !== null) return null // Using historical events instead
				if (!s.chat.chatState.synced || liveMatchId === undefined) return null

				const eventFilterState = s.chat.secondaryFilterState
				const selectedOnly = s.chat.selectedOnly
				const selectedPlayerIds = SquadServerFrame.Sel.settledSelectedPlayerIds(s)
				// the selection only enters the filter when selectedOnly is set, so selection churn doesn't rescan otherwise
				return liveFilter(
					s.chat.chatState,
					(event) =>
						event.matchId === liveMatchId && CHAT.showEventInFeed(event, eventFilterState, { selectedPlayerIds, selectedOnly }),
					[liveMatchId, eventFilterState, selectedOnly, selectedOnly ? selectedPlayerIds : null],
				)
			},
			[liveMatchId, selectedMatchOrdinal, liveFilter],
		),
	)

	const finalFilteredEvents = selectedMatchOrdinal !== null ? filteredEvents : liveFilteredEvents

	const canGoPrevious = React.useMemo(() => {
		if (!recentMatches.length) return false
		const currentOrdinal = selectedMatchOrdinal ?? currentMatch?.ordinal
		if (currentOrdinal === undefined) return false
		return recentMatches[0].ordinal < currentOrdinal
	}, [selectedMatchOrdinal, currentMatch, recentMatches])

	const canGoNext = React.useMemo(() => {
		if (!currentMatch) return false
		const currentOrdinal = selectedMatchOrdinal ?? currentMatch.ordinal
		return currentOrdinal < currentMatch.ordinal
	}, [selectedMatchOrdinal, currentMatch])

	const handlePrevious = React.useCallback(() => {
		if (!currentMatch || !Array.isArray(recentMatches)) return
		const state = Zus.getState(stores.squadServer!)
		const currentOrdinal = state.chat.selectedMatchOrdinal ?? currentMatch.ordinal
		if (currentOrdinal === undefined) return
		const currentIndex = recentMatches.findIndex((m: MH.MatchDetails) => m.ordinal === currentOrdinal)
		if (currentIndex > 0) {
			void ChatPrt.Actions.setSelectedMatchOrdinal({ chat: stores.squadServer! }, recentMatches[currentIndex - 1].ordinal)
		}
	}, [currentMatch, recentMatches, stores.squadServer])

	const handleNext = React.useCallback(() => {
		if (!currentMatch || !Array.isArray(recentMatches)) return
		const state = Zus.getState(stores.squadServer!)
		const currentOrdinal = state.chat.selectedMatchOrdinal ?? currentMatch.ordinal
		if (currentOrdinal === undefined) return
		const currentIndex = recentMatches.findIndex((m: MH.MatchDetails) => m.ordinal === currentOrdinal)
		if (currentIndex < recentMatches.length - 1) {
			void ChatPrt.Actions.setSelectedMatchOrdinal({ chat: stores.squadServer! }, recentMatches[currentIndex + 1].ordinal)
		} else {
			// Go to current match
			void ChatPrt.Actions.setSelectedMatchOrdinal({ chat: stores.squadServer! }, null)
		}
	}, [currentMatch, recentMatches, stores.squadServer])

	const mayBeRedacted = RbacClient.usePermsCheck(ER.viewAllReq(serverId)) !== null && CHAT.showsAppEvents(eventFilterState)
	const eventFilter = (
		// the header wraps on the filter's icon-only width, so the filter stays on the line and gives up its label first
		<span data-tour="activity-filter" className="inline-flex min-w-14 max-w-max flex-[999_1_3.5rem] items-center gap-1.5">
			{mayBeRedacted && <RedactionNotice />}
			<EventFilterSelect
				className="min-w-0"
				value={eventFilterState}
				onValueChange={(value) => ChatPrt.Actions.setSecondaryFilterState({ chat: stores.squadServer! }, value)}
				selectedOnly={selectedOnly}
				onSelectedOnlyChange={(value) => ChatPrt.Actions.setSelectedOnly({ chat: stores.squadServer! }, value)}
			/>
		</span>
	)
	// a phone's header is one line, so the filter moves beside the channel picker while the chat box shows
	const filterInChatBox = phone && selectedMatchOrdinal === null

	return (
		// a labelled region so the feed is a landmark users (and tests) can jump to, rather than an anonymous div
		// that only reads as a pile of text. Named directly rather than by its title, which is down to the icon
		// alone once the panel is narrow.
		<Card
			role="region"
			aria-label={tr.text(CHAT_Msgs.activityTitle())}
			data-tour="activity-panel"
			className="flex flex-col h-full min-h-0 w-full @container"
		>
			<CardHeader className="flex-shrink-0 flex-wrap gap-y-1 whitespace-nowrap max-phone:py-1.5">
				<CardTitle className="flex items-center gap-1.5">
					<Icons.LayoutList className="size-3.5" />
					<span className="hidden @[520px]:inline">{tr.text(CHAT_Msgs.activityTitle())}</span>
				</CardTitle>
				<ButtonGroup data-tour="activity-match-nav">
					<Button
						variant="ghost"
						size="icon-sm"
						onClick={handlePrevious}
						disabled={!canGoPrevious}
						title={tr.text(CHAT_Msgs.previousMatch())}
					>
						<Icons.ChevronLeft className="rtl:-scale-x-100" />
					</Button>
					<Button variant="ghost" size="icon-sm" onClick={handleNext} disabled={!canGoNext} title={tr.text(CHAT_Msgs.nextMatch())}>
						<Icons.ChevronRight className="rtl:-scale-x-100" />
					</Button>
					{selectedMatchOrdinal !== null && (
						<Button
							data-tour="activity-live"
							variant="ok"
							size="sm"
							onClick={() => ChatPrt.Actions.setSelectedMatchOrdinal({ chat: stores.squadServer! }, null)}
							title={tr.text(CHAT_Msgs.returnToLiveTooltip())}
						>
							<Icons.Radio />
							<span className="hidden @[520px]:inline">{tr.text(CHAT_Msgs.returnToLive())}</span>
						</Button>
					)}
				</ButtonGroup>
				{selectedMatchOrdinal !== null && (
					<ButtonGroup>
						{(['feed', 'teams'] as const).map((view) => (
							<Button
								key={view}
								size="sm"
								aria-pressed={historicalView === view}
								onClick={() => ChatPrt.Actions.setHistoricalView({ chat: stores.squadServer! }, view)}
							>
								{view === 'feed' ? <Icons.List /> : <Icons.Users />}
								<span className="hidden @[520px]:inline">
									{tr.text(view === 'feed' ? CHAT_Msgs.feedViewLabel() : CHAT_Msgs.teamsViewLabel())}
								</span>
							</Button>
						))}
					</ButtonGroup>
				)}
				{!filterInChatBox && eventFilter}
				<span className="flex-1" />
				{/* live-only readouts, and the historical controls need their header room */}
				{selectedMatchOrdinal === null && <ServerCounts stores={stores} />}
			</CardHeader>
			<CardContent className="flex-1 overflow-hidden min-h-0 flex flex-col p-2 pe-1.5 pb-2">
				<div className="flex-1 min-h-0">
					{selectedMatchOrdinal !== null && historicalView === 'teams' ? (
						<div className="min-w-[350px] max-phone:min-w-0 h-full flex flex-col">
							<HistoricalMatchBanner stores={stores} />
							{historicalEventsQuery.isLoading ? (
								<div className="flex-1 flex items-center justify-center">
									<span className="fd-spin size-6!" />
								</div>
							) : (
								<div className="flex-1 min-h-0 pt-2">
									<SelectedMatchTeams stores={stores} events={historicalEventsQuery.data?.events ?? null} />
								</div>
							)}
						</div>
					) : (
						<ServerChatEvents
							className="min-w-[350px] max-phone:min-w-0 h-full"
							filteredEvents={finalFilteredEvents}
							connectionError={connectionError}
							synced={synced}
							isLoadingHistorical={historicalEventsQuery.isLoading}
							stores={stores}
						/>
					)}
				</div>
				{selectedMatchOrdinal === null && <ServerChatBox stores={stores} controls={filterInChatBox && eventFilter} />}
			</CardContent>
		</Card>
	)
}
