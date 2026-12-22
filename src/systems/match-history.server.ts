import { Mutex } from 'async-mutex'
import * as E from 'drizzle-orm'
import * as Timers from 'node:timers/promises'

import * as Schema from '$root/drizzle/schema'
import type * as SchemaModels from '$root/drizzle/schema.models'
import * as Arr from '@/lib/array-utils'
import type * as Cleanup from '@/lib/cleanup'
import { IsolatedSubject } from '@/lib/isolated-subject'
import { addReleaseTask } from '@/lib/nodejs-reentrant-mutexes'
import * as Obj from '@/lib/object-utils'
import * as Prom from '@/lib/promise-utils'
import * as Rx from '@/lib/rxjs'
import type { Parts } from '@/lib/types'
import { z } from '@/lib/zod'
import * as CHAT from '@/models/chat.models'
import type * as CS from '@/models/context-shared.models'
import * as ER from '@/models/event-redaction.models'
import * as L from '@/models/layer.models'
import type * as MEC from '@/models/match-events-cache.models'
import * as MH from '@/models/match-history.models'
import * as ATTRS from '@/models/otel-attrs.models'
import * as Pop from '@/models/population.models'
import type * as SQS from '@/models/squad-server.models'
import * as SM from '@/models/squad.models'
import type * as USR from '@/models/users.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Instr from '@/server/instrumentation'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Sql from '@/server/sql'
import * as AdminList from '@/systems/adminlist.server'
import * as MatchEventsCache from '@/systems/match-events-cache.server'
import * as MatchPopulation from '@/systems/match-population.server'
import * as MatchTallies from '@/systems/match-tallies.server'
import * as PlayerUsernames from '@/systems/player-usernames.server'
import * as Rbac from '@/systems/rbac.server'
import * as Settings from '@/systems/settings.server'
import * as SquadServer from '@/systems/squad-server.server'
import * as Users from '@/systems/users.server'

const module = initModule('match-history')
let log!: CS.Logger
const orpcBase = getOrpcBase(module)
const SQL = Sql.forModule(module)

const matchColumns = Obj.omit(E.getTableColumns(Schema.matchHistory), ['id'])

// every column the entry leaves out is null, as an insert that omits it would store
function matchRow(entry: Omit<SchemaModels.NewMatchHistory, 'id'>): Sql.ValuesOf<typeof Q.insertMatchP> {
	const row: Record<string, unknown> = {}
	for (const key of Object.keys(matchColumns)) row[key] = entry[key as keyof typeof entry] ?? null
	row.createdAt ??= new Date()
	return row as Sql.ValuesOf<typeof Q.insertMatchP>
}

