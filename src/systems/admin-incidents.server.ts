import * as E from 'drizzle-orm'

import * as Schema from '$root/drizzle/schema'
import type * as SchemaModels from '$root/drizzle/schema.models'
import * as Rx from '@/lib/rxjs'
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import * as AINC from '@/models/admin-incidents.models'
import * as AMS from '@/models/admin-message-shorthands.models'
import * as AppEvents from '@/models/app-events.models'
import * as CS from '@/models/context-shared.models'
import type * as USR from '@/models/users.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Sql from '@/server/sql'
import * as CleanupSys from '@/systems/cleanup.server'
import * as HistoryResolve from '@/systems/history-resolve.server'
import * as PluginsSys from '@/systems/plugins.server'
import * as Settings from '@/systems/settings.server'
import * as Users from '@/systems/users.server'

// Keeps adminIncidents in step with the app events it is derived from, and reads it for the action timeline, the
// player window's summary and /stalk. See admin-incidents.models.ts for what an incident is.

const module = initModule('admin-incidents')
const orpcBase = getOrpcBase(module)
const SQL = Sql.forModule(module)

const ai = Schema.adminIncidents

let uncounted: { shorthands: AMS.AdminMessageShorthand[]; labels: Set<string> } | undefined

// the settings are copy-on-write, so the labels are worked out again only when the shorthands change
function uncountedReasons(): Set<string> {
	const shorthands = Settings.GLOBAL_SETTINGS.adminMessageShorthands
	if (uncounted?.shorthands !== shorthands) uncounted = { shorthands, labels: AINC.uncountedReasons(shorthands) }
	return uncounted.labels
}

/** Folds an app event into the incidents of the players it targeted. Runs inside the transaction that persists the event. */
export function record(ctx: C.Db & C.Tx, appEvent: AppEvents.AppEvent) {
	for (const c of AINC.contributions(appEvent, uncountedReasons())) {
		const open = DB.get(ctx, Q.latestOfKind({ playerId: c.playerId, kind: c.kind, since: new Date(c.time - AINC.BURST_WINDOW_MS) }))
		if (open && AINC.joins(fromRow(open), c)) {
			const joined = AINC.join(fromRow(open), c)
			DB.run(ctx, Q.updateIncident({ ...joined, endTime: new Date(joined.endTime) }))
		} else {
			DB.run(ctx, Q.insertIncident(toRow(AINC.start(c))))
		}
	}
}

const REBUILD_BATCH = 1000

/**
 * Builds adminIncidents from the app events when it holds nothing, which is how a migration that changes how actions
 * group gets the table rebuilt: it empties it. Runs at boot, before any server can record a new action. Afterwards,
 * rebuilds it whenever the set of shorthands that do not count changes.
 */
export function setup(ctx: C.Db) {
	if (!DB.get(ctx, Q.anyIncident({}))) rebuild(ctx)
	let labels = uncountedReasons()
	const sub = Settings.settings$.pipe(Rx.filter((e) => e.scope === 'global')).subscribe(() => {
		const next = uncountedReasons()
		if (next.size === labels.size && [...next].every((label) => labels.has(label))) return
		labels = next
		rebuild(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))
	})
	CleanupSys.register(() => sub.unsubscribe())
}

