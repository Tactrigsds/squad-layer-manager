import { useQuery } from '@tanstack/react-query'
import * as Icons from 'lucide-react'
import React from 'react'

import { IncidentActions, IncidentMatchHeader, KindDot } from '@/components/admin-actions'
import EventFilterSelect from '@/components/event-filter-select'
import HistoryEvents from '@/components/history-events'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import * as AINC_Msgs from '@/messages/admin-incidents.messages'
import * as SM_Msgs from '@/messages/squad.messages'
import type * as AINC from '@/models/admin-incidents.models'
import type * as CHAT from '@/models/chat.models'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import * as HQ from '@/models/history.models'
import * as RPC from '@/orpc.client'
import { DraggableWindowStore } from '@/systems/draggable-window.client'
import * as HistoryClient from '@/systems/history.client'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'

import { type AdminIncidentWindowProps, adminIncidentWindowId, incidentText } from './admin-incident-window.helpers'
import {
	DraggableWindowClose,
	DraggableWindowDragBar,
	DraggableWindowMaximizeToggle,
	DraggableWindowPinToggle,
	DraggableWindowTitle,
} from './ui/draggable-window'

const incidentQuery = (props: AdminIncidentWindowProps) =>
	RPC.orpc.adminIncidents.incident.queryOptions({ input: { incidentId: props.incidentId }, staleTime: Infinity })

DraggableWindowStore.getState().registerDefinition<AdminIncidentWindowProps, unknown>({
	type: WINDOW_ID.enum['admin-incident'],
	component: AdminIncidentWindow,
	initialPosition: 'right',
	resizable: true,
	minWidth: 340,
	minHeight: 320,
	defaultWidth: 520,
	defaultHeight: 600,
	getId: adminIncidentWindowId,
	loadAsync: async ({ props }) => {
		await RPC.queryClient.fetchQuery(incidentQuery(props))
	},
})

type Scope = keyof typeof AINC_Msgs.activityScopes
const SCOPES = Object.keys(AINC_Msgs.activityScopes) as Scope[]

// the context shown after an incident's last action, and how far "load newer" extends it
const CONTEXT_AFTER_MS = 15 * 60 * 1000

function AdminIncidentWindow(props: AdminIncidentWindowProps) {
	const { data, isPending } = useQuery(
		RPC.orpc.adminIncidents.incident.queryOptions({
			input: { incidentId: props.incidentId },
			staleTime: Infinity,
			select: (res) => RPC.selectLoaded(res),
		}),
	)
	const detail = data?.code === 'ok' ? data.detail : undefined
	const title = detail
		? tr.text(AINC_Msgs.windowTitle(detail.playerName ?? tr.text(SM_Msgs.playerDetailsTitle()), incidentText(detail.incident)))
		: tr.text(AINC_Msgs.incidentWindowTitle())

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col">
			<DraggableWindowDragBar>
				{detail && <KindDot kind={detail.incident.kind} />}
				<DraggableWindowTitle>{title}</DraggableWindowTitle>
				<DraggableWindowPinToggle />
				<DraggableWindowMaximizeToggle />
				<DraggableWindowClose />
			</DraggableWindowDragBar>
			{isPending && <Spinner className="m-3 size-4" />}
			{data && detail === null && <p className="px-3 py-2 text-xs text-muted-foreground">{tr.text(AINC_Msgs.incidentGone())}</p>}
			{detail && <IncidentBody detail={detail} />}
		</div>
	)
}

/**
 * The player's activity on the incident's server up to a little after it, its actions selected and scrolled to. Older
 * events page in as the feed usually does.
 */
function IncidentBody(props: { detail: AINC.IncidentDetail }) {
	const { incident, match } = props.detail
	const [extensions, setExtensions] = React.useState(0)
	// everyone on the server by default: what other players said and did around an action is often why it was taken
	const [scope, setScope] = React.useState<Scope>('everyone')
	// narrows the other players' events. The player's own are always shown in full.
	const [othersFeed, setOthersFeed] = React.useState<CHAT.SecondaryFilterState>('NOTABLE')
	const serverIds = incident.serverId ? [incident.serverId] : undefined
	const to = incident.endTime + CONTEXT_AFTER_MS * (1 + extensions)
	const query: HQ.Query =
		scope === 'everyone'
			? HQ.playerContextQuery({ playerId: incident.playerId, serverIds, to, feed: othersFeed })
			: { ...HQ.DEFAULT_QUERY, type: 'events', feed: 'ALL', players: [incident.playerId], servers: serverIds, to }
	const first = incident.actions[0]?.appEventId
	const last = incident.actions.at(-1)?.appEventId
	const selection = first && last ? ([first, last] as HQ.RowSelectionParam) : undefined
	const canOpenHistory = RbacClient.useAccess('history.query') === null

	return (
		<>
			<div className="flex flex-col gap-1 border-b border-border/50 px-3 py-1.5 text-xs">
				<IncidentMatchHeader incident={incident} match={match} />
				<IncidentActions incident={incident} />
			</div>
			<section aria-label={tr.text(AINC_Msgs.activityTitle())} className="flex min-h-0 flex-1 flex-col gap-1 px-3 py-1">
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
					<h3 className="me-auto">{tr.text(AINC_Msgs.activityTitle())}</h3>
					<div
						role="group"
						aria-label={tr.text(AINC_Msgs.activityScope())}
						className="inline-flex overflow-hidden rounded border border-border"
					>
						{SCOPES.map((option) => (
							<button
								key={option}
								type="button"
								aria-pressed={scope === option}
								onClick={() => setScope(option)}
								className="px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
							>
								{tr.text(AINC_Msgs.activityScopes[option])}
							</button>
						))}
					</div>
					{scope === 'everyone' && (
						<span title={tr.text(AINC_Msgs.othersFeedHint())}>
							<EventFilterSelect variant="ghost" value={othersFeed} onValueChange={setOthersFeed} className="h-6" />
						</span>
					)}
					<Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={() => setExtensions((n) => n + 1)}>
						<Icons.ChevronUp className="h-3 w-3" />
						{tr.text(AINC_Msgs.loadNewer())}
					</Button>
					{canOpenHistory && (
						<a
							href={HistoryClient.historyUrl({ ...query, sel: selection })}
							target="_blank"
							rel="noopener noreferrer"
							className="inline-flex items-center gap-1 text-primary hover:underline"
						>
							<Icons.ExternalLink className="h-3 w-3" />
							{tr.text(AINC_Msgs.openInHistory())}
						</a>
					)}
				</div>
				<HistoryEvents
					query={query}
					showTotal={false}
					linkable
					selection={selection ? { value: selection, onChange: noop } : undefined}
					className="flex min-h-0 flex-1 flex-col gap-1"
				/>
			</section>
		</>
	)
}

function noop() {}
