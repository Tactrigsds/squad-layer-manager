import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import * as dateFns from 'date-fns'
import * as Icons from 'lucide-react'
import React from 'react'

import { AdminIncidentsPanel, type IncidentRange, IncidentRangeToggle, IncidentsTabLabel } from '@/components/admin-actions'
import { PlayerFlagsButton } from '@/components/bm-flag-workflows'
import { PlayerNoteButton, PlayerNotesRow } from '@/components/bm-note-workflows'
import { DiscordMemberSelect } from '@/components/discord-picker'
import EventFilterSelect from '@/components/event-filter-select'
import HistoryEvents from '@/components/history-events'
import { PlayerMenuItems } from '@/components/player-context-menu-options'
import { PlayerName } from '@/components/player-name'
import { RequireAccess } from '@/components/require-access'
import { SubtreeFindBar } from '@/components/subtree-find-bar'
import { TabBar } from '@/components/tab-bar'
import { MatchTeamDisplay } from '@/components/teams-display'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useSubtreeFind } from '@/components/use-subtree-find'
import { WrapLinesToggle } from '@/components/wrap-lines-toggle'
import * as ChatPrt from '@/frame-partials/chat.partial'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Browser from '@/lib/browser'
import { useNow } from '@/lib/react'
import { toast } from '@/lib/toast'
import { useTailingScroll } from '@/lib/use-tailing-scroll'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as BM_Msgs from '@/messages/battlemetrics.messages'
import * as CHAT_Msgs from '@/messages/chat.messages'
import * as MsgFmt from '@/messages/format'
import * as MH_Msgs from '@/messages/match-history.messages'
import * as PG_Msgs from '@/messages/player-groupings.messages'
import * as SM_Msgs from '@/messages/squad.messages'
import * as USR_Msgs from '@/messages/users.messages'
import * as BM from '@/models/battlemetrics.models'
import * as CHAT from '@/models/chat.models'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import * as HQ from '@/models/history.models'
import * as MH from '@/models/match-history.models'
import type * as PUN from '@/models/player-usernames.models'
import * as SM from '@/models/squad.models'
import * as TeamsPanelModels from '@/models/teams-panel.models'
import { useZIndex, ZI_OFFSETS } from '@/models/zindex.models'
import * as RPC from '@/orpc.client'
import { useOrgFlags, usePlayerGroupColor, useRefreshPlayerBmData } from '@/systems/battlemetrics.client'
import * as BattlemetricsClient from '@/systems/battlemetrics.client'
import * as ConfigClient from '@/systems/config.client'
import { DraggableWindowStore, frameDependency } from '@/systems/draggable-window.client'
import * as HistoryClient from '@/systems/history.client'
import * as MatchHistoryClient from '@/systems/match-history.client'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'
import * as TimeoutsClient from '@/systems/timeouts.client'
import * as UsersClient from '@/systems/users.client'

import { CopyIdButton } from './copy-id-button'
import * as Atoms from './feed/atoms'
import * as RC from './feed/render-context'
import * as Selection from './feed/selection'
import { ServerEvent } from './feed/server-event'
import { useEventsSelectionText, useFollowGroupColors, usePaintedSelection, useRenderCtx } from './feed/use-render-ctx'
import type { PlayerDetailsWindowProps } from './player-details-window.helpers'
import {
	DraggableWindowClose,
	DraggableWindowDragBar,
	DraggableWindowMaximizeToggle,
	DraggableWindowPinToggle,
	DraggableWindowTitle,
	useDraggableWindow,
} from './ui/draggable-window'
import { Spinner } from './ui/spinner'
import WarnChatBox from './warn-chat-box'

const dropdownMenuSlots = {
	Item: DropdownMenuItem,
	Separator: DropdownMenuSeparator,
	Label: DropdownMenuLabel,
	Sub: DropdownMenuSub,
	SubTrigger: DropdownMenuSubTrigger,
	SubContent: DropdownMenuSubContent,
}

DraggableWindowStore.getState().registerDefinition<PlayerDetailsWindowProps, unknown>({
	type: WINDOW_ID.enum['player-details'],
	component: PlayerDetailsWindow,
	initialPosition: 'left',
	resizable: true,
	minWidth: 340,
	minHeight: 320,
	defaultHeight: 660,
	getId: (props) => props.playerId,
	dependsOn: (props) => (props.stores ? [frameDependency(props.stores.squadServer)] : []),
	loadAsync: async ({ props }) => {
		const prefetches: Promise<unknown>[] = [
			RPC.queryClient.fetchQuery(
				RPC.orpc.battlemetrics.getPlayerBmData.queryOptions({ input: { playerId: props.playerId }, staleTime: Infinity }),
			),
		]
		if (props.stores) {
			const serverId = props.stores.squadServer.serverId
			prefetches.push(
				RPC.queryClient.fetchQuery(
					RPC.orpc.matchHistory.getPlayerDetails.queryOptions({ input: { serverId, playerId: props.playerId } }),
				),
			)
		} else {
			prefetches.push(RPC.queryClient.fetchQuery(RPC.orpc.history.playerInfo.queryOptions({ input: { playerId: props.playerId } })))
		}
		await Promise.all(prefetches)
	},
})

function PlayerDetailsWindow({ playerId, stores }: PlayerDetailsWindowProps) {
	if (!stores) return <FramelessPlayerDetails playerId={playerId} />
	return <FramedPlayerDetails playerId={playerId} stores={stores} />
}