namespace Q {
	const recentMatchesP = SQL.params({
		startAtOrdinal: Schema.matchHistory.ordinal,
		serverId: Schema.matchHistory.serverId,
		limit: SQL.count(),
	})
	export const recentMatchesWithUsers = SQL.def(
		'recentMatchesWithUsers',
		recentMatchesP,
		(() => {
			const recent = SQL.select()
				.from(Schema.matchHistory)
				.where(
					E.and(
						E.gte(Schema.matchHistory.ordinal, recentMatchesP.startAtOrdinal),
						E.eq(Schema.matchHistory.serverId, recentMatchesP.serverId),
					),
				)
				.orderBy(E.desc(Schema.matchHistory.ordinal))
				.limit(recentMatchesP.limit)
				.as('recent_matches')
			return SQL.select()
				.from(recent)
				.leftJoin(Schema.users, E.eq(recent.setByUserId, Schema.users.discordId))
				.leftJoin(Schema.discordAccounts, E.eq(Schema.users.discordId, Schema.discordAccounts.discordId))
		})(),
		{ scans: ['recent_matches'] },
	)
	const serverIdP = SQL.params({ serverId: Schema.matchHistory.serverId })
	export const latestMatch = SQL.def(
		'latestMatch',
		serverIdP,
		SQL.select()
			.from(Schema.matchHistory)
			.where(E.eq(Schema.matchHistory.serverId, serverIdP.serverId))
			.orderBy(E.desc(Schema.matchHistory.ordinal))
			.limit(1),
	)
	const matchByOrdinalP = SQL.params({ serverId: Schema.matchHistory.serverId, ordinal: Schema.matchHistory.ordinal })
	export const matchByOrdinal = SQL.def(
		'matchByOrdinal',
		matchByOrdinalP,
		SQL.select()
			.from(Schema.matchHistory)
			.where(
				E.and(E.eq(Schema.matchHistory.serverId, matchByOrdinalP.serverId), E.eq(Schema.matchHistory.ordinal, matchByOrdinalP.ordinal)),
			),
	)
	export const insertMatchP = SQL.params(matchColumns)
	export const insertMatch = SQL.def('insertMatch', insertMatchP, SQL.insert(Schema.matchHistory).values(insertMatchP))
	const finalizeMatchP = SQL.params({
		id: Schema.matchHistory.id,
		endTime: Schema.matchHistory.endTime,
		outcome: Schema.matchHistory.outcome,
		team1Tickets: Schema.matchHistory.team1Tickets,
		team2Tickets: Schema.matchHistory.team2Tickets,
	})
	export const finalizeMatch = SQL.def(
		'finalizeMatch',
		finalizeMatchP,
		(withTickets: boolean) =>
			SQL.update(Schema.matchHistory)
				.set({
					endTime: finalizeMatchP.endTime,
					outcome: finalizeMatchP.outcome,
					...(withTickets ? { team1Tickets: finalizeMatchP.team1Tickets, team2Tickets: finalizeMatchP.team2Tickets } : {}),
				})
				.where(E.eq(Schema.matchHistory.id, finalizeMatchP.id)),
		{ domains: [[true, false]] },
	)
	// Most recent connection event, for the connection status indicator. PLAYER_RECONCILED counts as a connection: the
	// player is present (backfilled from the teams poll) even if we never saw their join log.
	const lastConnectionEventP = SQL.params({ playerId: Schema.playerEventIndex.playerId, serverId: Schema.playerEventIndex.serverId })
	export const lastConnectionEvent = SQL.def(
		'lastConnectionEvent',
		lastConnectionEventP,
		SQL.select({ type: Schema.playerEventIndex.type, time: Schema.playerEventIndex.time })
			.from(Schema.playerEventIndex)
			.where(
				E.and(
					E.eq(Schema.playerEventIndex.playerId, lastConnectionEventP.playerId),
					E.eq(Schema.playerEventIndex.serverId, lastConnectionEventP.serverId),
					E.sql`${Schema.playerEventIndex.type} in (${SQL.lit('PLAYER_CONNECTED')}, ${SQL.lit('PLAYER_RECONCILED')}, ${SQL.lit('PLAYER_DISCONNECTED')})`,
				),
			)
			.orderBy(E.desc(Schema.playerEventIndex.time))
			.limit(1),
	)
	const steamIdOfP = SQL.params({ eosId: Schema.players.eosId })
	export const steamIdOf = SQL.def(
		'steamIdOf',
		steamIdOfP,
		SQL.select({ steamId: Schema.players.steamId }).from(Schema.players).where(E.eq(Schema.players.eosId, steamIdOfP.eosId)),
	)
	const squadByIdP = SQL.params({ id: Schema.squads.id })
	export const squadById = SQL.def('squadById', squadByIdP, SQL.select().from(Schema.squads).where(E.eq(Schema.squads.id, squadByIdP.id)))
}

export function setup() {
	log = module.getLogger()
}

export function initMatchHistoryContext(event$: SQS.Ctx.Payload['event$'], cleanup: Cleanup.Tasks): MH.Ctx.Payload {
	const update$ = new IsolatedSubject<void>()
	const ctx: MH.Ctx.Payload = {
		mtx: new Mutex(),
		update$,
		// we have to define this separately because we're passing it to withAcquired, which dedupes release tasks by reference equality. that means we have to define this once here and not reference update$ in a closure instead. Convoluted I know but what else is new :shrug:
		dispatchUpdate: () => update$.next(),
		parts: { users: [] },
		recentMatches: [],
		finalized$: new IsolatedSubject<{ matchId: number }>(),
	}

	event$
		.pipe(
			Rx.filter(([ctx, e]) => e.type === 'ROUND_ENDED'),
			Instr.durableSub('onRoundEnded', { module }, async ([evtCtx, e], signal) => {
				const ctx = SquadServer.eventCtx(evtCtx, signal)
				if (e.type !== 'ROUND_ENDED' || e.matchId !== (await getCurrentMatch(ctx))?.historyEntryId) return
				await finalizeCurrentMatch(ctx, e.outcome, new Date(e.time))
			}),
		)
		.subscribe()

	cleanup.push(ctx.update$, ctx.finalized$, ctx.mtx)

	return ctx
}