// synchronous throughout, so no app event can be recorded between the delete and the rebuilt rows
function rebuild(ctx: C.Db) {
	const reasons = uncountedReasons()
	const types = [...AINC.ADMIN_ACTION_EVENT_TYPES]
	// each player's open incident of each kind, held until the next action of that kind is too late to join it
	const open = new Map<string, AINC.NewIncident>()
	const closed: AINC.NewIncident[] = []
	let cursor = { time: new Date(0), id: '' }
	for (;;) {
		const rows = DB.all(ctx, Q.adminEventsAfter({ types, time: cursor.time, id: cursor.id }))
		for (const row of rows) {
			const event = AppEvents.fromRow(row)
			if (!event) continue
			for (const c of AINC.contributions(event, reasons)) {
				const key = `${c.playerId} ${c.kind}`
				const current = open.get(key)
				if (current && AINC.joins(current, c)) {
					open.set(key, AINC.join(current, c))
					continue
				}
				if (current) closed.push(current)
				open.set(key, AINC.start(c))
			}
		}
		if (rows.length < REBUILD_BATCH) break
		const last = rows[rows.length - 1]
		cursor = { time: last.time, id: last.id }
	}
	const incidents = [...closed, ...open.values()].sort((a, b) => a.startTime - b.startTime)
	DB.transaction(ctx, {}, (ctx) => {
		DB.run(ctx, Q.deleteAll({}))
		for (const incident of incidents) DB.run(ctx, Q.insertIncident(toRow(incident)))
	})
	module.getLogger().info('built %d admin incident(s) from the app events', incidents.length)
}

function toRow<I extends AINC.NewIncident>(incident: I): Omit<I, 'startTime' | 'endTime'> & { startTime: Date; endTime: Date } {
	return { ...incident, startTime: new Date(incident.startTime), endTime: new Date(incident.endTime) }
}

function fromRow(row: SchemaModels.AdminIncident): AINC.Incident {
	return { ...row, startTime: row.startTime.getTime(), endTime: row.endTime.getTime() }
}

// -------- reads --------

const TIMELINE_PAGE_SIZE = 40

export async function timeline(
	ctx: C.Db & CS.AbortSignal,
	opts: { playerId: string; serverIds: string[]; cursor?: AINC.TimelineCursor },
): Promise<AINC.TimelinePage> {
	const rows = DB.all(
		ctx,
		Q.timelinePage(opts.cursor !== undefined)({
			playerId: opts.playerId,
			serverIds: opts.serverIds,
			before: opts.cursor ? new Date(opts.cursor.startTime) : undefined,
			beforeId: opts.cursor?.id,
			limit: TIMELINE_PAGE_SIZE + 1,
		}),
	)
	const page = rows.slice(0, TIMELINE_PAGE_SIZE).map(fromRow)
	const next = rows.length > TIMELINE_PAGE_SIZE ? page[page.length - 1] : undefined
	return {
		incidents: await describe(ctx, page),
		matches: matchesOf(ctx, page),
		nextCursor: next ? { startTime: next.startTime, id: next.id } : null,
	}
}

export async function summary(
	ctx: C.Db & CS.AbortSignal,
	opts: { playerId: string; serverIds: string[]; since: number | null; recent: number },
): Promise<AINC.Summary> {
	const rows = DB.all(ctx, Q.incidentsSince({ playerId: opts.playerId, serverIds: opts.serverIds, since: new Date(opts.since ?? 0) })).map(
		fromRow,
	)
	const kinds: AINC.Summary['kinds'] = {}
	const reasons: Record<string, number> = {}
	const counted = rows.filter(AINC.isCounted)
	for (const incident of counted) {
		kinds[incident.kind] = (kinds[incident.kind] ?? 0) + 1
		for (const reason of Object.keys(incident.reasons)) reasons[reason] = (reasons[reason] ?? 0) + 1
	}
	const recent = counted.slice(0, opts.recent)
	return { since: opts.since, kinds, reasons, recent: await describe(ctx, recent) }
}

export async function incident(
	ctx: C.Db & CS.AbortSignal,
	opts: { incidentId: number; serverIds: string[] },
): Promise<AINC.IncidentDetail | undefined> {
	const row = DB.get(ctx, Q.incidentById({ id: opts.incidentId, serverIds: opts.serverIds }))
	if (!row) return undefined
	const found = fromRow(row)
	const [described] = await describe(ctx, [found])
	const playerName = DB.get(ctx, Q.playerNames({ ids: [found.playerId] }))?.username ?? null
	return { incident: described, match: matchesOf(ctx, [found])[0] ?? null, playerName }
}