// The window without a live server behind it: who the player is and their recorded history, from the same
// engine the history page queries. Everything that acts on a server (warns, menus, live status) needs the
// framed variant.
function FramelessPlayerDetails({ playerId }: { playerId: string }) {
	const { data: info } = useQuery(
		RPC.orpc.history.playerInfo.queryOptions({ input: { playerId }, select: (res) => RPC.selectLoaded(res) }),
	)
	const username = info?.code === 'ok' ? info.username : undefined
	const tag = info?.code === 'ok' ? info.tag : undefined
	const steamId = info?.code === 'ok' ? (info.steamId ?? undefined) : undefined
	const { data: bmData } = useQuery(
		RPC.orpc.battlemetrics.getPlayerBmData.queryOptions({
			input: { playerId },
			staleTime: Infinity,
			select: (res) => RPC.selectLoaded(res),
		}),
	)
	const orgFlags = useOrgFlags()
	const flags = bmData && orgFlags ? BM.resolveFlags(bmData.flagIds, orgFlags) : undefined
	const profile = bmData ? (({ flagIds: _, ...rest }) => rest)(bmData) : null
	const groupColor = usePlayerGroupColor(playerId, undefined)
	const steam = steamId ?? profile?.playerIds.steam
	// the same secondary filter the framed window has, applied in sql rather than over a rendered feed
	const [feed, setFeed] = React.useState<CHAT.SecondaryFilterState>('NOTABLE')
	const [activityExpanded, setActivityExpanded] = React.useState(false)
	const [wrapLines, setWrapLines] = React.useState(true)
	const { stores: findStores, scopeRef: findScopeRef } = useSubtreeFind()
	const findBarZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)
	const eventsQuery = React.useMemo(
		(): HQ.Query => ({ ...HQ.DEFAULT_QUERY, type: 'events', players: [playerId], feed: feed === HQ.DEFAULT_FEED ? undefined : feed }),
		[playerId, feed],
	)
	const [tab, setTab] = React.useState<DetailsTab>('activity')

	return (
		<div className="min-w-0 min-h-0 flex-1 flex flex-col">
			<DraggableWindowDragBar>
				<DraggableWindowTitle style={groupColor ? { color: groupColor } : undefined}>
					{username ? <PlayerName username={username} tag={tag} /> : tr.text(SM_Msgs.playerDetailsTitle())}
				</DraggableWindowTitle>
				<PlayerBmRefreshButton playerId={playerId} />
				<DraggableWindowPinToggle />
				<DraggableWindowMaximizeToggle />
				<DraggableWindowClose />
			</DraggableWindowDragBar>
			{(!activityExpanded || tab !== 'activity') && (
				<>
					<div className="px-3 py-2 space-y-1.5 text-xs border-b border-border/50">
						<PlayerTimeoutStatus playerId={playerId} />
						<div className="flex flex-col">
							<div className="inline-flex gap-2 items-baseline">
								{username && <CopyIdButton kind="username" id={username} />}
								{info?.code === 'ok' && <PreviousUsernamesButton periods={info.usernames} />}
								{steam && <CopyIdButton kind="steam" id={steam} />}
							</div>
							<div className="inline-flex gap-1 items-baseline">
								<CopyIdButton kind="eos" id={playerId} />
							</div>
						</div>
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
							{steam ? (
								<>
									<ExtLink href={`https://steamcommunity.com/profiles/${steam}`}>{SM_Msgs.linkNames.steam}</ExtLink>
									<ExtLink href={`https://communitybanlist.com/search/${steam}`}>{SM_Msgs.linkNames.cbl}</ExtLink>
									<ExtLink href={`https://mysquadstats.com/search/${steam}#vanillaStats`}>
										{SM_Msgs.linkNames.mySquadStats}
									</ExtLink>
								</>
							) : (
								<span className="italic">{tr.text(SM_Msgs.noSteamId())}</span>
							)}
							<ExtLink
								href={
									profile
										? profile.profileUrl
										: `https://www.battlemetrics.com/rcon/players?filter%5Bsearch%5D=${playerId}&filter%5Bservers%5D=false&filter%5BplayerFlags%5D=&sort=score&showServers=true&method=quick`
								}
							>
								{SM_Msgs.linkNames.battlemetrics}
							</ExtLink>
							{!!profile?.hoursPlayed && (
								<span title={tr.text(BM_Msgs.hoursPlayedHint())}>{tr.text(BM_Msgs.hoursPlayed(profile.hoursPlayed))}</span>
							)}
							<PlayerDiscordLink steamId={steam} />
						</div>
					</div>
					{/* no groupings: resolving one needs the roster entry's admin standing and discord roles, which is per-server */}
					<PlayerTags
						playerId={playerId}
						username={username}
						adminGroups={info?.code === 'ok' ? info.adminGroups : []}
						adminListUrls={info?.code === 'ok' ? info.adminListUrls : {}}
						flags={flags}
						groupings={[]}
					/>
				</>
			)}
			<PlayerDetailsTabs
				playerId={playerId}
				tab={tab}
				onTabChange={setTab}
				activityTools={
					<>
						<WrapLinesToggle wrap={wrapLines} onToggle={() => setWrapLines((v) => !v)} variant="ghost" className="h-6 w-6" />
						<ActivityExpandToggle expanded={activityExpanded} onToggle={() => setActivityExpanded((v) => !v)} />
						<PlayerHistoryLink query={eventsQuery} />
						{/* no selectedOnly: this window has no teams panel selection to restrict against */}
						<EventFilterSelect variant="ghost" value={feed} onValueChange={setFeed} />
					</>
				}
			>
				<div ref={findScopeRef} data-nowrap={wrapLines ? undefined : ''} className="relative flex min-h-0 flex-1 flex-col px-2 py-1">
					<div style={{ zIndex: findBarZIndex }} className="absolute inset-e-3 max-w-[calc(100%-1.5rem)] top-1 flex justify-end">
						<SubtreeFindBar stores={findStores} />
					</div>
					<HistoryEvents query={eventsQuery} showTotal={false} linkable className="flex min-h-0 flex-1 flex-col gap-1" />
				</div>
			</PlayerDetailsTabs>
		</div>
	)
}