/** The recent window plus the user records its entries refer to. Read directly, no mutex. */
export function getPublicMatchHistoryState(ctx: MH.Ctx): MH.PublicMatchHistoryState & Parts<USR.UserPart> {
	const state = ctx.matchHistory
	return {
		recentMatches: state.recentMatches,
		parts: state.parts,
	}
}

// The window's state changes once the read commits, so a rolled-back write never shows in it.
export const loadState = Instr.spanOpSync('loadState', { module }, (ctx: C.Db & MH.Ctx, opts?: { startAtOrdinal?: number }) => {
	const startAtOrdinal = opts?.startAtOrdinal ?? 0
	const rows = DB.all(ctx, Q.recentMatchesWithUsers({ startAtOrdinal, serverId: ctx.serverId, limit: MH.MAX_RECENT_MATCHES }))
	log.info('found %d match history rows', rows.length)

	rows.reverse()
	const currentMatchId = rows[rows.length - 1]?.recent_matches.id
	const userRows = new Map<bigint, Users.DbUser>()
	const loaded: MH.MatchDetails[] = []
	for (const row of rows) {
		loaded.push(MH.matchHistoryEntryToMatchDetails(row.recent_matches, row.recent_matches.id === currentMatchId))
		if (row.users && row.discordAccounts) {
			userRows.set(row.users.discordId, { ...row.users, username: row.discordAccounts.username })
		}
	}

	DB.afterCommit(ctx, () => {
		const state = ctx.matchHistory
		let recentMatches = state.recentMatches
			.filter((match) => match.ordinal < startAtOrdinal)
			.map((m) => ({ ...m, isCurrentMatch: m.historyEntryId === currentMatchId }))
		recentMatches.push(...loaded)
		if (recentMatches.length > MH.MAX_RECENT_MATCHES) recentMatches = recentMatches.slice(recentMatches.length - MH.MAX_RECENT_MATCHES)
		state.recentMatches = recentMatches

		// buildUsers reaches the Discord REST API, so it runs once matchHistory.mtx is released rather than while a
		// caller holds it. recentMatches reference users by setByUserId and parts.users is display-only, so it fills
		// in late. Release tasks run unawaited, so this one catches its own errors.
		if (userRows.size > 0) {
			addReleaseTask(async () => {
				try {
					const users = await Users.buildUsers([...userRows.values()])
					for (const user of users) Arr.upsertOn(state.parts.users, user, 'discordId')
					state.dispatchUpdate()
				} catch (err) {
					log.error(err, 'enriching match history users failed')
				}
			})
		}
	})
})

// Fills the cache with the newest finished matches. Only at boot: a roll would otherwise re-read the whole of the
// match that just ended under its transaction, for a reader who may never open it, and getMatchEvents fills the
// cache on first open anyway.
//
// One match per turn of the event loop. Reading a match is a synchronous query and parse of every one of its rows,
// and every managed server primes at once while the app boots.
async function primeEventsCache(ctx: C.Db & MH.Ctx & MEC.Ctx & CS.AbortSignal) {
	const matchIdsToPrime = ctx.matchHistory.recentMatches
		.filter((match) => !match.isCurrentMatch && !ctx.matchEventsCache.events.has(match.historyEntryId))
		.slice(-MatchEventsCache.MAX_CACHED_MATCHES)
		.map((match) => match.historyEntryId)
	for (const matchId of matchIdsToPrime) {
		await Timers.setImmediate(undefined, { signal: ctx.signal })
		await MatchEventsCache.getFeedEventsForMatches(ctx, matchId)
	}
}

