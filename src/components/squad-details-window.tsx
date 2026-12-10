import { useQuery } from '@tanstack/react-query'
import * as Icons from 'lucide-react'
import React from 'react'

import { PlayerDisplay } from '@/components/player-display'
import { SquadMenuItems } from '@/components/squad-context-menu-options'
import { SubtreeFindBar } from '@/components/subtree-find-bar'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
import { ScrollArea } from '@/components/ui/scroll-area'
import { useSubtreeFind } from '@/components/use-subtree-find'
import { WrapLinesToggle } from '@/components/wrap-lines-toggle'
import * as ChatPrt from '@/frame-partials/chat.partial'
import { useTailingScroll } from '@/lib/use-tailing-scroll'
import * as Zus from '@/lib/zustand'
import * as CHAT_Msgs from '@/messages/chat.messages'
import * as SM_Msgs from '@/messages/squad.messages'
import * as CHAT from '@/models/chat.models'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import * as HQ from '@/models/history.models'
import * as SM from '@/models/squad.models'
import { useZIndex, ZI_OFFSETS } from '@/models/zindex.models'
import * as RPC from '@/orpc.client'
import { DraggableWindowStore, frameDependency } from '@/systems/draggable-window.client'
import * as HistoryClient from '@/systems/history.client'
import * as MatchHistoryClient from '@/systems/match-history.client'
import { tr } from '@/systems/messages.client'

import * as RC from './feed/render-context'
import * as Selection from './feed/selection'
import { ServerEvent } from './feed/server-event'
import { useEventsSelectionText, useFollowGroupColors, usePaintedSelection, useRenderCtx } from './feed/use-render-ctx'
import type { SquadDetailsWindowProps } from './squad-details-window.helpers'
import { MatchTeamDisplay } from './teams-display'
import {
	DraggableWindowClose,
	DraggableWindowDragBar,
	DraggableWindowMaximizeToggle,
	DraggableWindowPinToggle,
	DraggableWindowTitle,
} from './ui/draggable-window'
import { Separator } from './ui/separator'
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

DraggableWindowStore.getState().registerDefinition<SquadDetailsWindowProps, unknown>({
	type: WINDOW_ID.enum['squad-details'],
	component: SquadDetailsWindow,
	initialPosition: 'left',
	resizable: true,
	minWidth: 420,
	minHeight: 320,
	defaultWidth: 650,
	defaultHeight: 560,
	getId: (props) => String(props.uniqueSquadId),
	dependsOn: (props) => [frameDependency(props.stores.squadServer)],
	loadAsync: async ({ props }) => {
		const squadServerFrameKey = props.stores.squadServer
		const isLive = ChatPrt.Sel.squads(Zus.getState(squadServerFrameKey)).some((sq) => sq.uniqueId === props.uniqueSquadId)
		if (!isLive) {
			const serverId = squadServerFrameKey.serverId
			await RPC.queryClient.fetchQuery(
				RPC.orpc.matchHistory.getSquadDetails.queryOptions({ input: { serverId, uniqueSquadId: props.uniqueSquadId } }),
			)
		}
	},
})