function FramedPlayerDetails({ playerId, stores }: { playerId: string; stores: NonNullable<PlayerDetailsWindowProps['stores']> }) {
	const squadServerFrameKey = stores.squadServer
	const serverId = squadServerFrameKey.serverId
	const { data } = useQuery(
		RPC.orpc.matchHistory.getPlayerDetails.queryOptions({
			input: { serverId, playerId },
			select: (res) => RPC.selectLoaded(res),
		}),
	)
	// the window opens on the current match alone, which the chat feed already holds; earlier matches are fetched only
	// once asked for, a page (several matches) at a time
	const [historyRequested, setHistoryRequested] = React.useState(false)
	const eventsQuery = useInfiniteQuery({ ...playerEventsInfiniteOptions(serverId, playerId), enabled: historyRequested })
	// only a fetch the user asked for gets a spinner: the hover preload runs on this same query, and letting it disable
	// the button would take the button out from under the cursor and re-trigger the preload as it came back
	const isLoadingOlder = historyRequested && eventsQuery.isFetching
	const preloadHistory = () => {
		void RPC.queryClient.prefetchInfiniteQuery(playerEventsInfiniteOptions(serverId, playerId))
	}
	const { data: bmData } = useQuery(
		RPC.orpc.battlemetrics.getPlayerBmData.queryOptions({
			input: { playerId },
			staleTime: Infinity,
			select: (res) => RPC.selectLoaded(res),
		}),
	)
	const orgFlags = useOrgFlags()
	const flags = bmData && orgFlags ? BM.resolveFlags(bmData.flagIds, orgFlags) : undefined
	const profile = bmData ? (({ flagIds: _, ...rest }) => rest)(bmData) : null
	const currentMatch = MatchHistoryClient.useCurrentMatch(serverId)
	const currentMatchEvents = Zus.useStore(
		squadServerFrameKey,
		MatchHistoryClient.currentMatch$(serverId),
		React.useMemo(() => ChatPrt.Sel.playerFeedEvents(playerId), [playerId]),
	)

	// Pages arrive newest-first and so do the events within one, so a single reverse over the flattened list
	// puts them in chronological order, ahead of the live current-match events. The current match is dropped
	// here rather than asked for: it is already held live above, and the engine has no reason to omit it.
	// Gated on the request rather than on the data, so hovering the button warms the cache without the feed jumping.
	const historicalEvents = React.useMemo(() => {
		const pages = historyRequested ? (eventsQuery.data?.pages ?? []) : []
		const seen = new Set<CHAT.EventEnriched['id']>()
		const events: CHAT.EventEnriched[] = []
		for (const event of pages.flatMap(decodePageEvents).reverse()) {
			// a match's boundary event rides along on every page that touches that match, so a match whose
			// events span a page boundary would otherwise contribute two of them
			if (seen.has(event.id)) continue
			seen.add(event.id)
			if (currentMatch && event.matchId === currentMatch.historyEntryId) continue
			events.push(event)
		}
		return events
	}, [historyRequested, eventsQuery.data?.pages, currentMatch])
	const allEvents = [...historicalEvents, ...currentMatchEvents]
	// while the player is connected we render their full details; once they aren't, only what a RecentPlayer carries
	// (their ids, and that they're an admin) is still true of them, so team/squad/role drop off rather than going stale.
	const livePlayer = Zus.useStore(squadServerFrameKey, (s) => ChatPrt.Sel.player(playerId)(s) ?? null)
	const recentPlayer = Zus.useStore(squadServerFrameKey, (s) => ChatPrt.Sel.recentPlayer(playerId)(s) ?? null)
	const ids = livePlayer?.ids ?? recentPlayer?.ids
	// the chat state only knows who has taken part in the current match, so anyone else falls back to their latest recorded name
	const username = ids?.username ?? data?.usernames[0]?.username
	const groupColor = usePlayerGroupColor(playerId, livePlayer ?? recentPlayer ?? undefined)
	const groupings = BattlemetricsClient.usePlayerGroupings(playerId, livePlayer ?? recentPlayer ?? undefined)

	// the same enrichment the Teams panel shows, so the two agree on role, score and group; empty once the player
	// leaves, when the roster no longer carries them
	const matchPlayer = Zus.useStore(
		squadServerFrameKey,
		MatchHistoryClient.currentMatch$(serverId),
		BattlemetricsClient.playerBmData$,
		BattlemetricsClient.Store,
		SettingsClient.PublicSettingsStore,
		(chatStore, match, bmData, bmStore, settings): TeamsPanelModels.EnrichedPlayer | null => {
			const player = SM.PlayerIds.find(ChatPrt.Sel.players(chatStore), (p) => p.ids, playerId)
			if (!player?.teamId || !match) return null
			const enriched = TeamsPanelModels.Sel.playersForTeam(MH.getNormedTeamId(player.teamId, match.ordinal))(
				chatStore,
				match,
				bmData,
				bmStore,
				settings,
			)
			return SM.PlayerIds.find(enriched, (p) => p.ids, playerId) ?? null
		},
	)
	const showSpoilers = Zus.useStore(squadServerFrameKey, SquadServerFrame.Sel.showSpoilers)
	const phone = Browser.useIsSmallViewport()

	const connectionStatus = data?.connectionStatus ?? null
	const elapsed = useElapsed(connectionStatus?.status === 'online' ? connectionStatus.connectedSince : null)
	const isOnline = !!livePlayer
	const [filterState, setFilterState] = React.useState<CHAT.SecondaryFilterState>('NOTABLE')
	const [activityExpanded, setActivityExpanded] = React.useState(false)
	const [wrapLines, setWrapLines] = React.useState(true)
	const { stores: findStores, scopeRef: findScopeRef } = useSubtreeFind()
	const filteredEvents = CHAT.groupBursts(allEvents.filter((e) => CHAT.showEventInFeed(e, filterState)))
	// the player's events on this server through the same filter, newest first, so a selection of recent rows has its
	// ends on the first pages of the history results
	const historyQuery: HQ.Query = {
		...HQ.DEFAULT_QUERY,
		type: 'events',
		servers: [serverId],
		players: [playerId],
		feed: filterState === HQ.DEFAULT_FEED ? undefined : filterState,
	}
	const linkToRows = HistoryClient.useRowsLink(() => ({ query: historyQuery }))
	const feedCtx = useRenderCtx(stores, allEvents, { linkToRows, selectionText: useEventsSelectionText(filteredEvents) })
	useFollowGroupColors()
	const { scrollAreaRef, contentRef, content, showScrollButton, isAtTop, scrollToBottom, scrollBy } = useTailingScroll()
	usePaintedSelection(content)

	// older events prepend above the reader. The browser's own scroll anchoring sits out when the scroller is at
	// the top, which is exactly where the load-older button lives, so the top visible row is held in place by hand,
	// once, in the commit that renders the new page. A page served from the hover preload's cache never sets
	// isFetching, so the page count is what marks that commit.
	const renderedPageCount = historyRequested ? (eventsQuery.data?.pages.length ?? 0) : 0
	const prependAnchor = React.useRef<{ el: Element; top: number; pageCount: number } | null>(null)
	const anchorForPrepend = () => {
		const movableRowIds = new Set(filteredEvents.filter((e) => e.type === 'NEW_GAME').map((e) => RC.rowIdentity(e).id))
		const el = content && topVisibleFeedRow(content, movableRowIds)
		prependAnchor.current = el ? { el, top: el.getBoundingClientRect().top, pageCount: renderedPageCount } : null
	}
	React.useLayoutEffect(() => {
		const anchor = prependAnchor.current
		if (!anchor || renderedPageCount <= anchor.pageCount) return
		prependAnchor.current = null
		if (anchor.el.isConnected) scrollBy(anchor.el.getBoundingClientRect().top - anchor.top)
	}, [renderedPageCount, scrollBy])
	const { setIsPinned } = useDraggableWindow()
	const aboveChatZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)
	const [tab, setTab] = React.useState<DetailsTab>('activity')

	return (
		<div data-tour="player-details-window" className="min-w-0 min-h-0 flex-1 flex flex-col">
			<DraggableWindowDragBar>
				<DraggableWindowTitle style={groupColor ? { color: groupColor } : undefined}>
					{username ? <PlayerName username={username} tag={ids && SM.PlayerIds.getTag(ids)} /> : tr.text(SM_Msgs.playerDetailsTitle())}
					{livePlayer && (livePlayer.teamId !== null || livePlayer.squadId !== null) && (
						<span className="text-muted-foreground font-normal ms-1">
							(
							{livePlayer.teamId !== null && currentMatch ? (
								<>
									<MatchTeamDisplay matchId={currentMatch.historyEntryId} teamId={livePlayer.teamId} stores={stores} />
									{livePlayer.squadId !== null && ', '}
								</>
							) : null}
							{livePlayer.squadId !== null && tr.text(SM_Msgs.squadWithId(livePlayer.squadId))})
						</span>
					)}
				</DraggableWindowTitle>
				{connectionStatus &&
					(connectionStatus.status === 'online' ? (
						<span className="h-2 w-2 rounded-full bg-ok shrink-0" title={tr.text(SM_Msgs.onlineFor(elapsed))} />
					) : (
						<span
							className="h-2 w-2 rounded-full bg-muted-foreground shrink-0"
							title={
								connectionStatus.lastSeen
									? tr.text(SM_Msgs.lastSeen(MsgFmt.formatRelativeTime(connectionStatus.lastSeen)))
									: tr.text(SM_Msgs.offline())
							}
						/>
					))}
				<PlayerBmRefreshButton playerId={playerId} />
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:text-foreground transition-colors shrink-0"
							title={tr.text(SM_Msgs.playerActions())}
						>
							<Icons.Ellipsis className="h-3.5 w-3.5" />
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent>
						<PlayerMenuItems playerId={playerId} slots={dropdownMenuSlots} stores={stores} omitWarn />
					</DropdownMenuContent>
				</DropdownMenu>
				<DraggableWindowPinToggle />
				<DraggableWindowMaximizeToggle />
				<DraggableWindowClose />
			</DraggableWindowDragBar>
			{(!activityExpanded || tab !== 'activity') && (
				<>
					<div data-tour="player-details-ids" className="px-3 py-2 space-y-1.5 text-xs border-b border-border/50">
						<PlayerTimeoutStatus playerId={playerId} />
						<div className="flex flex-col ">
							<div className="inline-flex gap-2 items-baseline">
								{username && <CopyIdButton kind="username" id={username} />}
								{data && <PreviousUsernamesButton periods={data.usernames} />}
								{(ids?.steam ?? profile?.playerIds.steam) && (
									<CopyIdButton kind="steam" id={(ids?.steam ?? profile?.playerIds.steam)!} />
								)}
							</div>
							<div className="inline-flex gap-1 items-baseline">
								<CopyIdButton kind="eos" id={playerId} />
								{ids?.epic && <CopyIdButton kind="epic" id={ids.epic} />}
							</div>
							{ids?.playerController && (
								<div className="flex min-w-0 gap-1 items-baseline">
									<CopyIdButton kind="playerController" id={ids.playerController} />
								</div>
							)}
						</div>
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
							{(ids?.steam ?? profile?.playerIds.steam) ? (
								<>
									<ExtLink href={`https://steamcommunity.com/profiles/${ids?.steam ?? profile?.playerIds.steam}`}>
										{SM_Msgs.linkNames.steam}
									</ExtLink>
									<ExtLink href={`https://communitybanlist.com/search/${ids?.steam ?? profile?.playerIds.steam}`}>
										{SM_Msgs.linkNames.cbl}
									</ExtLink>
									<ExtLink href={`https://mysquadstats.com/search/${ids?.steam ?? profile?.playerIds.steam}#vanillaStats`}>
										{SM_Msgs.linkNames.mySquadStats}
									</ExtLink>
								</>
							) : (
								<span className="italic">{tr.text(SM_Msgs.noSteamId())}</span>
							)}
							<ExtLink
								href={
									profile
										? profile.profileUrl
										: `https://www.battlemetrics.com/rcon/players?filter%5Bsearch%5D=${playerId}&filter%5Bservers%5D=false&filter%5BplayerFlags%5D=&sort=score&showServers=true&method=quick`
								}
							>
								{SM_Msgs.linkNames.battlemetrics}
							</ExtLink>
							{!!profile?.hoursPlayed && (
								<span title={tr.text(BM_Msgs.hoursPlayedHint())}>{tr.text(BM_Msgs.hoursPlayed(profile.hoursPlayed))}</span>
							)}
							<PlayerDiscordLink steamId={ids?.steam ?? profile?.playerIds.steam} />
						</div>
					</div>
					<PlayerTags
						playerId={playerId}
						username={username}
						isAdmin={data?.isAdmin}
						adminGroups={data?.adminGroups ?? []}
						adminListUrls={data?.adminListUrls ?? {}}
						flags={flags}
						groupings={groupings}
					/>
					{matchPlayer && currentMatch ? (
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-border/50 px-3 py-1.5 [contain:inline-size]">
							<h3 className="fd-cond text-sm font-bold">{tr.text(SM_Msgs.thisMatch())}</h3>
							<dl className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs [&>div]:flex [&>div]:min-w-0 [&>div]:items-baseline [&>div]:gap-1 [&_dd]:truncate [&_dd]:font-semibold [&_dt]:fd-lbl-k2">
								<div>
									<dt>{tr.text(SM_Msgs.teamLabel())}</dt>
									<dd>
										<MatchTeamDisplay
											matchId={currentMatch.historyEntryId}
											teamId={matchPlayer.teamId!}
											showAltTeamIndicator
											stores={stores}
										/>
									</dd>
								</div>
								<div>
									<dt>{tr.text(SM_Msgs.squadLabel())}</dt>
									<dd>
										{matchPlayer.squadId === null ? '-' : matchPlayer.squadId}
										{matchPlayer.isLeader && <span className="ms-1 text-text-3">{tr.text(SM_Msgs.leaderShort())}</span>}
									</dd>
								</div>
								<div>
									<dt>{tr.text(SM_Msgs.partyColumn())}</dt>
									<dd className="font-mono">{matchPlayer.partyId ?? '-'}</dd>
								</div>
								<div>
									<dt>{tr.text(SM_Msgs.teamKillsLabel())}</dt>
									<dd className={cn('font-mono', (matchPlayer.stats?.teamkills ?? 0) > 0 && 'text-destructive')}>
										{matchPlayer.stats?.teamkills ?? 0}
									</dd>
								</div>
								{showSpoilers && (
									<div>
										<dt>{tr.text(SM_Msgs.roleColumn())}</dt>
										<dd className="inline-flex items-center gap-1">
											<Atoms.KitIcon role={matchPlayer.role} />
											{matchPlayer.roleName || '-'}
										</dd>
									</div>
								)}
								{showSpoilers && (
									<div>
										<dt>{tr.text(SM_Msgs.vehicleColumn())}</dt>
										<dd>{matchPlayer.vehicle ?? '-'}</dd>
									</div>
								)}
								{showSpoilers && (
									<div>
										<dt>{tr.text(SM_Msgs.killsWoundsDeaths())}</dt>
										<dd className="font-mono">
											{matchPlayer.stats?.kills ?? 0} · {matchPlayer.stats?.wounds ?? 0} · {matchPlayer.stats?.deaths ?? 0}
										</dd>
									</div>
								)}
							</dl>
						</div>
					) : (
						phone && (
							<div className="mx-3 my-2 flex items-center gap-2 rounded-[3px] border border-line-soft bg-[#3a3a3d] px-2.5 py-2 text-xs text-text-2">
								<Icons.Info className="size-3.5 shrink-0 text-text-3" />
								{tr.text(SM_Msgs.notInCurrentMatch())}
							</div>
						)
					)}
				</>
			)}
			<PlayerDetailsTabs
				playerId={playerId}
				tab={tab}
				onTabChange={setTab}
				activityTools={
					<>
						<WrapLinesToggle wrap={wrapLines} onToggle={() => setWrapLines((v) => !v)} variant="ghost" className="h-6 w-6" />
						<ActivityExpandToggle expanded={activityExpanded} onToggle={() => setActivityExpanded((v) => !v)} />
						<PlayerHistoryLink query={historyQuery} />
						<EventFilterSelect
							variant="ghost"
							value={filterState}
							onOpenChange={(open) => {
								// hack to get around close on click-out behaviour. TODO find better pattern
								if (open) setIsPinned(true)
							}}
							onValueChange={(v) => {
								setFilterState(v)
								setIsPinned(true)
							}}
						/>
					</>
				}
			>
				<div data-tour="player-details-activity" className="px-2 py-0.5 flex-1 min-h-0 flex flex-col">
					<div ref={findScopeRef} className="relative flex-1 min-h-0">
						<ScrollArea ref={scrollAreaRef} className="h-full">
							<div
								ref={contentRef}
								{...Selection.hostAttrs(feedCtx.scopeId)}
								data-nowrap={wrapLines ? undefined : ''}
								className={cn('flex flex-col gap-0.5 min-h-0 w-full max-w-175', Selection.HOST_CLASS)}
							>
								{isLoadingOlder && filteredEvents.length === 0 && (
									<div className="flex items-center justify-center py-6">
										<Spinner className="size-5" />
									</div>
								)}
								{filteredEvents.map((e, i) => (
									<React.Fragment key={e.id}>
										<EventSeparator time={e.time} prevTime={i > 0 ? filteredEvents[i - 1].time : null} />
										<ServerEvent event={e} ctx={feedCtx} />
									</React.Fragment>
								))}
							</div>
						</ScrollArea>
						{(!historyRequested || eventsQuery.hasNextPage) && isAtTop && (
							<Button
								onMouseEnter={preloadHistory}
								onFocus={preloadHistory}
								onClick={() => {
									anchorForPrepend()
									if (!historyRequested) setHistoryRequested(true)
									else void eventsQuery.fetchNextPage()
								}}
								disabled={isLoadingOlder}
								variant="secondary"
								style={{ zIndex: aboveChatZIndex }}
								className="absolute top-0 inset-s-0 inset-e-0 w-full h-6 shadow-lg flex items-center justify-center bg-opacity-20! rounded-none backdrop-blur-sm"
								title={tr.text(CHAT_Msgs.loadOlderEvents())}
							>
								{isLoadingOlder ? <Spinner className="h-3 w-3" /> : <Icons.ChevronUp className="h-3 w-3" />}
								<span className="text-xs">{tr.text(CHAT_Msgs.loadOlderEvents())}</span>
							</Button>
						)}
						{historyRequested && !eventsQuery.hasNextPage && !isLoadingOlder && isAtTop && (
							<div
								style={{ zIndex: aboveChatZIndex }}
								className="absolute top-0 inset-s-0 inset-e-0 w-full h-6 flex items-center justify-center text-xs text-muted-foreground backdrop-blur-sm"
							>
								{tr.text(CHAT_Msgs.noMoreEvents())}
							</div>
						)}
						{showScrollButton && (
							<Button
								onClick={() => scrollToBottom()}
								variant="secondary"
								style={{ zIndex: aboveChatZIndex }}
								className="absolute bottom-0 inset-s-0 inset-e-0 w-full h-6 shadow-lg flex items-center justify-center bg-opacity-20! rounded-none backdrop-blur-sm"
								title={tr.text(CHAT_Msgs.scrollToBottom())}
							>
								<Icons.ChevronDown className="h-3 w-3" />
								<span className="text-xs">{tr.text(CHAT_Msgs.scrollToBottom())}</span>
							</Button>
						)}
						{/* after the load-older strip, which shares its z-index, so the find trigger stays clickable over it */}
						<div style={{ zIndex: aboveChatZIndex }} className="absolute inset-e-3 max-w-[calc(100%-1.5rem)] top-1 flex justify-end">
							<SubtreeFindBar stores={findStores} />
						</div>
					</div>
				</div>
			</PlayerDetailsTabs>
			{isOnline && (
				<div data-tour="player-details-warn" className="px-3 py-2 border-t border-border/50">
					<WarnChatBox
						serverId={serverId}
						playerIds={[playerId]}
						focusTarget={{ kind: 'player', playerId }}
						placeholder={tr.text(SM_Msgs.warnPlayerPlaceholder(ids?.username ?? tr.text(SM_Msgs.unnamedPlayer())))}
						stores={stores}
					/>
				</div>
			)}
		</div>
	)
}