// Otherwise nothing populates match history until rcon connects and syncs, and a server whose rcon never connects
// has none for its whole life, while the managed server is live from initialization. It still can: this only loads
// what the db already holds, which for a server that has never recorded a match is nothing.
export const initState = Instr.spanOp(
	'initState',
	{ module, levels: { event: 'info' }, mutexes: (ctx) => [ctx.matchHistory.mtx] },
	async (ctx: C.Db & MH.Ctx & MEC.Ctx & CS.AbortSignal) => {
		loadState(ctx)
		addReleaseTask(ctx.matchHistory.dispatchUpdate)
		addReleaseTask(() =>
			primeEventsCache(ctx).catch((err) => {
				if (!Prom.isAbortError(err)) log.error(err, 'priming the match events cache failed')
			}),
		)
		// Runs for the life of the server, off the mutex and off this thread: every match without a scoreline or
		// population samples gets them, oldest history included, at a pace that leaves the rcon loop alone.
		addReleaseTask(() =>
			MatchTallies.runCatchUp(ctx, () => Settings.GLOBAL_SETTINGS.chat).catch((err) => log.error(err, 'match tallies catch-up failed')),
		)
	},
)

/**
 * The in-memory window of recent matches for this server, oldest first, capped at
 * MAX_RECENT_MATCHES. The last entry is the current match, which may still be in progress.
 */
export const getRecentMatches = Instr.spanOp(
	'getRecentMatches',
	{
		module,
		levels: { event: 'trace' },
		mutexes: (ctx) => ctx.matchHistory.mtx,
	},
	async (ctx: MH.Ctx & CS.AbortSignal) => {
		return ctx.matchHistory.recentMatches
	},
)

/** The match in progress, or the most recently finished one. Undefined on a server with no history. */
export const getCurrentMatch = Instr.spanOp(
	'getCurrentMatch',
	{
		module,
		levels: { event: 'trace' },
		mutexes: (ctx) => ctx.matchHistory.mtx,
	},
	async (ctx: MH.Ctx & CS.AbortSignal): Promise<MH.MatchDetails | undefined> => {
		return ctx.matchHistory.recentMatches[ctx.matchHistory.recentMatches.length - 1]
	},
)

/**
 * getCurrentMatch without waiting on matchHistory.mtx, for a caller that holds updateLayerMtx and so must not take it.
 * The window is replaced whole rather than edited, so this reads it from before or after any change in flight.
 */
export function peekCurrentMatch(ctx: MH.Ctx): MH.MatchDetails | undefined {
	return ctx.matchHistory.recentMatches[ctx.matchHistory.recentMatches.length - 1]
}

/**
 * The current match, where its absence is a bug rather than a state to handle: a caller reached only from a live
 * match (an rcon event, an in-game command, an action against players), or one that has just written the row
 * itself. Anything that can run before the first match is recorded takes getCurrentMatch and handles undefined.
 */
export async function requireCurrentMatch(ctx: MH.Ctx & CS.AbortSignal) {
	const match = await getCurrentMatch(ctx)
	if (!match) throw new Error(`No match recorded for server ${ctx.serverId}`)
	return match
}

/** Looks only in the recent window, not the database: null for anything older than it holds. */
export const getMatchById = Instr.spanOp(
	'getMatchById',
	{
		module,
		levels: { event: 'trace' },
		mutexes: (ctx) => ctx.matchHistory.mtx,
	},
	async (ctx: MH.Ctx & CS.AbortSignal, matchId: number) => {
		const match = ctx.matchHistory.recentMatches.find((m) => m.historyEntryId === matchId)
		if (!match) return null
		return match
	},
)

/**
 * A past match's activity feed, replayed on the server so every reader of the match sees what the activity
 * feed shows: the same suppression patterns and the same folding.
 */
export async function getMatchEvents(ctx: C.Db & MEC.Ctx & CS.AbortSignal, matchId: number): Promise<CHAT.EventEnriched[]> {
	const enriched = await MatchEventsCache.getEnrichedEventsForMatches(ctx, Settings.GLOBAL_SETTINGS.chat, matchId)
	return enriched.filter((event) => event.type !== 'NOOP')
}

/**
 * `getMatchEvents`, read fresh rather than through the match events cache. The cache never sees events recorded
 * after its first read of a match, so a read of the latest match, which still gains events after it ends, must not
 * fill it.
 */
export async function readMatchEvents(ctx: C.Db & CS.AbortSignal, matchId: number): Promise<CHAT.EventEnriched[]> {
	const feeds = await MatchEventsCache.readMatchFeeds({ ...ctx, log }, [matchId])
	const enriched = MatchEventsCache.enrichMatchFeed(feeds.get(matchId) ?? [], Settings.GLOBAL_SETTINGS.chat)
	return enriched.filter((event) => event.type !== 'NOOP')
}

