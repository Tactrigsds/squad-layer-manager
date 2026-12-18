import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import * as Icons from 'lucide-react'
import React from 'react'

import { incidentText, openAdminIncidentWindow } from '@/components/admin-incident-window.helpers'
import ShortLayerName from '@/components/short-layer-name'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useNow } from '@/lib/react'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as AINC_Msgs from '@/messages/admin-incidents.messages'
import * as MsgFmt from '@/messages/format'
import * as AINC from '@/models/admin-incidents.models'
import * as HQ from '@/models/history.models'
import * as L from '@/models/layer.models'
import * as RPC from '@/orpc.client'
import { useOutletKey } from '@/systems/draggable-window.client'
import * as HistoryClient from '@/systems/history.client'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'

// The admin incidents against a player, as the player details window's incidents tab shows them: what a period's
// incidents add up to, and each of them by match. Each incident opens in its own window (admin-incident-window.tsx). See admin-incidents.models.ts for
// what an incident is.

void import('@/components/admin-incident-window')

type Range = keyof typeof AINC_Msgs.ranges
const RANGES = Object.keys(AINC_Msgs.ranges) as Range[]
const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const RANGE_DAYS: Record<Range, number | null> = { '30d': 30, '90d': 90, all: null }

// by severity: warn, then the in-game sanctions, then kick and timeout
const KIND_COLORS: Record<AINC.IncidentKind, string> = {
	warn: '#e6c14b',
	kill: '#e08a3c',
	'remove-from-squad': '#e08a3c',
	demote: '#e08a3c',
	kick: '#e05a4a',
	timeout: '#b98ae6',
	'squad-warn': '#8d8981',
	message: '#8d8981',
}

// Rounded down to the hour, so the query key holds still between renders.
function sinceOf(range: Range, now: number): number | null {
	const days = RANGE_DAYS[range]
	if (days === null) return null
	return Math.floor(now / HOUR_MS) * HOUR_MS - days * DAY_MS
}

function reasonSearchUrl(reason: string): string {
	return HistoryClient.historyUrl({
		...HQ.DEFAULT_QUERY,
		type: 'players',
		reasons: [reason],
		minIncidents: 1,
		sort: { column: 'incidents', dir: 'desc' },
	})
}

export type IncidentRange = Range

function summaryQueryOptions(playerId: string, since: number | null) {
	return RPC.orpc.adminIncidents.summary.queryOptions({
		input: { playerId, since },
		select: (res) => RPC.selectLoaded(res),
	})
}

function countedOf(summary: AINC.Summary) {
	return AINC.COUNTED_KINDS.flatMap((kind) => (summary.kinds[kind] ? [[kind, summary.kinds[kind]] as const] : []))
}

// The incidents tab's label, with the number of counted incidents in the range
export function IncidentsTabLabel(props: { playerId: string; range: Range }) {
	const since = sinceOf(props.range, useNow(HOUR_MS))
	const { data } = useQuery(summaryQueryOptions(props.playerId, since))
	const total = data?.code === 'ok' ? countedOf(data).reduce((sum, [, n]) => sum + n, 0) : undefined
	return (
		<>
			{tr.text(AINC_Msgs.sectionTitle())}
			{!!total && (
				<>
					{' '}
					<span className="fd-tab-cnt">{total}</span>
				</>
			)}
		</>
	)
}

export function IncidentRangeToggle(props: { range: Range; onChange: (range: Range) => void }) {
	return (
		<div role="group" aria-label={tr.text(AINC_Msgs.rangeLabel())} className="fd-grp">
			{RANGES.map((range) => (
				<button
					key={range}
					type="button"
					aria-pressed={props.range === range}
					data-state={props.range === range ? 'on' : 'off'}
					onClick={() => props.onChange(range)}
					className="fd-btn fd-btn-sm font-medium"
				>
					{tr.text(AINC_Msgs.ranges[range])}
				</button>
			))}
		</div>
	)
}

// The player details window's incidents tab: what the range's incidents add up to, then each of them by match
export function AdminIncidentsPanel(props: { playerId: string; range: Range }) {
	const since = sinceOf(props.range, useNow(HOUR_MS))
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2.5 py-2 text-xs">
			<Summary playerId={props.playerId} since={since} />
			<Timeline playerId={props.playerId} since={since} />
		</div>
	)
}