// The discord account this player's steam account is linked to, and the controls to change it. Rendered only for
// holders of users:manage-steam-links: the link decides what both identities are entitled to, and it puts a discord
// name to somebody who has not chosen to show one here.
//
// The picker searches the home guild alone, so an account outside it cannot be linked -- one SLM cannot resolve
// carries no name to show and no roles for a grouping rule to read.
function PlayerDiscordLink({ steamId }: { steamId: string | undefined }) {
	return (
		<RequireAccess access="users.getSteamAccountLink">
			<PlayerDiscordLinkEditor steamId={steamId} />
		</RequireAccess>
	)
}

function PlayerDiscordLinkEditor({ steamId }: { steamId: string | undefined }) {
	const discordEnabled = Zus.useStore(ConfigClient.Store, ConfigClient.Sel.discordEnabled)
	const linkQuery = UsersClient.useSteamAccountLink(steamId)
	const assign = UsersClient.useAssignSteamLinkMutation()
	const remove = UsersClient.useRemoveSteamLinkMutation()
	const [picked, setPicked] = React.useState('')

	// a link points at a home-guild member, which is nobody without the guild to resolve them from
	if (!steamId || !discordEnabled) return null
	const link = linkQuery.data?.code === 'ok' ? linkQuery.data.link : null
	const pending = assign.isPending || remove.isPending

	async function onAssign(discordId: string) {
		setPicked(discordId)
		if (!discordId || !steamId) return
		const res = await assign.mutateAsync({ steamId, discordId })
		if (res.code === 'ok') {
			toast(...tr.toast(USR_Msgs.steamLinkAssigned(discordId)))
			setPicked('')
		} else if (res.code === 'err:not-a-guild-member') {
			toast.error(...tr.toast(USR_Msgs.steamLinkNotAGuildMember(discordId)))
		} else if (res.code === 'err:steam-already-linked') {
			toast.error(...tr.toast(USR_Msgs.steamIdAlreadyLinked(steamId)))
		} else if (res.code === 'err:permission-denied') {
			toast.error(...tr.toast(USR_Msgs.steamLinkWouldEscalate()))
		} else {
			toast.error(...tr.toast(USR_Msgs.steamLinkFailed()))
		}
	}

	async function onRemove() {
		if (!steamId) return
		const res = await remove.mutateAsync({ steamId })
		if (res.code === 'ok') toast(...tr.toast(USR_Msgs.steamLinkRemoved()))
		else if (res.code === 'err:permission-denied') toast.error(...tr.toast(USR_Msgs.steamLinkWouldEscalate()))
		else toast.error(...tr.toast(USR_Msgs.steamLinkFailed()))
	}

	return (
		<div className="flex min-w-0 grow basis-64 items-center gap-2 text-foreground">
			<span className="text-muted-foreground shrink-0">{tr.text(USR_Msgs.discordLabel())}</span>
			{link ? (
				<>
					<span className="truncate" title={link.discordId}>
						{link.discordUsername}
					</span>
					<span className="text-muted-foreground shrink-0">
						{link.origin === 'assigned'
							? tr.text(USR_Msgs.linkedBy(link.linkedBy?.displayName))
							: link.origin === 'discord-connection'
								? tr.text(USR_Msgs.linkedFromDiscord())
								: tr.text(USR_Msgs.selfLinked())}
					</span>
					<Button type="button" size="sm" variant="ghost" className="h-6 px-1 text-destructive" disabled={pending} onClick={onRemove}>
						{tr.text(USR_Msgs.unlink())}
					</Button>
				</>
			) : (
				<div className="min-w-0 flex-1">
					<DiscordMemberSelect value={picked} onChange={onAssign} disabled={pending} />
				</div>
			)}
		</div>
	)
}