// Each incident with its admins named and its actions listed, read from the app events it was built from
async function describe(ctx: C.Db & CS.AbortSignal, incidents: AINC.Incident[]): Promise<AINC.TimelineIncident[]> {
	if (incidents.length === 0) return []
	const eventIds = incidents.flatMap((incident) => incident.appEventIds)
	const events = new Map<string, AppEvents.AppEvent>()
	for (const row of DB.all(ctx, Q.appEventsByIds({ ids: eventIds }))) {
		const event = AppEvents.fromRow(row)
		if (event) events.set(event.id, event)
	}
	const names = await actorNames(
		ctx,
		[...events.values()].map((e) => e.actor),
	)
	return incidents.map((incident): AINC.TimelineIncident => {
		const { actorUserIds: _userIds, actorPlayerIds: _playerIds, actorPluginIds: _pluginIds, appEventIds, ...rest } = incident
		const actions: AINC.IncidentAction[] = []
		for (const id of appEventIds) {
			const event = events.get(id)
			if (!event) continue
			const actor = describeActor(event.actor, names)
			actions.push({ appEventId: id, time: event.time, actor, reason: reasonOf(event), text: shownText(event) })
		}
		const actors: AINC.IncidentActor[] = []
		for (const action of actions) {
			const key = actorKey(action.actor)
			if (!actors.some((a) => actorKey(a) === key)) actors.push(action.actor)
		}
		return { ...rest, actors, actions }
	})
}

function actorKey(actor: AINC.IncidentActor): string {
	switch (actor.type) {
		case 'slm-user':
			return `user:${actor.userId}`
		case 'ingame-user':
			return `player:${actor.playerId}`
		case 'plugin':
			return `plugin:${actor.pluginId}`
		case 'system':
			return 'system'
		default:
			assertNever(actor)
	}
}

type ActorNames = { users: Map<string, string>; players: Map<string, string>; plugins: Map<string, string> }

async function actorNames(ctx: C.Db, actors: AppEvents.Actor[]): Promise<ActorNames> {
	const userIds = new Set<USR.UserId>()
	const playerIds = new Set<string>()
	for (const actor of actors) {
		if (actor.type === 'slm-user') userIds.add(actor.userId)
		else if (actor.type === 'ingame-user') playerIds.add(actor.playerId)
	}
	const users = new Map<string, string>()
	await Promise.all([...userIds].map(async (id) => users.set(id.toString(), await Users.resolveDisplayName(ctx, id))))
	const players = new Map<string, string>()
	if (playerIds.size > 0) {
		for (const row of DB.all(ctx, Q.playerNames({ ids: [...playerIds] }))) {
			if (row.username) players.set(row.eosId, row.username)
		}
	}
	const plugins = actors.some((a) => a.type === 'plugin')
		? new Map(PluginsSys.listRuntimeInfo().map((p) => [p.id, p.name]))
		: new Map<string, string>()
	return { users, players, plugins }
}

function describeActor(actor: AppEvents.Actor, names: ActorNames): AINC.IncidentActor {
	switch (actor.type) {
		case 'slm-user': {
			const userId = actor.userId.toString()
			return { type: 'slm-user', userId, name: names.users.get(userId) ?? userId }
		}
		case 'ingame-user':
			return { type: 'ingame-user', playerId: actor.playerId, name: names.players.get(actor.playerId) ?? actor.playerId }
		case 'plugin':
			return { type: 'plugin', pluginId: actor.pluginId, name: names.plugins.get(actor.pluginId) ?? actor.pluginId }
		case 'system':
			return { type: 'system', name: 'SLM' }
		default:
			assertNever(actor)
	}
}

function reasonOf(event: AppEvents.AppEvent): string | null {
	switch (event.type) {
		case 'SLM_PLAYER_WARNED':
		case 'SLM_PLAYER_KILLED':
			return event.reasonLabel ?? null
		case 'SLM_PLAYER_KICKED':
		case 'SLM_PLAYER_REMOVED_FROM_SQUAD':
		case 'SLM_COMMANDER_DEMOTED':
			return event.reason?.label ?? null
		default:
			return null
	}
}

