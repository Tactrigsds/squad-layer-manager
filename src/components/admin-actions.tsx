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

// The admin actions taken against a player, as the player details window shows them: a summary over a period and the
// full timeline. Each incident opens in its own window (admin-incident-window.tsx). See admin-incidents.models.ts for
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

type SummaryProps = {
	playerId: string
	onOpenTimeline: () => void
}

// Hidden for a user who may not look players up.
export function AdminActionsSummary(props: SummaryProps) {
	if (RbacClient.useAccess('adminIncidents.summary') !== null) return null
	return <SummaryBody {...props} />
}

function SummaryBody(props: SummaryProps) {
	const [range, setRange] = React.useState<Range>('30d')
	const now = useNow(HOUR_MS)
	const since = sinceOf(range, now)
	const { data, isPending } = useQuery(
		RPC.orpc.adminIncidents.summary.queryOptions({
			input: { playerId: props.playerId, since },
			select: (res) => RPC.selectLoaded(res),
		}),
	)
	const summary = data?.code === 'ok' ? data : undefined
	const counted = summary ? AINC.COUNTED_KINDS.flatMap((kind) => (summary.kinds[kind] ? [[kind, summary.kinds[kind]] as const] : [])) : []
	const reasons = summary ? Object.entries(summary.reasons).sort((a, b) => b[1] - a[1]) : []
	const canSearch = RbacClient.useAccess('history.query') === null

	return (
		<section aria-label={tr.text(AINC_Msgs.sectionTitle())} className="flex flex-col gap-1 border-b border-border/50 px-3 py-1.5 text-xs">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<h3 className="fd-cond me-auto text-sm font-bold">{tr.text(AINC_Msgs.sectionTitle())}</h3>
				<RangeToggle range={range} onChange={setRange} />
				<Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={props.onOpenTimeline}>
					<Icons.ListTree className="h-3 w-3" />
					{tr.text(AINC_Msgs.openTimeline())}
				</Button>
			</div>
			{isPending && <Spinner className="size-3" />}
			{summary && counted.length === 0 && <div className="text-muted-foreground">{tr.text(AINC_Msgs.noneInRange())}</div>}
			{summary && counted.length > 0 && (
				<>
					<ul className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
						{counted.map(([kind, n]) => (
							<li key={kind} className="inline-flex items-center gap-1">
								<KindDot kind={kind} />
								{tr.text(AINC_Msgs.countOf(tr.text(AINC_Msgs.kindNames[kind]), n))}
							</li>
						))}
					</ul>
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
					<Strip marks={summary.marks} since={since} now={now} />
					<ul className="flex flex-col">
						{summary.recent.map((incident) => (
							<IncidentEntry key={incident.id} incident={incident} />
						))}
					</ul>
				</>
			)}
		</section>
	)
}

function RangeToggle(props: { range: Range; onChange: (range: Range) => void }) {
	return (
		<div role="group" className="inline-flex overflow-hidden rounded border border-border">
			{RANGES.map((range) => (
				<button
					key={range}
					type="button"
					aria-pressed={props.range === range}
					onClick={() => props.onChange(range)}
					className="px-1.5 py-0.5 text-2xs text-muted-foreground hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
				>
					{tr.text(AINC_Msgs.ranges[range])}
				</button>
			))}
		</div>
	)
}

export function KindDot(props: { kind: AINC.IncidentKind }) {
	return <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: KIND_COLORS[props.kind] }} />
}

// The period's incidents as ticks along a line, oldest on the left. With no lower bound the line starts at the oldest.
function Strip(props: { marks: AINC.Summary['marks']; since: number | null; now: number }) {
	const { now } = props
	const start = props.since ?? props.marks.at(-1)?.startTime ?? now
	const span = Math.max(now - start, HOUR_MS)
	return (
		<div aria-hidden className="relative my-0.5 h-2.5 rounded-sm bg-muted/40">
			{props.marks.map((mark) => (
				<span
					key={mark.id}
					className="absolute top-0 h-full w-0.5 rounded-full"
					style={{ insetInlineStart: `${((mark.startTime - start) / span) * 100}%`, backgroundColor: KIND_COLORS[mark.kind] }}
				/>
			))}
		</div>
	)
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

export function AdminActionTimeline(props: { playerId: string; onBack: () => void }) {
	const [range, setRange] = React.useState<Range>('all')
	const [hidden, setHidden] = React.useState<ReadonlySet<AINC.IncidentKind>>(() => new Set())
	const query = useInfiniteQuery(
		RPC.orpc.adminIncidents.timeline.infiniteOptions({
			input: (cursor: AINC.TimelineCursor | undefined) => ({ playerId: props.playerId, cursor }),
			initialPageParam: undefined as AINC.TimelineCursor | undefined,
			getNextPageParam: (last) => (last.code === 'ok' ? (last.nextCursor ?? undefined) : undefined),
		}),
	)
	const since = sinceOf(range, useNow(HOUR_MS))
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

	return (
		<section aria-label={tr.text(AINC_Msgs.timelineTitle())} className="flex min-h-0 flex-1 flex-col gap-1 px-3 py-1.5 text-xs">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={props.onBack}>
					<Icons.ChevronLeft className="h-3 w-3" />
					{tr.text(AINC_Msgs.back())}
				</Button>
				<h3 className="fd-cond me-auto text-sm font-bold">{tr.text(AINC_Msgs.timelineTitle())}</h3>
				<RangeToggle range={range} onChange={setRange} />
			</div>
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
			<div className="min-h-0 flex-1 overflow-y-auto">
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
						className="my-1"
						disabled={query.isFetchingNextPage}
						onClick={() => void query.fetchNextPage()}
					>
						{query.isFetchingNextPage && <Spinner className="size-3" />}
						{tr.text(AINC_Msgs.loadOlder())}
					</Button>
				)}
			</div>
		</section>
	)
}