// on-demand bust of this player's cached BM data; the fresh flags/profile arrive over the watch stream
function PlayerBmRefreshButton({ playerId }: { playerId: string }) {
	const bmEnabled = Zus.useStore(ConfigClient.Store, ConfigClient.Sel.battlemetricsEnabled)
	const refresh = useRefreshPlayerBmData()
	if (!bmEnabled) return null
	return (
		<button
			type="button"
			disabled={refresh.isPending}
			onClick={async () => {
				const res = await refresh.mutateAsync({ playerIds: [playerId] })
				if (res.code === 'err:permission-denied') return RbacClient.handlePermissionDenied(res)
				if (res.failed.length > 0) toast.error(...tr.toast(BM_Msgs.refreshFailed()))
			}}
			className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:text-foreground transition-colors shrink-0 disabled:pointer-events-none"
			title={tr.text(BM_Msgs.refreshHint())}
		>
			<Icons.RefreshCw className={`h-3 w-3 ${refresh.isPending ? 'animate-spin' : ''}`} />
		</button>
	)
}

// active kick-timeout badge + cancel; rendered regardless of connection status since timeouts outlive the session
function PlayerTimeoutStatus({ playerId }: { playerId: string }) {
	const timeout = TimeoutsClient.useActiveTimeouts().find((t) => t.playerId === playerId && !t.cancelled)
	const canCancel = TimeoutsClient.useCanCancelSomeTimeout()
	const cancelMutation = TimeoutsClient.useCancelTimeoutMutation()
	if (!timeout) return null
	return (
		<div className="flex items-center gap-2 rounded border border-danger bg-danger/10 px-2 py-1">
			<Icons.UserX className="h-3.5 w-3.5 text-danger shrink-0" />
			<span className="min-w-0 truncate">
				{tr.text(SM_Msgs.timedOutUntil(MsgFmt.formatDate(timeout.expiresAt, 'dateTime'), timeout.reasonLabel ?? undefined))}
			</span>
			{canCancel && (
				<Button
					size="sm"
					variant="ghost"
					className="h-6 px-2 ms-auto shrink-0"
					title={tr.text(SM_Msgs.cancelTimeoutHint())}
					onClick={async () => {
						const res = await cancelMutation.mutateAsync({ timeoutId: timeout.id })
						if (res.code !== 'ok') toast.error(...tr.toast(SM_Msgs.cancelTimeoutFailed('msg' in res && res.msg ? res.msg : res.code)))
						else toast(...tr.toast(SM_Msgs.timeoutCancelled()))
					}}
				>
					{tr.text(SM_Msgs.cancelTimeout())}
				</Button>
			)}
		</div>
	)
}

