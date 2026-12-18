import { ADMIN_INCIDENT_KIND } from '$root/drizzle/enums'
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import type * as AMS from '@/models/admin-message-shorthands.models'
import type * as AppEvents from '@/models/app-events.models'
import type * as SM from '@/models/squad.models'

// An incident is one admin action against one player, as the action timeline shows it. Warns sent with a message
// shorthand in quick succession within one match are one incident, whatever their shorthands or admins, since
// admins repeat a warn until it is seen. Every other action is an incident of its own.
//
// Incidents are read from the app events: the game's own records cannot tell a warn an admin typed from one SLM sent
// as a command reply. Every admin action makes one, whoever took it. An incident counts against the player only when
// its kind is counted, its actions were flagged `counted` when taken, and its message shorthand counts. Incidents are
// stored (`adminIncidents`), kept up to date as each app event is persisted, so the history page can count and sort
// them in sql. Changing which shorthands count rebuilds them.

// A 'squad-warn' is a warn the player received as a member of a squad warned as a whole. It is low signal: the squad
// leader's is the 'warn'. A 'message' is a warn with no shorthand, such as an admin asking for something, and is
// never grouped.
export const IncidentKindSchema = ADMIN_INCIDENT_KIND
export type IncidentKind = z.infer<typeof IncidentKindSchema>

/** The kinds counted as actions against the player: the summary's counts, the players tab and /stalk. */
export const COUNTED_KINDS = ['warn', 'kick', 'timeout', 'kill', 'remove-from-squad', 'demote'] as const satisfies IncidentKind[]

const GROUPED_KINDS: ReadonlySet<IncidentKind> = new Set(['warn', 'squad-warn'])

// how close the next warn has to land after a burst's latest for it to join the burst
export const BURST_WINDOW_MS = 2 * 60 * 1000

export const ADMIN_ACTION_EVENT_TYPES = [
	'PLAYER_WARNED',
	'PLAYER_KICKED',
	'PLAYER_TIMED_OUT',
	'PLAYER_KILLED',
	'PLAYER_REMOVED_FROM_SQUAD',
	'COMMANDER_DEMOTED',
] as const satisfies AppEvents.AppEventType[]

export type AdminActionEvent = Extract<AppEvents.AppEvent, { type: (typeof ADMIN_ACTION_EVENT_TYPES)[number] }>

export function isAdminActionEvent(e: AppEvents.AppEvent): e is AdminActionEvent {
	return (ADMIN_ACTION_EVENT_TYPES as readonly string[]).includes(e.type)
}

/** The labels of the shorthands whose actions are not counted against the player. */
export function uncountedReasons(shorthands: AMS.AdminMessageShorthand[]): Set<string> {
	return new Set(shorthands.filter((s) => s.countsTowardAdminActions === false).map((s) => s.label))
}

/** One app event's part in one player's incident. */
export type Contribution = {
	playerId: SM.PlayerId
	kind: IncidentKind
	counted: boolean
	// the message shorthand's label, null when none was used
	reason: string | null
	actor: AppEvents.Actor
	appEventId: string
	time: number
	serverId: string | null
	matchId: number | null
}

/**
 * What an app event contributes to the incidents of the players it targeted. `uncountedReasons` holds the labels of
 * the message shorthands that do not count as admin actions.
 */
export function contributions(e: AppEvents.AppEvent, uncountedReasons: ReadonlySet<string>): Contribution[] {
	if (!isAdminActionEvent(e)) return []
	const base = { actor: e.actor, appEventId: e.id, time: e.time, serverId: e.serverId, matchId: e.matchId }
	const each = (targets: SM.PlayerId[], kind: IncidentKind, reason: string | null | undefined) =>
		targets.map((playerId): Contribution => ({
			...base,
			playerId,
			kind,
			counted: e.counted && !(reason && uncountedReasons.has(reason)),
			reason: reason ?? null,
		}))
	switch (e.type) {
		case 'PLAYER_WARNED':
			return warnContributions(e, each)
		case 'PLAYER_KICKED':
			return each(e.targets, 'kick', e.reason?.label)
		case 'PLAYER_TIMED_OUT':
			return each([e.target], 'timeout', e.reason?.label)
		case 'PLAYER_KILLED':
			return each(e.targets, 'kill', e.reasonLabel)
		case 'PLAYER_REMOVED_FROM_SQUAD':
			return each(e.targets, 'remove-from-squad', e.reason?.label)
		case 'COMMANDER_DEMOTED':
			return each([e.target], 'demote', e.reason?.label)
		default:
			assertNever(e)
	}
}

function warnContributions(
	e: AppEvents.PlayerWarned,
	each: (targets: SM.PlayerId[], kind: IncidentKind, reason: string | null | undefined) => Contribution[],
): Contribution[] {
	const label = e.reasonLabel ?? null
	const scope = e.scope
	// recorded before scopes were: a warn to several players may have been a squad warn, so it counts for nobody
	if (!scope) {
		if (e.targets.length === 1) return each(e.targets, label ? 'warn' : 'message', label)
		return label ? each(e.targets, 'squad-warn', label) : []
	}
	switch (scope.type) {
		case 'players':
			return each(e.targets, label ? 'warn' : 'message', label)
		case 'admins':
			return []
		case 'squad': {
			const leader = scope.leaderId !== null && e.targets.includes(scope.leaderId) ? scope.leaderId : null
			const members = e.targets.filter((id) => id !== leader)
			return [...(leader ? each([leader], label ? 'warn' : 'message', label) : []), ...(label ? each(members, 'squad-warn', label) : [])]
		}
		default:
			assertNever(scope)
	}
}