function SquadDetailsWindow({ uniqueSquadId, stores }: SquadDetailsWindowProps) {
	const squadServerFrameKey = stores.squadServer
	const serverId = squadServerFrameKey.serverId
	const currentMatch = MatchHistoryClient.useCurrentMatch(serverId)

	const liveSquad = Zus.useStore(squadServerFrameKey, (s) => ChatPrt.Sel.squads(s).find((sq) => sq.uniqueId === uniqueSquadId) ?? null)
	// a squad that disbands while this window is open drops off `squads`, but a RecentSquad still names the instance,
	// so the window keeps its title/team/creator instead of blanking out. Its live state (locked, the member list)
	// legitimately goes away with it.
	const recentSquad = Zus.useStore(squadServerFrameKey, (s) => ChatPrt.Sel.recentSquad(uniqueSquadId)(s) ?? null)
	const knownSquad = liveSquad ?? recentSquad

	const currentMatchEvents = Zus.useStore(
		squadServerFrameKey,
		MatchHistoryClient.currentMatch$(serverId),
		React.useMemo(() => ChatPrt.Sel.squadFeedEvents(uniqueSquadId), [uniqueSquadId]),
	)

	const isCurrentMatchSquad = currentMatchEvents.length > 0

	const [squadMessagesOnly, setSquadMessagesOnly] = React.useState(false)
	const [wrapLines, setWrapLines] = React.useState(true)
	const { stores: findStores, scopeRef: findScopeRef } = useSubtreeFind()

	const { data, isPending } = useQuery(
		RPC.orpc.matchHistory.getSquadDetails.queryOptions({
			input: { serverId, uniqueSquadId },
			enabled: !isCurrentMatchSquad,
			select: (res) => RPC.selectLoaded(res),
		}),
	)

	const squad = data?.squad

	const currentPlayers = Zus.useStore(
		squadServerFrameKey,
		Zus.useShallow((s) =>
			liveSquad ? ChatPrt.Sel.players(s).filter((p) => p.squadId === liveSquad.squadId && p.teamId === liveSquad.teamId) : [],
		),
	)

	const allEvents = React.useMemo(() => {
		const events = isCurrentMatchSquad ? currentMatchEvents : (data?.events ?? [])
		// the events are already scoped to this squad instance; the toggle just hides member chat outside the squad
		// channel, i.e. any chat message not directly associated with the squad (team/all chat).
		if (!squadMessagesOnly) return CHAT.groupBursts(events)
		return CHAT.groupBursts(events.filter((e) => !(e.type === 'CHAT_MESSAGE' && !CHAT.hasAssocSquad(e, uniqueSquadId))))
	}, [isCurrentMatchSquad, currentMatchEvents, data?.events, squadMessagesOnly, uniqueSquadId])
	// History has no squad filter, so the link opens the squad's match, every event of it, with the selection in it.
	// The match is read off the selected events, which all carry one, whether the squad is live or long gone.
	const linkToRows = HistoryClient.useRowsLink((selection) => {
		const anchor = allEvents.find((e) => RC.eventHasId(e, selection.anchor))
		if (!anchor?.matchId) return undefined
		return {
			query: HQ.activityLogQuery({ serverId, matchId: anchor.matchId, feed: 'ALL' }),
			caveat: tr.text(SM_Msgs.squadLinkShowsMatch()),
		}
	})
	const feedCtx = useRenderCtx(stores, allEvents, { linkToRows, selectionText: useEventsSelectionText(allEvents) })
	useFollowGroupColors()

	const { scrollAreaRef, contentRef, content, showScrollButton, scrollToBottom } = useTailingScroll()
	usePaintedSelection(content)

	const creatorId = knownSquad?.creator ?? squad?.creatorId ?? null
	const creatorPlayer = creatorId
		? (currentPlayers.find((p) => SM.PlayerIds.getPlayerId(p.ids) === creatorId) ?? CHAT.findLastPlayerInstance(allEvents, creatorId))
		: null

	const teamId = (knownSquad?.teamId ?? squad?.teamId) as 1 | 2 | undefined
	const ingameSquadId = knownSquad?.squadId ?? squad?.ingameSquadId
	const isDefaultName = !knownSquad || knownSquad.squadName === `Squad ${ingameSquadId}`
	const displayName = knownSquad?.squadName ?? (ingameSquadId != null ? `Squad ${ingameSquadId}` : tr.text(SM_Msgs.squadDetailsTitle()))

	const aboveChatZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)

	return (
		<div className="min-w-0 min-h-0 flex-1 flex flex-col">
			<DraggableWindowDragBar>
				<DraggableWindowTitle>
					{isDefaultName ? displayName : <span className="font-semibold">{displayName}</span>}
					{teamId != null && (
						<span className="text-muted-foreground font-normal ms-1">
							({currentMatch && <MatchTeamDisplay matchId={currentMatch.historyEntryId} teamId={teamId} stores={stores} />}
							{liveSquad?.locked && <Icons.Lock className="h-3 w-3 inline ms-1" aria-label={tr.text(SM_Msgs.squadLocked())} />})
						</span>
					)}
				</DraggableWindowTitle>
				{liveSquad && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<button
								type="button"
								className="inline-flex items-center rounded p-0.5 text-muted-foreground hover:text-foreground transition-colors shrink-0"
								title={tr.text(SM_Msgs.squadActions())}
							>
								<Icons.Ellipsis className="h-3.5 w-3.5" />
							</button>
						</DropdownMenuTrigger>
						<DropdownMenuContent>
							<SquadMenuItems squad={liveSquad} slots={dropdownMenuSlots} stores={stores} omitWarn />
						</DropdownMenuContent>
					</DropdownMenu>
				)}
				<DraggableWindowPinToggle />
				<DraggableWindowMaximizeToggle />
				<DraggableWindowClose />
			</DraggableWindowDragBar>

			<div className="px-3 py-2 space-y-1 text-xs border-b border-border/50">
				{creatorId && (
					<div className="flex items-center gap-1">
						<span className="text-muted-foreground shrink-0">{tr.text(SM_Msgs.squadCreator())}</span>
						{creatorPlayer ? (
							<PlayerDisplay player={creatorPlayer} matchId={currentMatch?.historyEntryId ?? 0} stores={stores} />
						) : (
							<span className="font-mono text-muted-foreground ltr-isolate">{creatorId}</span>
						)}
					</div>
				)}
				{teamId != null && ingameSquadId != null && (
					<div className="flex items-center gap-2 text-muted-foreground">
						<span>{tr.text(SM_Msgs.squadTeam(teamId))}</span>
						<span>·</span>
						<span>{tr.text(SM_Msgs.squadInGameId(ingameSquadId))}</span>
					</div>
				)}
			</div>

			<Separator />

			<div className="flex min-h-0 flex-1">
				<div className="flex-1 px-3 py-0.5 min-w-0 flex flex-col">
					<div className="flex items-center justify-between gap-2 py-0.5">
						<h3 className="text-xs font-medium">{tr.text(SM_Msgs.squadEvents())}</h3>
						<div className="flex items-center gap-2">
							<label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer select-none">
								<Checkbox checked={squadMessagesOnly} onCheckedChange={(checked) => setSquadMessagesOnly(checked)} />
								{tr.text(SM_Msgs.hideTeamChat())}
							</label>
							<WrapLinesToggle wrap={wrapLines} onToggle={() => setWrapLines((v) => !v)} variant="ghost" className="h-6 w-6" />
						</div>
					</div>
					<div ref={findScopeRef} className="relative flex-1 min-h-0">
						<div style={{ zIndex: aboveChatZIndex }} className="absolute inset-e-3 max-w-[calc(100%-1.5rem)] top-1 flex justify-end">
							<SubtreeFindBar stores={findStores} />
						</div>
						<ScrollArea ref={scrollAreaRef} className="h-full">
							<div
								ref={contentRef}
								{...Selection.hostAttrs(feedCtx.scopeId)}
								data-nowrap={wrapLines ? undefined : ''}
								className={`flex flex-col gap-0.5 min-h-0 w-full max-w-175 ${Selection.HOST_CLASS}`}
							>
								{isPending && allEvents.length === 0 && (
									<div className="flex items-center justify-center py-6">
										<Spinner className="size-5" />
									</div>
								)}
								{allEvents.map((e) => (
									<ServerEvent key={e.id} event={e} ctx={feedCtx} />
								))}
							</div>
						</ScrollArea>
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
					</div>
				</div>

				<Separator orientation="vertical" />

				<div className="w-36 shrink-0 px-2 py-0.5 flex flex-col min-h-0">
					<h3 className="text-xs font-medium py-0.5">{tr.text(SM_Msgs.squadPlayersHeading(currentPlayers.length))}</h3>
					<div className="flex flex-col gap-1 overflow-y-auto min-h-0">
						{[...currentPlayers]
							.sort((a, b) => Number(b.isLeader) - Number(a.isLeader))
							.map((player) => (
								<PlayerDisplay
									key={SM.PlayerIds.getPlayerId(player.ids)}
									className="text-xs"
									player={player}
									matchId={currentMatch?.historyEntryId ?? 0}
									stores={stores}
								/>
							))}
						{currentPlayers.length === 0 && (
							<span className="text-muted-foreground text-xs italic">{tr.text(SM_Msgs.noPlayersInSquad())}</span>
						)}
					</div>
				</div>
			</div>
			{liveSquad && currentPlayers.length > 0 && (
				<div className="px-3 py-2 border-t border-border/50">
					<WarnChatBox
						serverId={serverId}
						playerIds={currentPlayers.map((p) => SM.PlayerIds.getPlayerId(p.ids))}
						taggedSquad={{ squadId: liveSquad.squadId, squadName: liveSquad.squadName, teamId: liveSquad.teamId }}
						focusTarget={{ kind: 'squad', uniqueSquadId }}
						placeholder={tr.text(SM_Msgs.warnSquadPlaceholder(displayName))}
						stores={stores}
					/>
				</div>
			)}
		</div>
	)
}