// Every name the player has gone by, newest first. Hidden for a player who has only ever had one.
function PreviousUsernamesButton({ periods }: { periods: PUN.UsernamePeriod[] }) {
	const current = periods[0]?.username
	const previousCount = new Set(periods.filter((p) => p.username !== current).map((p) => p.username)).size
	if (previousCount === 0) return null
	return (
		<Popover>
			<PopoverTrigger asChild>
				<button
					type="button"
					className="inline-flex shrink-0 items-center gap-0.5 rounded px-0.5 text-muted-foreground hover:text-foreground transition-colors"
					title={tr.text(SM_Msgs.showPreviousUsernames())}
					aria-label={tr.text(SM_Msgs.showPreviousUsernames())}
				>
					<Icons.History className="h-3 w-3" />
					<span className="font-mono">{tr.text(SM_Msgs.previousUsernamesCount(previousCount))}</span>
				</button>
			</PopoverTrigger>
			<PopoverContent align="start" className="w-auto max-w-sm p-2">
				<h4 className="fd-lbl-k2 mb-1">{tr.text(SM_Msgs.previousUsernamesTitle())}</h4>
				<ul className="flex flex-col gap-1 text-xs">
					{periods.map((period) => (
						<li key={`${period.from}:${period.username}`} className="flex min-w-0 flex-col">
							<CopyIdButton kind="username" id={period.username} hideLabel />
							<span className="text-muted-foreground">
								{period.to === null
									? tr.text(SM_Msgs.usernameCurrentSince(MsgFmt.formatDate(period.from, 'date')))
									: tr.text(
											SM_Msgs.usernameUsedRange(MsgFmt.formatDate(period.from, 'date'), MsgFmt.formatDate(period.to, 'date')),
										)}
							</span>
						</li>
					))}
				</ul>
			</PopoverContent>
		</Popover>
	)
}

function ExtLink({ href, children }: { href: string; children: React.ReactNode }) {
	return (
		<a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-info hover:underline">
			{children}
			<Icons.ExternalLink className="h-2.5 w-2.5" />
		</a>
	)
}

function useElapsed(since: number | null): string | null {
	const now = useNow(30_000)
	if (since === null) return null
	return MsgFmt.formatIntervalApprox(now - since)
}

// events span many matches over potentially days, so rather than a raw timeline we punctuate it: a full
// date+time header before the first event, a date line whenever we cross a day boundary, and a "picked up N later"
// marker for any gap larger than this threshold within the same day.
const TIME_JUMP_THRESHOLD_MS = 15 * 60 * 1000

type PlayerEventsPage = Awaited<ReturnType<typeof RPC.orpc.history.query.call>>

// Cached on the page object because fetching another page re-derives the whole list, and a page's events never
// change once fetched.
const decodedPages = new WeakMap<object, CHAT.EventEnriched[]>()
function decodePageEvents(page: PlayerEventsPage): CHAT.EventEnriched[] {
	if (page.code !== 'ok' || page.type !== 'events' || !page.events) return []
	let events = decodedPages.get(page)
	if (!events) {
		events = CHAT.Wire.decode(page.events)
		decodedPages.set(page, events)
	}
	return events
}

type EventCursor = { time: number; serverEventId?: number; appEventId?: string }

// This player's history, from the same engine the history page runs on, so it reaches past the recent-match
// window. Asked for as events rather than as rendered rows: they are
// interleaved with the live match's own events and punctuated by match, which needs the events themselves.
function playerEventsInfiniteOptions(serverId: string, playerId: string) {
	return RPC.orpc.history.query.infiniteOptions({
		input: (cursor: EventCursor | undefined) => ({
			query: { ...HQ.DEFAULT_QUERY, type: 'events' as const, server: serverId, player: playerId, feed: 'ALL' as const },
			cursor,
			format: 'wire' as const,
			// the feed shows a match-boundary row between matches, which no player filter would select
			includeMatchBoundaries: true,
		}),
		initialPageParam: undefined as EventCursor | undefined,
		getNextPageParam: (lastPage) => (lastPage.code === 'ok' && lastPage.type === 'events' ? lastPage.nextCursor : undefined),
		// a finished match's events never change, so a repeated hover preload costs nothing and the click that follows
		// one renders from the cache instead of refetching
		staleTime: 60_000,
	})
}

type DetailsTab = 'activity' | 'incidents'

