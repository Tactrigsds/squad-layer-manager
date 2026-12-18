import * as E from 'drizzle-orm'

import * as Schema from '$root/drizzle/schema'
import { LRUMap } from '@/lib/lru-map'
import * as AppEvents from '@/models/app-events.models'
import * as CHAT from '@/models/chat.models'
import type * as CS from '@/models/context-shared.models'
import type * as MEC from '@/models/match-events-cache.models'
import * as SE from '@/models/server-events.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Instr from '@/server/instrumentation'
import { initModule } from '@/server/logger'
import * as Sql from '@/server/sql'
import * as EventArchive from '@/systems/event-archive.server'

const module = initModule('match-events-cache')
const SQL = Sql.forModule(module)
let log!: CS.Logger

namespace Q {
	const matchIdsP = SQL.params({ ids: SQL.list(Schema.appEvents.matchId) })
	export const appEventsOfMatches = SQL.def(
		'appEventsOfMatches',
		matchIdsP,
		SQL.select().from(Schema.appEvents).where(SQL.inJson(Schema.appEvents.matchId, matchIdsP.ids)).orderBy(E.asc(Schema.appEvents.time)),
	)
}

export function setup() {
	log = module.getLogger()
}

// Raw events are what the cache holds, so a match costs roughly its rows rather than the enriched form's embedded
// player per event. Keep only enough for the windows the UI pages through back-to-back; anything older is re-read.
export const MAX_CACHED_MATCHES = 3

export function initMatchEventsCacheContext(): MEC.Ctx.Payload {
	return { events: new LRUMap(MAX_CACHED_MATCHES) }
}

/**
 * Each match's raw feed straight off the db, keyed by match id.
 *
 * The uncached half of getFeedEventsForMatches, exported because the match-tallies and history workers replay
 * matches on their own threads: one implementation decides what a match's feed is, whichever thread is asking.
 * Takes its logger off the ctx rather than the module's, since those threads never run this module's setup.
 */
export const readMatchFeeds = Instr.spanOp(
	'readMatchFeeds',
	{ module, levels: { event: 'trace' } },
	async (ctx: C.Db & CS.Log & CS.AbortSignal, matchIds: number[]): Promise<Map<number, CHAT.Event[]>> => {
		// hot rows for matches still inside the archive window, unpacked blobs for the rest; the two are
		// indistinguishable from here
		const rowsByMatch = await EventArchive.loadMatchEvents(ctx, matchIds)

		// SLM's own actions are entries in their own right, and the server events they caused collapse under them.
		// isFeedVisible is what keeps audit-only rows (a queue-driven SLM_MAP_SET) from duplicating their cause.
		// app events are not archived: the table is three orders of magnitude smaller than serverEvents and is
		// read by the global audit log on a time cursor, which a per-match blob cannot serve.
		const rawAppEvents = DB.all(ctx, Q.appEventsOfMatches({ ids: matchIds }))

		const appEventsByMatch = new Map<number, AppEvents.AppEvent[]>()
		for (const appEvent of AppEvents.fromRows(ctx, rawAppEvents, 'the match feed')) {
			if (!AppEvents.isFeedVisible(appEvent) || appEvent.matchId === null) continue
			let events = appEventsByMatch.get(appEvent.matchId)
			if (!events) appEventsByMatch.set(appEvent.matchId, (events = []))
			events.push(appEvent)
		}

		const eventsByMatch = new Map<number, CHAT.Event[]>()
		for (const matchId of matchIds) {
			const serverEvents = SE.fromEventRows(ctx, rowsByMatch.get(matchId) ?? [])
			eventsByMatch.set(matchId, CHAT.mergeAppEvents(serverEvents, appEventsByMatch.get(matchId) ?? []))
		}
		return eventsByMatch
	},
)

/** One match's feed replayed into the entries every reader of it sees. Each match starts from an empty roster. */
export function enrichMatchFeed(events: CHAT.Event[], opts: CHAT.InterpolationOptions): CHAT.EventEnriched[] {
	const state = CHAT.getInitialChatState()
	for (const event of events) CHAT.handleEvent(state, event, opts)
	return state.eventBuffer
}

/**
 * A match's feed events in the same form the live chat stream sends: raw server events with the app events SLM
 * recorded against that match interleaved, ready to be replayed into enriched entries.
 *
 * Cached per match and shared between callers, so nothing may write through an entry. Replay does not: interpolation
 * copies the event it enriches, and the types it passes through untouched are never mutated afterwards.
 */
export const getFeedEventsForMatches = Instr.spanOp(
	'getFeedEventsForMatches',
	{ module, levels: { event: 'trace' } },
	async (ctx: C.Db & MEC.Ctx & CS.AbortSignal, ..._matches: number[]) => {
		const matches = _matches.toSorted((a, b) => a - b)

		const ops = new Map<number, Promise<CHAT.Event[]>>()
		const uncached: number[] = []
		for (const matchId of matches) {
			const cachedEvents$ = ctx.matchEventsCache.events.get(matchId)
			if (cachedEvents$) {
				ops.set(matchId, cachedEvents$)
				continue
			}
			uncached.push(matchId)
		}

		if (uncached.length > 0) {
			const batch$ = readMatchFeeds({ ...ctx, log }, uncached)
			batch$.catch(() => {
				for (const matchId of uncached) ctx.matchEventsCache.events.delete(matchId)
			})
			for (const matchId of uncached) {
				ops.set(
					matchId,
					batch$.then((eventsByMatch) => eventsByMatch.get(matchId)!),
				)
			}
			// a batch wider than the cache would evict its own earlier entries anyway, so only the newest are kept.
			// `ops` holds every promise regardless, so the wider read itself is unaffected.
			for (const matchId of uncached.slice(-MAX_CACHED_MATCHES)) {
				ctx.matchEventsCache.events.set(matchId, ops.get(matchId)!)
			}
		}

		return new Map(await Promise.all(matches.map(async (matchId) => [matchId, await ops.get(matchId)!] as const)))
	},
)

/**
 * The enriched feed for each match: the replay every reader of a past match gets its entries from.
 *
 * Replayed here rather than on the client so that one implementation decides what a match's feed is, whether the
 * reader wants the whole of it or the slice a query matched. Enrichment embeds a player object per event, which is
 * most of what a busy match costs to send, so the whole-match readers send it wire-encoded (see CHAT.Wire).
 *
 * Each match replays from an empty roster, so its entries never resolve against another match's players.
 *
 * `opts` is the interpolation config the live feed replays with, and must be, or the two readings of one match
 * disagree: the suppression patterns drop entries, so omitting them here shows events the live feed never did.
 * Taken as a parameter rather than read from the settings module, which imports this one back.
 */
export const getEnrichedEventsForMatches = Instr.spanOp(
	'getEnrichedEventsForMatches',
	{ module, levels: { event: 'trace' } },
	async (ctx: C.Db & MEC.Ctx & CS.AbortSignal, opts: CHAT.InterpolationOptions, ..._matches: number[]) => {
		const byMatch = await getFeedEventsForMatches(ctx, ..._matches)
		return [...byMatch.values()].flatMap((events) => enrichMatchFeed(events, opts))
	},
)