function readCurrentMatch(ctx: C.Db & MH.Ctx) {
	const match = DB.get(ctx, Q.latestMatch({ serverId: ctx.serverId }))
	if (!match) return null
	return MH.matchHistoryEntryToMatchDetails(match, true)
}

export const matchHistoryRouter = {
	watchMatchHistoryState: orpcBase
		.meta({ logLevel: 'trace' })
		.input(z.object({ serverId: z.string() }))
		.handler(async function* ({ signal, context: _ctx, input }) {
			const state$ = SquadServer.stream$(_ctx, input.serverId, (ctx) =>
				Rx.defer(() => {
					// a full state first, then only the entries each update changed
					let sent: MH.MatchDetails[] | null = null
					return ctx.matchHistory.update$.pipe(
						Rx.startWith(undefined),
						Rx.map((): MH.PublicMatchHistoryUpdate & Parts<USR.UserPart> => {
							const next = ctx.matchHistory.recentMatches
							const update: MH.PublicMatchHistoryUpdate =
								sent === null ? { code: 'state', recentMatches: next } : MH.diffRecentMatches(sent, next)
							sent = next
							return { ...update, parts: ctx.matchHistory.parts }
						}),
					)
				}),
			).pipe(Rx.Ext.withAbortSignal(signal!))

			yield* Rx.Ext.toAsyncGenerator(state$)
		}),

	getMatchEvents: orpcBase
		.input(
			z.object({
				serverId: z.string(),
				ordinal: z.number(),
				types: z
					.array(z.enum(CHAT.Wire.EVENT_TYPES))
					.optional()
					.describe(
						'Return only events of these types. An APP_EVENT or BURST is kept when an event it groups is of one of these types.',
					),
			}),
		)
		.handler(async ({ input, context: _ctx }) => {
			const ordinal = input.ordinal
			const ctxRes = await SquadServer.tryCtx(_ctx, input.serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			const ctx = ctxRes.ctx

			const currentMatch = await getCurrentMatch(ctx)
			const isCurrentMatch = currentMatch?.ordinal === ordinal
			let match = ctx.matchHistory.recentMatches.find((m) => ctx.serverId === m.serverId && m.ordinal === ordinal)
			if (!match) {
				const matchRaw = DB.get(ctx, Q.matchByOrdinal({ serverId: ctx.serverId, ordinal }))
				if (!matchRaw) return { code: 'err:match-not-found' as const, msg: `No match on this server has ordinal ${ordinal}.` }
				match = MH.matchHistoryEntryToMatchDetails(matchRaw, false)
			}

			const redactions = ER.redactionsFor(await Rbac.getUserAccessCheck(ctx), [ctx.serverId])
			// the current match still gains events, so it must not fill the match events cache
			const all = isCurrentMatch ? await readMatchEvents(ctx, match.historyEntryId) : await getMatchEvents(ctx, match.historyEntryId)
			let events = ER.unwrapRedacted(all, redactions)
			if (input.types) {
				const types = new Set<string>(input.types)
				events = events.filter((event) => CHAT.Wire.hasType(event, types))
			}
			// Wire-encoded because enrichment embeds a player object per event, which is most of what a busy match costs to send.
			return { code: 'ok' as const, events: CHAT.Wire.encode(events) }
		}),

	getPlayerDetails: orpcBase
		.input(
			z.object({
				serverId: z.string(),
				playerId: z.string(),
			}),
		)
		.handler(async ({ input, context: _ctx }) => {
			const ctxRes = await SquadServer.tryCtx(_ctx, input.serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			const ctx = ctxRes.ctx
			const playerId = input.playerId

			const lastConnection = DB.get(ctx, Q.lastConnectionEvent({ playerId, serverId: input.serverId }))
			// an admin list can key a player by either id, so their steam id is worth the lookup even though the
			// window asks by eos
			const player = DB.get(ctx, Q.steamIdOf({ eosId: playerId }))
			const usernames = PlayerUsernames.getPeriods(ctx, playerId)
			const adminLists = await AdminList.getListsForServerId(ctx, input.serverId)

			const ids: SM.PlayerIds.IdQuery<'eos'> = { eos: playerId, steam: player?.steamId?.toString() }
			const standing = AdminList.playerStanding(adminLists, ids)
			// Only meaningful against a server: which groups mark an admin is a property of the lists that server
			// recognises, so the frameless window has no answer and shows no badge.
			const isAdmin = SM.AdminList.isAdminInAny(adminLists, ids as SM.PlayerIds.IdQuery<'steam'>)

			const connectionStatus: { status: 'online'; connectedSince: number } | { status: 'offline'; lastSeen: number | null } =
				lastConnection?.type === 'PLAYER_CONNECTED' || lastConnection?.type === 'PLAYER_RECONCILED'
					? { status: 'online', connectedSince: lastConnection.time.getTime() }
					: lastConnection?.type === 'PLAYER_DISCONNECTED'
						? { status: 'offline', lastSeen: lastConnection.time.getTime() }
						: { status: 'offline', lastSeen: null }

			return { connectionStatus, isAdmin, adminGroups: standing.groups, adminListUrls: standing.listUrls, usernames }
		}),

	// Player-specific events are drawn from the enriched events of the recent matches, cached or re-read per page.
	// The current match is deliberately excluded: the client already has its events live via the chat feed. Pagination
	// counts player-specific events (match-boundary events such as NEW_GAME don't count toward pageSize), but
	// is aligned to match boundaries so pages never overlap. `cursor` is an exclusive upper-bound matchId.
	getPopulation: orpcBase
		.input(z.object({ serverId: z.string(), range: z.enum(Pop.RANGES) }))
		.handler(async ({ input, context: _ctx }) => {
			const ctxRes = await SquadServer.tryCtx(_ctx, input.serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			const ctx = ctxRes.ctx
			const cap = ctx.server.serverInfo$.value?.maxPlayerCount || Pop.DEFAULT_MAX_PLAYERS
			return await MatchPopulation.getRange(ctx, input.range, Date.now(), cap)
		}),

	getSquadDetails: orpcBase
		.input(
			z.object({
				serverId: z.string(),
				uniqueSquadId: z.number(),
			}),
		)
		.handler(async ({ input, context: _ctx }) => {
			const ctxRes = await SquadServer.tryCtx(_ctx, input.serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			const ctx = ctxRes.ctx

			const squadRow = DB.get(ctx, Q.squadById({ id: input.uniqueSquadId }))
			if (!squadRow) throw new Error(`Squad ${input.uniqueSquadId} not found`)
			if (squadRow.matchId === null) return { squad: squadRow, events: [] }

			// the whole match is replayed and then filtered, rather than the squad's events being selected out
			// first: a slice replays against a partial roster, and the match is already the unit everything else
			// reads and caches.
			const redactions = ER.redactionsFor(await Rbac.getUserAccessCheck(ctx), [ctx.serverId])
			const enriched = ER.unwrapRedacted(
				await MatchEventsCache.getEnrichedEventsForMatches(ctx, Settings.GLOBAL_SETTINGS.chat, squadRow.matchId),
				redactions,
			)

			return {
				squad: squadRow,
				events: enriched.filter((event) => CHAT.isSquadFeedEvent(event, input.uniqueSquadId, false)),
			}
		}),
}

export const addNewCurrentMatch = Instr.spanOp(
	'addNewCurrentMatch',
	{ module, levels: { event: 'info' }, mutexes: (ctx) => [ctx.matchHistory.mtx] },
	async (ctx: C.Db & MH.Ctx & MEC.Ctx & SQS.Ctx & CS.AbortSignal, entry: Omit<SchemaModels.NewMatchHistory, 'ordinal' | 'serverId'>) => {
		DB.transaction(ctx, {}, (ctx) => {
			const currentMatch = readCurrentMatch(ctx)
			const ordinal = currentMatch ? currentMatch.ordinal + 1 : 0
			DB.run(
				ctx,
				Q.insertMatch(matchRow({ ...entry, ...MH.layerParts(L.readStoredLayerId(entry.layerId)), ordinal, serverId: ctx.serverId })),
			)

			// events are persisted as they're emitted, so the in-memory caches are just dropped; they only ever
			// hold the current match
			DB.afterCommit(ctx, () => {
				ctx.server.emittedEvents = []
				ctx.server.emittedAppEvents = []
			})

			loadState(ctx, { startAtOrdinal: ordinal })
		})
		addReleaseTask(ctx.matchHistory.dispatchUpdate)

		return { code: 'ok' as const, match: await requireCurrentMatch(ctx) }
	},
)

export const finalizeCurrentMatch = Instr.spanOp(
	'finalizeCurrentMatch',
	{
		module,
		levels: { event: 'info' },
		mutexes: (ctx) => ctx.matchHistory.mtx,
		attrs: (_, currentLayerId) => ({
			[ATTRS.MatchHistory.CURRENT_LAYER_ID]: currentLayerId,
		}),
	},
	async (ctx: C.Db & MH.Ctx & MEC.Ctx & CS.AbortSignal, outcome: MH.MatchOutcome, time: Date) => {
		const res = DB.transaction(ctx, {}, (ctx) => {
			const currentMatch = readCurrentMatch(ctx)
			if (!currentMatch) return { code: 'err:no-match-found' as const, message: 'No match found' }
			if (currentMatch.status !== 'in-progress') {
				log.warn('unable to update current history entry: not in-progress')
				return { code: 'err:match-not-in-progress' as const, message: 'Match not in progress' }
			}

			const withTickets = outcome.type === 'team1' || outcome.type === 'team2'
			DB.run(
				ctx,
				Q.finalizeMatch(withTickets)({
					id: currentMatch.historyEntryId,
					endTime: time,
					outcome: outcome.type === 'unknown' ? null : outcome.type,
					team1Tickets: withTickets ? outcome.team1Tickets : undefined,
					team2Tickets: withTickets ? outcome.team2Tickets : undefined,
				}),
			)
			loadState(ctx, { startAtOrdinal: currentMatch.ordinal })

			return { code: 'ok' as const, matchId: currentMatch.historyEntryId }
		})
		if (res.code !== 'ok') return res
		addReleaseTask(ctx.matchHistory.dispatchUpdate)
		addReleaseTask(() => ctx.matchHistory.finalized$.next({ matchId: res.matchId }))
		return { ...res }
	},
)

/**
 * Runs when rcon is connected to ensure that the match history is up-to-date. If the current layer is unexpected then we insert a new history entry for the current match.
 * Also always loads the match history state.
 */
export const syncWithCurrentLayer = Instr.spanOp(
	'syncWithCurrentLayer',
	{ module, levels: { event: 'info' }, mutexes: (ctx) => ctx.matchHistory.mtx },
	async (ctx: C.Db & MH.Ctx & MEC.Ctx & SQS.Ctx & CS.AbortSignal, _currentLayerOnServer: L.UnvalidatedLayer | L.LayerId) => {
		const currentLayerOnServer = L.toLayer(_currentLayerOnServer)
		const { pushedNewMatch } = DB.transaction(ctx, {}, (ctx) => {
			const currentMatch = readCurrentMatch(ctx)
			if (currentMatch && L.areLayersCompatible(currentMatch.layerId, currentLayerOnServer)) {
				log.info(
					'Current layer %s, is compatible with previously recorded layer %s (%s)',
					currentLayerOnServer.id,
					currentMatch.layerId,
					currentMatch.historyEntryId,
				)
				loadState(ctx)
				return { code: 'ok' as const, pushedNewMatch: false }
			}
			log.info(
				'Current layer %s, is not compatible with previously recorded layer %s (%s)',
				currentLayerOnServer.id,
				currentMatch?.layerId,
				currentMatch?.historyEntryId ?? 'unknown',
			)
			const ordinal = currentMatch ? currentMatch.ordinal + 1 : 0
			DB.run(
				ctx,
				Q.insertMatch(
					matchRow({ serverId: ctx.serverId, layerId: L.toLayerText(currentLayerOnServer.id), ordinal, setByType: 'unknown' }),
				),
			)
			loadState(ctx)
			return { code: 'ok' as const, pushedNewMatch: true }
		})
		addReleaseTask(ctx.matchHistory.dispatchUpdate)
		const currentMatch = await requireCurrentMatch(ctx)
		if (pushedNewMatch) log.info('loaded new current match %s, %d', currentMatch.layerId, currentMatch.historyEntryId)
		return { pushedNewMatch, currentMatch }
	},
)