// Server activity and admin incidents, one tab at a time. The incidents tab is left out for a user who may not see
// them.
function PlayerDetailsTabs(props: {
	playerId: string
	tab: DetailsTab
	onTabChange: (tab: DetailsTab) => void
	activityTools: React.ReactNode
	children: React.ReactNode
}) {
	const [range, setRange] = React.useState<IncidentRange>('30d')
	const canSeeIncidents = RbacClient.useAccess('adminIncidents.summary') === null
	const tab = canSeeIncidents ? props.tab : 'activity'
	const idPrefix = React.useId()
	const tabId = (value: DetailsTab) => `${idPrefix}-tab-${value}`
	const panelId = (value: DetailsTab) => `${idPrefix}-panel-${value}`
	const tabs: { value: DetailsTab; label: React.ReactNode }[] = [{ value: 'activity', label: tr.text(CHAT_Msgs.activityTitle()) }]
	if (canSeeIncidents) tabs.push({ value: 'incidents', label: <IncidentsTabLabel playerId={props.playerId} range={range} /> })
	return (
		<div className="flex min-h-0 flex-1 flex-col px-1.5 pb-1.5">
			<TabBar
				className="[--ctl:20px] [--fs:11px]"
				tabs={tabs}
				value={tab}
				onChange={props.onTabChange}
				tabId={tabId}
				panelId={panelId}
				trailing={tab === 'activity' ? props.activityTools : <IncidentRangeToggle range={range} onChange={setRange} />}
			/>
			<div role="tabpanel" id={panelId(tab)} aria-labelledby={tabId(tab)} className="fd-tabbody flex min-h-0 flex-1 flex-col">
				{tab === 'activity' ? props.children : <AdminIncidentsPanel playerId={props.playerId} range={range} />}
			</div>
		</div>
	)
}

function ActivityExpandToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
	const label = tr.text(expanded ? CHAT_Msgs.collapseActivity() : CHAT_Msgs.expandActivity())
	return (
		<button
			type="button"
			onClick={onToggle}
			aria-pressed={expanded}
			aria-label={label}
			title={label}
			className="inline-flex items-center rounded p-1 text-muted-foreground hover:text-foreground transition-colors shrink-0"
		>
			{expanded ? <Icons.Minimize2 className="h-3.5 w-3.5" /> : <Icons.Maximize2 className="h-3.5 w-3.5" />}
		</button>
	)
}

// Hidden for a user who may not open the history page.
function PlayerHistoryLink({ query }: { query: HQ.Query }) {
	const denied = RbacClient.useAccess('history.query') !== null
	if (denied) return null
	const label = tr.text(CHAT_Msgs.openPlayerHistory())
	return (
		<a
			href={HistoryClient.historyUrl(query)}
			target="_blank"
			rel="noopener noreferrer"
			aria-label={label}
			title={label}
			className="inline-flex items-center rounded p-1 text-muted-foreground hover:text-foreground transition-colors shrink-0"
		>
			<Icons.History className="h-3.5 w-3.5" />
		</a>
	)
}

// The first event row whose bottom edge is below the top of the feed's scroll viewport. Separators are passed over,
// since the leading one changes or unmounts once older events render above it, and so are the rows in `skipRowIds`.
// A match's NEW_GAME belongs there: it rides along on every page that touches its match, so the older page moves it
// up past the rows it inserts.
function topVisibleFeedRow(content: HTMLElement, skipRowIds: ReadonlySet<string>): Element | null {
	const viewportTop = (content.closest('[data-radix-scroll-area-viewport]') ?? content).getBoundingClientRect().top
	for (const el of content.children) {
		const rowId = el.getAttribute(RC.ROW_ATTR)
		if (rowId === null || skipRowIds.has(rowId)) continue
		const rect = el.getBoundingClientRect()
		if (rect.height > 0 && rect.bottom > viewportTop) return el
	}
	return null
}

function formatDateLabel(time: number): string {
	if (dateFns.isToday(time)) return tr.text(MH_Msgs.today())
	if (dateFns.isYesterday(time)) return tr.text(MH_Msgs.yesterday())
	return MsgFmt.formatDate(time, 'weekdayMonthDay')
}

function EventSeparator({ time, prevTime }: { time: number; prevTime: number | null }) {
	if (prevTime === null) {
		return (
			<div className="flex flex-col items-center py-1 text-[10px] text-muted-foreground font-medium leading-tight">
				<span>{MsgFmt.formatDate(time, 'dateFull')}</span>
				<span className="font-mono">{MsgFmt.formatDate(time, 'timeSeconds')}</span>
			</div>
		)
	}
	if (!dateFns.isSameDay(time, prevTime)) {
		return (
			<div className="flex items-center gap-2 px-2 py-1 text-[10px] text-muted-foreground font-medium">
				<div className="flex-1 h-px bg-border/50" />
				<span>{formatDateLabel(time)}</span>
				<div className="flex-1 h-px bg-border/50" />
			</div>
		)
	}
	if (time - prevTime > TIME_JUMP_THRESHOLD_MS) {
		return (
			<div className="flex items-center justify-center gap-1 px-2 py-0.5 text-[10px] text-muted-foreground italic">
				<Icons.ChevronsDown className="h-3 w-3 shrink-0" />
				<span>{tr.text(SM_Msgs.feedGap(MsgFmt.formatIntervalCompact(time - prevTime), MsgFmt.formatDate(time, 'time')))}</span>
			</div>
		)
	}
	return null
}

// Every tag in the section is this shape; only the fill and the ring say which source it came from.
const TAG_CLS = 'inline-flex h-(--badge-h) items-center gap-1 whitespace-nowrap rounded-[2px] px-1.5 text-2xs font-semibold leading-none'
const TAG_GAP = 4
// the overflow button at --badge-h, which is the one width here that cannot be measured off a rendered child
const OVERFLOW_W = 22

function FlagTag({ flag }: { flag: BM.PlayerFlag }) {
	return (
		<span
			className={cn(TAG_CLS, 'shrink-0')}
			style={{ backgroundColor: flag.color ? `${flag.color}33` : undefined, color: flag.color ?? undefined }}
			title={flag.description ?? undefined}
		>
			{flag.icon && (
				<span className="material-symbols-outlined leading-none" style={{ fontSize: '12px' }}>
					{flag.icon}
				</span>
			)}
			{flag.name}
		</span>
	)
}