function shownText(event: AppEvents.AppEvent): string | null {
	switch (event.type) {
		case 'SLM_PLAYER_WARNED':
			return event.message
		case 'SLM_PLAYER_KILLED':
			return event.reason ?? null
		case 'SLM_PLAYER_KICKED':
		case 'SLM_PLAYER_REMOVED_FROM_SQUAD':
		case 'SLM_COMMANDER_DEMOTED':
			return event.reason ? AMS.renderAppliedReason(event.reason) : null
		default:
			return null
	}
}

function matchesOf(ctx: C.Db, incidents: AINC.Incident[]): AINC.TimelineMatch[] {
	const ids = [...new Set(incidents.map((i) => i.matchId).filter((id): id is number => id !== null))]
	if (ids.length === 0) return []
	return DB.all(ctx, Q.matchesByIds({ ids })).map((row) => ({
		matchId: row.id,
		serverId: row.serverId,
		startTime: row.startTime?.getTime() ?? null,
		layerId: row.layerId ?? null,
	}))
}

namespace Q {
	const latestP = SQL.params({ playerId: ai.playerId, kind: ai.kind, since: ai.endTime })
	export const latestOfKind = SQL.def(
		'latestOfKind',
		latestP,
		SQL.select()
			.from(ai)
			.where(E.and(E.eq(ai.playerId, latestP.playerId), E.eq(ai.kind, latestP.kind), E.gte(ai.endTime, latestP.since)))
			.orderBy(E.desc(ai.endTime))
			.limit(1),
	)
	const incidentP = SQL.params({
		id: ai.id,
		endTime: ai.endTime,
		actionCount: ai.actionCount,
		reasons: ai.reasons,
		actorUserIds: ai.actorUserIds,
		actorPlayerIds: ai.actorPlayerIds,
		actorPluginIds: ai.actorPluginIds,
		appEventIds: ai.appEventIds,
	})
	const { id: _, ...newIncidentColumns } = E.getTableColumns(ai)
	const newIncidentP = SQL.params(newIncidentColumns)
	export const insertIncident = SQL.def('insertIncident', newIncidentP, SQL.insert(ai).values(newIncidentP))
	export const updateIncident = SQL.def(
		'updateIncident',
		incidentP,
		SQL.update(ai)
			.set({
				endTime: incidentP.endTime,
				actionCount: incidentP.actionCount,
				reasons: incidentP.reasons,
				actorUserIds: incidentP.actorUserIds,
				actorPlayerIds: incidentP.actorPlayerIds,
				actorPluginIds: incidentP.actorPluginIds,
				appEventIds: incidentP.appEventIds,
			})
			.where(E.eq(ai.id, incidentP.id)),
	)
	export const deleteAll = SQL.def('deleteAllIncidents', SQL.params({}), SQL.delete(ai), { scans: ['adminIncidents'] })
	export const anyIncident = SQL.def('anyIncident', SQL.params({}), SQL.select({ id: ai.id }).from(ai).limit(1), {
		scans: ['adminIncidents'],
	})
	const eventsAfterP = SQL.params({
		types: SQL.list(Schema.appEvents.type),
		time: Schema.appEvents.time,
		id: Schema.appEvents.id,
	})
	export const adminEventsAfter = SQL.def(
		'adminEventsAfter',
		eventsAfterP,
		SQL.select()
			.from(Schema.appEvents)
			.where(
				E.and(
					SQL.inJson(Schema.appEvents.type, eventsAfterP.types),
					E.or(
						E.gt(Schema.appEvents.time, eventsAfterP.time),
						E.and(E.eq(Schema.appEvents.time, eventsAfterP.time), E.gt(Schema.appEvents.id, eventsAfterP.id)),
					),
				),
			)
			.orderBy(E.asc(Schema.appEvents.time), E.asc(Schema.appEvents.id))
			.limit(REBUILD_BATCH),
	)
	const pageP = SQL.params({
		playerId: ai.playerId,
		serverIds: SQL.list(ai.serverId),
		before: ai.startTime,
		beforeId: ai.id,
		limit: SQL.count(),
	})
	export const timelinePage = SQL.def(
		'timelinePage',
		pageP,
		(paged: boolean) =>
			SQL.select()
				.from(ai)
				.where(
					E.and(
						E.eq(ai.playerId, pageP.playerId),
						SQL.inJson(ai.serverId, pageP.serverIds),
						paged
							? E.or(E.lt(ai.startTime, pageP.before), E.and(E.eq(ai.startTime, pageP.before), E.lt(ai.id, pageP.beforeId)))
							: undefined,
					),
				)
				.orderBy(E.desc(ai.startTime), E.desc(ai.id))
				.limit(pageP.limit),
		{ domains: [[true, false]] },
	)
	const byIdP = SQL.params({ id: ai.id, serverIds: SQL.list(ai.serverId) })
	export const incidentById = SQL.def(
		'incidentById',
		byIdP,
		SQL.select()
			.from(ai)
			.where(E.and(E.eq(ai.id, byIdP.id), SQL.inJson(ai.serverId, byIdP.serverIds))),
	)
	const sinceP = SQL.params({ playerId: ai.playerId, serverIds: SQL.list(ai.serverId), since: ai.startTime })
	export const incidentsSince = SQL.def(
		'incidentsSince',
		sinceP,
		SQL.select()
			.from(ai)
			.where(E.and(E.eq(ai.playerId, sinceP.playerId), SQL.inJson(ai.serverId, sinceP.serverIds), E.gte(ai.startTime, sinceP.since)))
			.orderBy(E.desc(ai.startTime), E.desc(ai.id)),
	)
	const idsP = SQL.params({ ids: SQL.list(Schema.appEvents.id) })
	export const appEventsByIds = SQL.def(
		'appEventsByIds',
		idsP,
		SQL.select().from(Schema.appEvents).where(SQL.inJson(Schema.appEvents.id, idsP.ids)),
	)
	const playerIdsP = SQL.params({ ids: SQL.list(Schema.players.eosId) })
	export const playerNames = SQL.def(
		'playerNames',
		playerIdsP,
		SQL.select({ eosId: Schema.players.eosId, username: Schema.players.username })
			.from(Schema.players)
			.where(SQL.inJson(Schema.players.eosId, playerIdsP.ids)),
	)
	const matchIdsP = SQL.params({ ids: SQL.list(Schema.matchHistory.id) })
	export const matchesByIds = SQL.def(
		'matchesByIds',
		matchIdsP,
		SQL.select({
			id: Schema.matchHistory.id,
			serverId: Schema.matchHistory.serverId,
			startTime: Schema.matchHistory.startTime,
			layerId: Schema.matchHistory.layerId,
		})
			.from(Schema.matchHistory)
			.where(SQL.inJson(Schema.matchHistory.id, matchIdsP.ids)),
	)
}

// -------- procedures --------

const PlayerInput = z.object({ playerId: z.string().describe('The EOS id of the player.') })

export const router = {
	timeline: orpcBase
		.input(PlayerInput.extend({ cursor: AINC.TimelineCursorSchema.optional() }))
		.handler(async ({ input, context: ctx }) => {
			const serverIds = await HistoryResolve.visibleServerIds(ctx)
			return { code: 'ok' as const, ...(await timeline(ctx, { ...input, serverIds })) }
		}),
	summary: orpcBase
		.input(
			PlayerInput.extend({
				since: z
					.number()
					.nullable()
					.describe('Counts only incidents that started at or after this time, in epoch milliseconds. null counts every incident.'),
			}),
		)
		.handler(async ({ input, context: ctx }) => {
			const serverIds = await HistoryResolve.visibleServerIds(ctx)
			return { code: 'ok' as const, ...(await summary(ctx, { ...input, serverIds, recent: 0 })) }
		}),
	incident: orpcBase.input(z.object({ incidentId: z.number() })).handler(async ({ input, context: ctx }) => {
		const serverIds = await HistoryResolve.visibleServerIds(ctx)
		return { code: 'ok' as const, detail: (await incident(ctx, { ...input, serverIds })) ?? null }
	}),
}