function Summary(props: { playerId: string; since: number | null }) {
	const { data, isPending } = useQuery(summaryQueryOptions(props.playerId, props.since))
	const summary = data?.code === 'ok' ? data : undefined
	const counted = summary ? countedOf(summary) : []
	const reasons = summary ? Object.entries(summary.reasons).sort((a, b) => b[1] - a[1]) : []
	const canSearch = RbacClient.useAccess('history.query') === null

	return (
		<section aria-label={tr.text(AINC_Msgs.summaryTitle())} className="flex flex-col gap-1">
			{isPending && <Spinner className="size-3" />}
			{summary && counted.length === 0 && <div className="text-muted-foreground">{tr.text(AINC_Msgs.noneInRange())}</div>}
			{counted.length > 0 && (
				<ul className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
					{counted.map(([kind, n]) => (
						<li key={kind} className="inline-flex items-center gap-1">
							<KindDot kind={kind} />
							{tr.text(AINC_Msgs.countOf(tr.text(AINC_Msgs.kindNames[kind]), n))}
						</li>
					))}
				</ul>
			)}
			{reasons.length > 0 && (
				<ul className="flex flex-wrap gap-x-2 gap-y-0.5 text-muted-foreground">
					{reasons.map(([reason, n]) => (
						<li key={reason}>
							{canSearch ? (
								<a
									href={reasonSearchUrl(reason)}
									target="_blank"
									rel="noopener noreferrer"
									title={tr.text(AINC_Msgs.searchAllPlayers(reason))}
									className="hover:text-foreground hover:underline"
								>
									{tr.text(AINC_Msgs.countOf(reason, n))}
								</a>
							) : (
								tr.text(AINC_Msgs.countOf(reason, n))
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	)
}

export function KindDot(props: { kind: AINC.IncidentKind }) {
	return <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: KIND_COLORS[props.kind] }} />
}

// One incident. Opening it shows the activity around it in its own window; a burst of several actions expands to list
// each.
function IncidentEntry(props: { incident: AINC.TimelineIncident }) {
	const { incident } = props
	const [expanded, setExpanded] = React.useState(false)
	const outletKey = useOutletKey()
	const counted = AINC.isCountedKind(incident.kind)
	const admins = incident.actors.map((actor) => actor.name).join(', ')
	return (
		<li
			data-incident-kind={incident.kind}
			className={cn('flex flex-col', !counted && 'opacity-60')}
			title={AINC_Msgs.uncountedHints[incident.kind] ? tr.text(AINC_Msgs.uncountedHints[incident.kind]!) : undefined}
		>
			<div className="flex min-w-0 items-center gap-1">
				<button
					type="button"
					onClick={(event) => openAdminIncidentWindow({ incidentId: incident.id }, outletKey, event.currentTarget)}
					title={tr.text(AINC_Msgs.showInActivity())}
					className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-start hover:bg-accent"
				>
					<KindDot kind={incident.kind} />
					<span className="shrink-0 font-mono text-muted-foreground">{MsgFmt.formatDate(incident.startTime, 'dateTime')}</span>
					<span className="min-w-0 truncate">{incidentText(incident)}</span>
					{admins && <span className="ms-auto shrink-0 truncate text-muted-foreground">{admins}</span>}
				</button>
				{incident.actions.length > 1 && (
					<button
						type="button"
						aria-expanded={expanded}
						aria-label={tr.text(AINC_Msgs.showActions())}
						title={tr.text(AINC_Msgs.showActions())}
						onClick={() => setExpanded((v) => !v)}
						className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground"
					>
						<Icons.ChevronDown className={cn('h-3 w-3 transition-transform', expanded && 'rotate-180')} />
					</button>
				)}
			</div>
			{expanded && <IncidentActions incident={incident} className="ms-5" />}
		</li>
	)
}

// Each action of an incident, with when it was taken and by whom
export function IncidentActions(props: { incident: AINC.TimelineIncident; className?: string }) {
	return (
		<ol className={cn('flex flex-col border-s border-border/60 ps-2 text-muted-foreground', props.className)}>
			{props.incident.actions.map((action) => (
				<li key={action.appEventId} className="flex min-w-0 gap-1.5">
					<span className="shrink-0 font-mono">{MsgFmt.formatDate(action.time, 'timeSeconds')}</span>
					<span className="shrink-0">{action.actor.name}</span>
					<span className="min-w-0 truncate">{action.text ?? action.reason ?? ''}</span>
				</li>
			))}
		</ol>
	)
}

// When and where an incident happened: the match's start, the server and the layer
export function IncidentMatchHeader(props: { incident: AINC.TimelineIncident; match: AINC.TimelineMatch | null | undefined }) {
	const { incident, match } = props
	const servers = Zus.useStore(SettingsClient.PublicSettingsStore, Sel.servers)
	const server = servers?.find((s) => s.id === incident.serverId)
	return (
		<header className="flex min-w-0 flex-wrap items-baseline gap-x-2 border-b border-border/50 py-0.5 text-2xs text-muted-foreground">
			<span className="font-mono">{MsgFmt.formatDate(match?.startTime ?? incident.startTime, 'dateTime')}</span>
			<span>{server?.displayName ?? incident.serverId}</span>
			{match?.layerId ? (
				<ShortLayerName layerId={L.readStoredLayerId(match.layerId)} teamSides={false} className="text-2xs" />
			) : (
				incident.matchId === null && <span>{tr.text(AINC_Msgs.noMatch())}</span>
			)}
		</header>
	)
}

namespace Sel {
	export const servers = (s: SettingsClient.PublicSettings | undefined) => s?.servers
}

function Timeline(props: { playerId: string; since: number | null }) {
	const { since } = props
	const [hidden, setHidden] = React.useState<ReadonlySet<AINC.IncidentKind>>(() => new Set())
	const query = useInfiniteQuery(
		RPC.orpc.adminIncidents.timeline.infiniteOptions({
			input: (cursor: AINC.TimelineCursor | undefined) => ({ playerId: props.playerId, cursor }),
			initialPageParam: undefined as AINC.TimelineCursor | undefined,
			getNextPageParam: (last) => (last.code === 'ok' ? (last.nextCursor ?? undefined) : undefined),
		}),
	)
	const pages = (query.data?.pages ?? []).flatMap((page) => (page.code === 'ok' ? [page] : []))
	const matches = new Map(pages.flatMap((page) => page.matches).map((match) => [match.matchId, match]))
	const incidents = pages.flatMap((page) => page.incidents)
	const shown = incidents.filter((incident) => (since === null || incident.startTime >= since) && !hidden.has(incident.kind))
	const reachedSince = since !== null && incidents.length > 0 && incidents.at(-1)!.startTime < since
	// consecutive incidents of one match share a header, across a page boundary too
	const groups: { matchId: number | null; incidents: AINC.TimelineIncident[] }[] = []
	for (const incident of shown) {
		const last = groups.at(-1)
		if (last && last.matchId === incident.matchId) last.incidents.push(incident)
		else groups.push({ matchId: incident.matchId, incidents: [incident] })
	}
	const toggleKind = (kind: AINC.IncidentKind) =>
		setHidden((prev) => {
			const next = new Set(prev)
			if (!next.delete(kind)) next.add(kind)
			return next
		})
	const titleId = React.useId()

	return (
		<section aria-labelledby={titleId} className="flex flex-col gap-1 border-t border-border/50 pt-2">
			<h3 id={titleId} className="fd-lbl-k">
				{tr.text(AINC_Msgs.timelineTitle())}
			</h3>
			<div role="group" aria-label={tr.text(AINC_Msgs.kindFilter())} className="flex flex-wrap gap-1">
				{AINC.IncidentKindSchema.options.map((kind) => (
					<button
						key={kind}
						type="button"
						aria-pressed={!hidden.has(kind)}
						onClick={() => toggleKind(kind)}
						className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-2xs text-muted-foreground aria-pressed:text-foreground aria-[pressed=false]:opacity-50"
					>
						<KindDot kind={kind} />
						{tr.text(AINC_Msgs.kindNames[kind])}
					</button>
				))}
			</div>
			{query.isPending && <Spinner className="size-4" />}
			{!query.isPending && shown.length === 0 && <div className="text-muted-foreground">{tr.text(AINC_Msgs.noneInRange())}</div>}
			{groups.map((group) => (
				<section key={group.incidents[0].id} className="mb-1.5">
					<IncidentMatchHeader
						incident={group.incidents.at(-1)!}
						match={group.matchId === null ? undefined : matches.get(group.matchId)}
					/>
					<ul className="flex flex-col">
						{group.incidents.map((incident) => (
							<IncidentEntry key={incident.id} incident={incident} />
						))}
					</ul>
				</section>
			))}
			{query.hasNextPage && !reachedSince && (
				<Button
					variant="outline"
					size="sm"
					className="my-1 self-start"
					disabled={query.isFetchingNextPage}
					onClick={() => void query.fetchNextPage()}
				>
					{query.isFetchingNextPage && <Spinner className="size-3" />}
					{tr.text(AINC_Msgs.loadOlder())}
				</Button>
			)}
		</section>
	)
}