// Flags keep to one line with the rest behind an overflow button, rather than wrapping like the rows above and
// below: a player can hold a dozen, and the window's other sections should not be pushed down by them.
//
// The count is measured off a hidden copy at natural width. The rendered row cannot answer it, since it is already
// truncated to whatever the last measurement decided.
function PlayerFlagsList({ flags }: { flags: BM.PlayerFlag[] }) {
	const rowRef = React.useRef<HTMLDivElement>(null)
	const measureRef = React.useRef<HTMLDivElement>(null)
	const [visibleCount, setVisibleCount] = React.useState(flags.length)
	const [isPopoverOpen, setIsPopoverOpen] = React.useState(false)

	React.useLayoutEffect(() => {
		const row = rowRef.current
		const measure = measureRef.current
		if (!row || !measure) return

		const recount = () => {
			const widths = Array.from(measure.children, (child) => (child as HTMLElement).offsetWidth)
			const fits = (available: number) => {
				let used = 0
				let count = 0
				for (const width of widths) {
					used += width + (count > 0 ? TAG_GAP : 0)
					if (used > available) break
					count++
				}
				return count
			}
			const available = row.clientWidth
			// the overflow button only costs width once it is there to be shown, so the whole list gets the row first
			setVisibleCount(fits(available) === widths.length ? widths.length : fits(available - OVERFLOW_W - TAG_GAP))
		}

		recount()
		// the measured copy resizes on its own when the icon font swaps in, which the row never sees
		const observer = new ResizeObserver(recount)
		observer.observe(row)
		observer.observe(measure)
		return () => observer.disconnect()
	}, [flags])

	const hasOverflow = visibleCount < flags.length
	// the row is shared with the manage-flags button, which would otherwise be pushed to the far edge by a
	// flex-1 element holding nothing
	if (flags.length === 0) return null

	return (
		<div ref={rowRef} className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
			{flags.slice(0, visibleCount).map((flag) => (
				<FlagTag key={flag.id} flag={flag} />
			))}
			{hasOverflow && (
				<Popover open={isPopoverOpen} onOpenChange={setIsPopoverOpen}>
					<PopoverTrigger asChild>
						<button
							type="button"
							className={cn(TAG_CLS, 'shrink-0 bg-muted px-1 transition-colors hover:bg-muted/80')}
							title={tr.text(BM_Msgs.showAllFlags())}
						>
							<Icons.MoreHorizontal className="h-3 w-3" />
						</button>
					</PopoverTrigger>
					<PopoverContent className="w-auto max-w-md p-2">
						<div className="flex flex-wrap gap-1">
							{flags.map((flag) => (
								<FlagTag key={flag.id} flag={flag} />
							))}
						</div>
					</PopoverContent>
				</Popover>
			)}
			<div aria-hidden className="pointer-events-none invisible absolute flex gap-1" ref={measureRef}>
				{flags.map((flag) => (
					<FlagTag key={flag.id} flag={flag} />
				))}
			</div>
		</div>
	)
}

// An admin-list group, with the lists that put this player in it on hover. Two lists can assign the same group, so
// this names every one of them, and only an http(s) source is something the viewer can open.
function AdminGroupTag({ entry, listUrls }: { entry: SM.PlayerGroupSources; listUrls: Record<string, string> }) {
	return (
		<HoverCard openDelay={120} closeDelay={80}>
			<HoverCardTrigger asChild>
				<span
					className={cn(
						TAG_CLS,
						'cursor-default bg-transparent text-text-2 shadow-[inset_0_0_0_1px_var(--line-soft)]',
						'hover:bg-white/5 hover:text-text hover:shadow-[inset_0_0_0_1px_var(--ctl-hi)]',
					)}
				>
					<Icons.List className="h-2.5 w-2.5 text-text-3" />
					{entry.group}
				</span>
			</HoverCardTrigger>
			<HoverCardContent align="start" className="w-auto min-w-44 p-2">
				<span className="text-xs font-bold">{entry.group}</span>
				<div className="fd-lbl-k2 mt-1.5 mb-0.5">{tr.text(SM_Msgs.groupSourceListsLabel())}</div>
				{entry.lists.map((listId) => (
					<div key={listId} className="flex items-center gap-1.5 py-0.5 text-xs text-text-2">
						<Icons.List className="h-3 w-3 shrink-0 text-text-3" />
						<span className="min-w-0 flex-1 truncate">{listId}</span>
						{listUrls[listId] && (
							<a
								href={listUrls[listId]}
								target="_blank"
								rel="noopener noreferrer"
								className="shrink-0 text-info hover:text-info/80"
								title={tr.text(SM_Msgs.openAdminList(listId))}
							>
								<Icons.ExternalLink className="h-2.5 w-2.5" />
							</a>
						)}
					</div>
				))}
			</HoverCardContent>
		</HoverCard>
	)
}

// The three kinds of tag a player carries. They are alike enough to sit together and different enough that the
// source has to stay readable, so each row is labelled and keeps its own treatment: outlined for an in-game
// admin-list membership, filled in the flag's own colour for battlemetrics, flat for one of our groupings.
function PlayerTags(props: {
	playerId: string
	username: string | undefined
	// absent without a server: which groups mark an admin is a property of the lists a server recognises
	isAdmin?: boolean
	adminGroups: SM.PlayerGroupSources[]
	adminListUrls: Record<string, string>
	flags: BM.PlayerFlag[] | undefined
	groupings: BattlemetricsClient.PlayerGrouping[]
}) {
	const bmEnabled = Zus.useStore(ConfigClient.Store, ConfigClient.Sel.battlemetricsEnabled)
	const cannotManageFlags = RbacClient.useAccess('battlemetrics.updateFlags')
	const cannotAddNotes = RbacClient.useAccess('battlemetrics.addNote')
	const cannotReadNotes = RbacClient.useAccess('battlemetrics.listPlayerNotes')
	const flags = props.flags ?? []
	const showIngame = !!props.isAdmin || props.adminGroups.length > 0
	// an empty flag row survives only for someone who can add the first flag or a note from it
	const showFlags = bmEnabled && (flags.length > 0 || !cannotManageFlags || !cannotAddNotes)
	const showNotes = bmEnabled && !cannotReadNotes
	const showGroupings = props.groupings.length > 0
	if (!showIngame && !showFlags && !showNotes && !showGroupings) return null

	return (
		<div
			data-tour="player-details-tags"
			className="grid grid-cols-[auto_1fr] items-start gap-x-2 gap-y-1.5 border-b border-border/50 px-3 py-2"
		>
			{showIngame && (
				<>
					<span className="fd-lbl-k2 pt-1">{tr.text(SM_Msgs.ingameTagsLabel())}</span>
					<div className="flex min-w-0 flex-wrap gap-1">
						{props.isAdmin && (
							<span className={cn(TAG_CLS, 'bg-admin/15 font-bold text-admin')} title={tr.text(SM_Msgs.adminTagHint())}>
								<Icons.ShieldCheck className="h-2.5 w-2.5" />
								{tr.text(SM_Msgs.adminTag())}
							</span>
						)}
						{props.adminGroups.map((entry) => (
							<AdminGroupTag key={entry.group} entry={entry} listUrls={props.adminListUrls} />
						))}
					</div>
				</>
			)}
			{showFlags && (
				<>
					<span className="fd-lbl-k2 pt-1">{tr.text(SM_Msgs.bmFlagsTagsLabel())}</span>
					<div className="flex min-w-0 items-center gap-1">
						<PlayerFlagsList flags={flags} />
						<PlayerFlagsButton playerId={props.playerId} />
						<PlayerNoteButton playerId={props.playerId} username={props.username} />
					</div>
				</>
			)}
			{showNotes && <PlayerNotesRow playerId={props.playerId} username={props.username} />}
			{showGroupings && (
				<>
					<span className="fd-lbl-k2 pt-1">{tr.text(SM_Msgs.groupingTagsLabel())}</span>
					<div className="flex min-w-0 flex-wrap gap-1">
						{props.groupings.map((grouping) => (
							<span
								key={grouping.groupingId}
								className={cn(TAG_CLS, 'bg-[#414144] text-text')}
								title={tr.text(SM_Msgs.groupingTagHint(tr.text(PG_Msgs.groupingName(grouping.groupingId)), grouping.group))}
							>
								<span className="text-text-3">{tr.text(PG_Msgs.groupingName(grouping.groupingId))}</span>
								<span style={{ color: grouping.color }}>{grouping.group}</span>
							</span>
						))}
					</div>
				</>
			)}
		</div>
	)
}