/** An incident as stored. `reasons` counts each shorthand's actions; `actionCount` counts every action. */
export type Incident = {
	id: number
	playerId: SM.PlayerId
	kind: IncidentKind
	counted: boolean
	serverId: string | null
	matchId: number | null
	startTime: number
	endTime: number
	actionCount: number
	reasons: Record<string, number>
	actorUserIds: string[]
	actorPlayerIds: string[]
	actorPluginIds: string[]
	appEventIds: string[]
}

export type NewIncident = Omit<Incident, 'id'>

/** Whether `c` joins the open incident, the player's latest of the same kind. */
export function joins(open: Pick<Incident, 'kind' | 'counted' | 'matchId' | 'startTime' | 'endTime'>, c: Contribution): boolean {
	return (
		GROUPED_KINDS.has(c.kind) &&
		open.kind === c.kind &&
		open.counted === c.counted &&
		open.matchId === c.matchId &&
		c.time >= open.startTime &&
		c.time - open.endTime <= BURST_WINDOW_MS
	)
}

export function start(c: Contribution): NewIncident {
	return {
		playerId: c.playerId,
		kind: c.kind,
		counted: c.counted,
		serverId: c.serverId,
		matchId: c.matchId,
		startTime: c.time,
		endTime: c.time,
		actionCount: 1,
		reasons: c.reason ? { [c.reason]: 1 } : {},
		actorUserIds: c.actor.type === 'slm-user' ? [c.actor.userId.toString()] : [],
		actorPlayerIds: c.actor.type === 'ingame-user' ? [c.actor.playerId] : [],
		actorPluginIds: c.actor.type === 'plugin' ? [c.actor.pluginId] : [],
		appEventIds: [c.appEventId],
	}
}

export function join<I extends NewIncident>(open: I, c: Contribution): I {
	const userId = c.actor.type === 'slm-user' ? c.actor.userId.toString() : undefined
	const playerId = c.actor.type === 'ingame-user' ? c.actor.playerId : undefined
	const pluginId = c.actor.type === 'plugin' ? c.actor.pluginId : undefined
	return {
		...open,
		endTime: Math.max(open.endTime, c.time),
		actionCount: open.actionCount + 1,
		reasons: c.reason ? { ...open.reasons, [c.reason]: (open.reasons[c.reason] ?? 0) + 1 } : open.reasons,
		actorUserIds: userId && !open.actorUserIds.includes(userId) ? [...open.actorUserIds, userId] : open.actorUserIds,
		actorPlayerIds: playerId && !open.actorPlayerIds.includes(playerId) ? [...open.actorPlayerIds, playerId] : open.actorPlayerIds,
		actorPluginIds: pluginId && !open.actorPluginIds.includes(pluginId) ? [...open.actorPluginIds, pluginId] : open.actorPluginIds,
		appEventIds: [...open.appEventIds, c.appEventId],
	}
}

// -------- what the timeline shows --------

/** Who took part in an incident, by the name they go by now. */
export type IncidentActor =
	| { type: 'slm-user'; userId: string; name: string }
	| { type: 'ingame-user'; playerId: string; name: string }
	| { type: 'plugin'; pluginId: string; name: string }
	| { type: 'system'; name: string }

/** One action within an incident, as the expanded entry lists it. */
export type IncidentAction = {
	appEventId: string
	time: number
	actor: IncidentActor
	reason: string | null
	// what the player was shown, when the action showed them anything
	text: string | null
}

export type TimelineIncident = Omit<Incident, 'actorUserIds' | 'actorPlayerIds' | 'actorPluginIds' | 'appEventIds'> & {
	actors: IncidentActor[]
	actions: IncidentAction[]
}

/** The match a run of incidents happened in, as its header shows it. */
export type TimelineMatch = {
	matchId: number
	serverId: string
	startTime: number | null
	layerId: string | null
}

// the oldest incident of the last page. A match's incidents can span two pages, so a reader groups across them.
export const TimelineCursorSchema = z.object({ startTime: z.number(), id: z.number() })
export type TimelineCursor = z.infer<typeof TimelineCursorSchema>

export type TimelinePage = {
	incidents: TimelineIncident[]
	matches: TimelineMatch[]
	nextCursor: TimelineCursor | null
}

/** One incident, as its own window shows it. */
export type IncidentDetail = {
	incident: TimelineIncident
	match: TimelineMatch | null
	playerName: string | null
}

/** Each counted kind's incidents and each shorthand's, over a period. */
export type Summary = {
	since: number | null
	kinds: Partial<Record<IncidentKind, number>>
	reasons: Record<string, number>
	// every counted incident in the period, newest first, for drawing it over time
	marks: { id: number; startTime: number; kind: IncidentKind }[]
	recent: TimelineIncident[]
}

export function isCountedKind(kind: IncidentKind): boolean {
	return (COUNTED_KINDS as readonly IncidentKind[]).includes(kind)
}

/** Whether an incident counts against the player. */
export function isCounted(incident: Pick<Incident, 'kind' | 'counted'>): boolean {
	return incident.counted && isCountedKind(incident.kind)
}
