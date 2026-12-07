import { useQuery } from '@tanstack/react-query'

import HistoricalTeamsView from '@/components/historical-teams-view'
import ShortLayerName from '@/components/short-layer-name'
import { useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager'
import * as HistoricalTeamsWindowFrame from '@/frames/historical-teams-window.frame'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import * as CHAT_Msgs from '@/messages/chat.messages'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import * as RPC from '@/orpc.client'
import { DraggableWindowStore } from '@/systems/draggable-window.client'
import * as MatchHistoryClient from '@/systems/match-history.client'
import { tr } from '@/systems/messages.client'

import type { HistoricalTeamsWindowProps } from './historical-teams-window.helpers'
import {
	DraggableWindowClose,
	DraggableWindowDragBar,
	DraggableWindowMaximizeToggle,
	DraggableWindowPinToggle,
	DraggableWindowTitle,
	useDraggableWindow,
} from './ui/draggable-window'

DraggableWindowStore.getState().registerDefinition<HistoricalTeamsWindowProps, unknown>({
	type: WINDOW_ID.enum['historical-teams'],
	component: HistoricalTeamsWindow,
	initialPosition: 'left',
	resizable: true,
	minWidth: 360,
	minHeight: 320,
	defaultWidth: 720,
	defaultHeight: 640,
	getId: (props) => `historical-teams:${props.match.historyEntryId}`,
	loadAsync: async ({ props }) => {
		await RPC.queryClient.fetchQuery(MatchHistoryClient.matchEventsQueryOptions(props.match.serverId, props.match.ordinal))
	},
})

function HistoricalTeamsWindow({ match }: HistoricalTeamsWindowProps) {
	useDraggableWindow()
	const squadServer = useFrameLifecycle(SquadServerFrame.frame, { input: SquadServerFrame.createInput(match.serverId) })
	useFrameTeardownOnUnmount(squadServer)
	const historicalTeams = useFrameLifecycle(HistoricalTeamsWindowFrame.frame, { input: { matchId: match.historyEntryId } })
	useFrameTeardownOnUnmount(historicalTeams)
	const { data } = useQuery(MatchHistoryClient.matchEventsQueryOptions(match.serverId, match.ordinal))

	return (
		<div className="min-w-0 min-h-0 flex-1 flex flex-col">
			<DraggableWindowDragBar>
				<DraggableWindowTitle>{tr.text(CHAT_Msgs.historicalTeamsTitle())}</DraggableWindowTitle>
				<DraggableWindowPinToggle />
				<DraggableWindowMaximizeToggle />
				<DraggableWindowClose />
			</DraggableWindowDragBar>
			<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-border/50 px-3 py-2 text-xs">
				<ShortLayerName layerId={match.layerId} teamSides={false} className="min-w-0 truncate text-sm" />
				<span className="rounded bg-muted px-1.5 text-muted-foreground">{tr.text(CHAT_Msgs.matchNumber(match.historyEntryId))}</span>
			</div>
			<div className="min-h-0 flex-1 ps-3 pt-2">
				{data ? (
					<HistoricalTeamsView stores={{ squadServer, historicalTeams }} match={match} events={data.events} />
				) : (
					<div className="flex h-full items-center justify-center">
						<span className="fd-spin size-6!" />
					</div>
				)}
			</div>
		</div>
	)
}
