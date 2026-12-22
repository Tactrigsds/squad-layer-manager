import * as E from 'drizzle-orm'
import { Worker } from 'node:worker_threads'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import * as Schema from '$root/drizzle/schema'
import * as MatchSummary from '@/components/feed/match-summary'
import { renderRow } from '@/components/feed/render'
import * as RC from '@/components/feed/render-context'
import * as RowText from '@/components/feed/row-text'
import * as ResultTable from '@/components/history/result-table'
import * as HistoryTemplates from '@/components/history/templates'
import { createId } from '@/lib/id'
import * as TZ from '@/lib/time-zones'
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import * as I18n from '@/messages/i18n'
import * as AppEvents from '@/models/app-events.models'
import * as CHAT from '@/models/chat.models'
import type * as CS from '@/models/context-shared.models'
import * as ER from '@/models/event-redaction.models'
import * as HQ from '@/models/history.models'
import * as MH from '@/models/match-history.models'
import * as PG from '@/models/player-groupings.models'
import type * as SM from '@/models/squad.models'
import type * as USR from '@/models/users.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Env from '@/server/env'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Sql from '@/server/sql'
import * as WorkerThreads from '@/server/worker-threads'
import * as AdminList from '@/systems/adminlist.server'
import * as Battlemetrics from '@/systems/battlemetrics.server'
import * as CleanupSys from '@/systems/cleanup.server'
import * as HistoryQuery from '@/systems/history-query.shared'
import type * as HistoryWorker from '@/systems/history-query.worker'
import * as HistoryResolve from '@/systems/history-resolve.server'
import * as MatchHistory from '@/systems/match-history.server'
import * as PlayerUsernames from '@/systems/player-usernames.server'
import * as PluginsSys from '@/systems/plugins.server'
import * as Rbac from '@/systems/rbac.server'
import * as Settings from '@/systems/settings.server'
import * as SquadServer from '@/systems/squad-server.server'

// The history page's server half. A query request is: authorize and resolve on the main thread
// (history-resolve.server.ts), then dispatch the resolved tree to the query engine on a worker thread with
// its own read-only db connection, so a heavy scan never stalls the event loop the rcon and websockets live
// on. A query that arrives with no worker to run it fails: running it here instead would put the scan on
// exactly the loop the worker exists to protect, and one crashed worker would quietly degrade the whole app.

const module = initModule('history')
let log!: CS.Logger
const orpcBase = getOrpcBase(module)
const SQL = Sql.forModule(module)

const envBuilder = Env.getEnvBuilder({ ...Env.groups.general, ...Env.groups.db })
let ENV!: ReturnType<typeof envBuilder>

// -------- the worker --------

let worker: Worker | undefined
let nextSeq = 1
let shuttingDown = false
let rebootAttempts = 0
let rebootTimer: ReturnType<typeof setTimeout> | undefined
const pending = new Map<
	number,
	{ resolve: (res: HistoryWorker.EngineResponse | HistoryQuery.QueryError) => void; reject: (err: unknown) => void }
>()

const REBOOT_DELAYS = [1_000, 5_000, 30_000]

function failPending(err: unknown) {
	for (const p of pending.values()) p.reject(err)
	pending.clear()
}

// A dead worker means no history queries at all, so it is brought back rather than left down until a restart.
// Backed off and capped: a worker that cannot open the db fails the same way every time.
function scheduleReboot() {
	if (shuttingDown || worker || rebootTimer) return
	const delay = REBOOT_DELAYS[Math.min(rebootAttempts, REBOOT_DELAYS.length - 1)]
	rebootAttempts++
	rebootTimer = setTimeout(() => {
		rebootTimer = undefined
		try {
			bootWorker()
		} catch (err) {
			log.error(err, 'history query worker failed to boot; retrying')
			scheduleReboot()
		}
	}, delay)
	rebootTimer.unref()
}

function bootWorker() {
	// under tsx this module's url is the .ts source and the worker needs the loader passed along; from the
	// prod bundle both are built .js chunks side by side in dist-server/
	const isTs = import.meta.url.endsWith('.ts')
	const url = new URL(isTs ? './history-query.worker.ts' : './history-query.worker.js', import.meta.url)
	const w = new Worker(url, {
		workerData: { dbPath: ENV.DB_PATH },
		execArgv: isTs ? ['--import', 'tsx'] : undefined,
	})
	WorkerThreads.track('history-query', w)
	w.on('message', (msg: HistoryWorker.Response) => {
		// the first answer proves this worker works, so a later crash starts its backoff from the top
		rebootAttempts = 0
		const p = pending.get(msg.seq)
		if (!p) return
		pending.delete(msg.seq)
		if (msg.err) p.reject(Object.assign(new Error(msg.err.message), { stack: msg.err.stack }))
		else p.resolve(msg.res!)
	})
	w.on('error', (err) => {
		log.error(err, 'history query worker failed')
		if (worker === w) worker = undefined
		failPending(err)
		scheduleReboot()
	})
	w.on('exit', () => {
		if (worker === w) worker = undefined
		failPending(new Error('history query worker exited'))
		scheduleReboot()
	})
	// the worker must never hold the process open
	w.unref()
	worker = w
}

export function setup() {
	log = module.getLogger()
	ENV = envBuilder()
	try {
		bootWorker()
	} catch (err) {
		// not fatal: SLM managing live servers should not die because the history engine cannot start
		log.error(err, 'history query worker failed to boot; history queries are unavailable until it does')
		scheduleReboot()
	}
	CleanupSys.register(async () => {
		shuttingDown = true
		if (rebootTimer) clearTimeout(rebootTimer)
		await worker?.terminate()
	})
}

async function dispatch(
	ctx: CS.AbortSignal,
	req: HistoryWorker.EngineRequest,
): Promise<HistoryWorker.EngineResponse | HistoryQuery.QueryError> {
	if (!worker) return { code: 'err:engine-unavailable', message: 'the history query engine is not running' }
	const seq = nextSeq++
	// a running scan is synchronous sqlite and cannot be interrupted, so the worker stops at its next phase
	// boundary, or skips the request if it has not started
	const onAbort = () => {
		const p = pending.get(seq)
		if (!p) return
		pending.delete(seq)
		worker?.postMessage({ cancel: seq } satisfies HistoryWorker.Request)
		p.reject(ctx.signal.reason)
	}
	try {
		return await new Promise((resolve, reject) => {
			pending.set(seq, { resolve, reject })
			ctx.signal.addEventListener('abort', onAbort)
			worker!.postMessage({ seq, req } satisfies HistoryWorker.Request)
		})
	} finally {
		ctx.signal.removeEventListener('abort', onAbort)
	}
}

// -------- queries --------

// where the page after `hits` starts, if there is one: a full page may have more behind it
function nextCursorOf(hits: HistoryWorker.EventHit[]): HQ.EventCursor | undefined {
	const last = hits.at(-1)
	if (hits.length < HQ.PAGE_SIZES.events || !last) return undefined
	return { time: last.time.getTime(), serverEventId: last.serverEventId, appEventId: last.appEventId }
}

// what server-side rendering needs to know about the viewer, since row markup depends on both
const RenderSchema = z.object({
	displayTeamsNormalized: z.boolean().prefault(true),
	locale: z.string().max(35).prefault('en'),
	// the zone `tz=local` means, which only the viewer's browser knows. Absent for a caller with no browser behind it,
	// which takes the defaultTimeZone setting instead
	viewerTimeZone: z.string().max(64).refine(TZ.isValid, 'unknown time zone').optional(),
})
type RenderOpts = z.infer<typeof RenderSchema>
export const DEFAULT_RENDER: RenderOpts = RenderSchema.parse({})

// a name picker only has to show enough to pick from; a needle matching thousands is a needle to keep typing
const PLAYER_SEARCH_LIMIT = 25

namespace Q {
	const userIdsP = SQL.params({ ids: SQL.list(Schema.users.discordId) })
	export const userNamesByIds = SQL.def(
		'userNamesByIds',
		userIdsP,
		SQL.select({ discordId: Schema.users.discordId, nickname: Schema.users.nickname, username: Schema.discordAccounts.username })
			.from(Schema.users)
			.innerJoin(Schema.discordAccounts, E.eq(Schema.discordAccounts.discordId, Schema.users.discordId))
			.where(SQL.inJson(Schema.users.discordId, userIdsP.ids)),
	)
	const steamIdsP = SQL.params({ ids: SQL.list(Schema.players.steamId) })
	export const playerNamesBySteamIds = SQL.def(
		'playerNamesBySteamIds',
		steamIdsP,
		SQL.select({ steamId: Schema.players.steamId, username: Schema.players.username })
			.from(Schema.players)
			.where(SQL.inJson(Schema.players.steamId, steamIdsP.ids)),
	)
	const playerP = SQL.params({ eosId: Schema.players.eosId })
	export const playerById = SQL.def(
		'playerById',
		playerP,
		SQL.select({ username: Schema.players.username, tag: Schema.players.tag, steamId: Schema.players.steamId })
			.from(Schema.players)
			.where(E.eq(Schema.players.eosId, playerP.eosId)),
	)
	const eosIdsP = SQL.params({ ids: SQL.list(Schema.players.eosId) })
	export const playerSearchResults = SQL.def(
		'playerSearchResults',
		eosIdsP,
		SQL.select({ eosId: Schema.players.eosId, username: Schema.players.username })
			.from(Schema.players)
			.where(SQL.inJson(Schema.players.eosId, eosIdsP.ids))
			.limit(PLAYER_SEARCH_LIMIT),
	)
	export const allUserNames = SQL.def(
		'allUserNames',
		SQL.params({}),
		SQL.select({ discordId: Schema.users.discordId, nickname: Schema.users.nickname, username: Schema.discordAccounts.username })
			.from(Schema.users)
			.innerJoin(Schema.discordAccounts, E.eq(Schema.discordAccounts.discordId, Schema.users.discordId)),
		{ scans: ['users', 'discordAccounts'] },
	)
	const playerLabelsP = SQL.params({ steamIds: SQL.list(Schema.players.steamId), hexIds: SQL.list(Schema.players.eosId) })
	export const playersByIdRefs = SQL.def(
		'playersByIdRefs',
		playerLabelsP,
		SQL.select({
			eosId: Schema.players.eosId,
			steamId: Schema.players.steamId,
			epicId: Schema.players.epicId,
			username: Schema.players.username,
		})
			.from(Schema.players)
			.where(
				E.or(
					SQL.inJson(Schema.players.steamId, playerLabelsP.steamIds),
					SQL.inJson(Schema.players.eosId, playerLabelsP.hexIds),
					SQL.inJson(Schema.players.epicId, playerLabelsP.hexIds),
				),
			),
	)
	const ownerP = SQL.params({ ownerId: Schema.savedQueries.ownerId })
	export const savedQueriesVisibleTo = SQL.def(
		'savedQueriesVisibleTo',
		ownerP,
		SQL.select({ row: Schema.savedQueries, ownerName: Schema.discordAccounts.username })
			.from(Schema.savedQueries)
			.leftJoin(Schema.discordAccounts, E.eq(Schema.discordAccounts.discordId, Schema.savedQueries.ownerId))
			.where(E.or(E.eq(Schema.savedQueries.ownerId, ownerP.ownerId), E.eq(Schema.savedQueries.visibility, SQL.lit('shared'))))
			.orderBy(E.desc(Schema.savedQueries.updatedAt)),
		{ scans: ['savedQueries'] },
	)
	const savedIdP = SQL.params({ id: Schema.savedQueries.id })
	export const savedQueryById = SQL.def(
		'savedQueryById',
		savedIdP,
		SQL.select().from(Schema.savedQueries).where(E.eq(Schema.savedQueries.id, savedIdP.id)),
	)
	export const deleteSavedQuery = SQL.def(
		'deleteSavedQuery',
		savedIdP,
		SQL.delete(Schema.savedQueries).where(E.eq(Schema.savedQueries.id, savedIdP.id)),
	)
	const updateSavedP = SQL.params({
		id: Schema.savedQueries.id,
		name: Schema.savedQueries.name,
		visibility: Schema.savedQueries.visibility,
		query: Schema.savedQueries.query,
		updatedAt: Schema.savedQueries.updatedAt,
	})
	export const updateSavedQuery = SQL.def(
		'updateSavedQuery',
		updateSavedP,
		SQL.update(Schema.savedQueries)
			.set({
				name: updateSavedP.name,
				visibility: updateSavedP.visibility,
				query: updateSavedP.query,
				updatedAt: updateSavedP.updatedAt,
			})
			.where(E.eq(Schema.savedQueries.id, updateSavedP.id)),
	)
	const insertSavedP = SQL.params({
		id: Schema.savedQueries.id,
		name: Schema.savedQueries.name,
		ownerId: Schema.savedQueries.ownerId,
		visibility: Schema.savedQueries.visibility,
		query: Schema.savedQueries.query,
		createdAt: Schema.savedQueries.createdAt,
		updatedAt: Schema.savedQueries.updatedAt,
	})
	export const insertSavedQuery = SQL.def('insertSavedQuery', insertSavedP, SQL.insert(Schema.savedQueries).values(insertSavedP))
}

// what running a query needs: the db, and the user whose server visibility bounds it
type QueryCtx = C.Db & USR.Ctx.Id & CS.AbortSignal

/**
 * Refuses a user who may not query history (see RBAC `history:query`). Every entry point checks it for itself: the
 * rpc procedures here, the url's raw forms (fastify.server.ts) and the discord listener (history-links.server.ts).
 */
type Resolved = Extract<Awaited<ReturnType<typeof resolveForQuery>>, { code: 'ok' }>

// one page of a players result, `page` counted from 0
async function playersPage(ctx: QueryCtx, resolved: Resolved, query: HQ.Query, page: number) {
	const res = await dispatch(ctx, {
		kind: 'players',
		node: resolved.node,
		bounds: resolved.bounds,
		group: HQ.groupPlayerRefs(query),
		displayGrouping: query.grouping,
		minMatches: query.minMatches,
		totals: HQ.playerTotalBounds(query),
		incidents: HQ.incidentFilter(query),
		minIncidents: query.minIncidents,
		sort: HQ.playerSort(query),
		limit: HQ.PAGE_SIZES.players,
		offset: page * HQ.PAGE_SIZES.players,
	})
	if (res.code !== 'ok') return res
	if (res.kind !== 'players') throw new Error('engine returned a mismatched response kind')
	return { code: 'ok' as const, rows: res.rows, total: res.total }
}

// How a players row shows its group: by name, in the color the roster gives the group. Undefined for every row of a
// query that names no grouping, since the table then has no group column.
async function rowGroupOf(ctx: QueryCtx, query: HQ.Query): Promise<(row: HQ.PlayerRow) => HistoryTemplates.RowGroup | undefined> {
	const groupingId = query.grouping
	if (groupingId === undefined) return () => undefined
	const groupings = Settings.GLOBAL_SETTINGS.playerGroupings
	const orgFlags = await Battlemetrics.getOrgFlags(ctx)
	return (row) => (row.group ? { name: row.group, color: PG.groupColorOf(groupings, groupingId, row.group, orgFlags) } : null)
}

// one page of a matches result, `page` counted from 0
async function matchesPage(ctx: QueryCtx, resolved: Resolved, query: HQ.Query, page: number) {
	const res = await dispatch(ctx, {
		kind: 'matches',
		node: resolved.node,
		bounds: resolved.bounds,
		sort: HQ.matchSort(query),
		limit: HQ.PAGE_SIZES.matches,
		offset: page * HQ.PAGE_SIZES.matches,
	})
	if (res.code !== 'ok') return res
	if (res.kind !== 'matches') throw new Error('engine returned a mismatched response kind')
	const matches = res.rows.flatMap((row) => toMatchDetails(row) ?? [])
	return {
		code: 'ok' as const,
		matches,
		setByNames: setByNames(ctx, matches),
		// keyed by match id, since a row toMatchDetails drops has no details to hang a count on
		eventCounts: res.events,
		incidentCounts: res.incidents,
		total: res.total,
	}
}

// a matches page as the rows the page and the text table are built from
function matchRows(res: Extract<Awaited<ReturnType<typeof matchesPage>>, { code: 'ok' }>): ResultTable.MatchRow[] {
	return res.matches.map((details) => ({
		details,
		events: res.eventCounts[details.historyEntryId] ?? 0,
		incidents: res.incidentCounts[details.historyEntryId] ?? 0,
		setBy: MatchSummary.setByText(details.layerSource, res.setByNames),
	}))
}

// The names behind each match's layer source, for its "set by" cell. One query per kind of id over the whole page.
function setByNames(ctx: C.Db, matches: MH.MatchDetails[]): MatchSummary.SetByNames {
	const userIds = new Set<bigint>()
	const steamIds = new Set<bigint>()
	const pluginIds = new Set<string>()
	for (const { layerSource: source } of matches) {
		if (source.type === 'manual') userIds.add(source.userId)
		else if (source.type === 'plugin') pluginIds.add(source.pluginId)
		else if (source.type === 'layer-request') {
			for (const requester of source.requesters) {
				if (requester.discordId !== undefined) userIds.add(requester.discordId)
				if (requester.steamId !== undefined) steamIds.add(BigInt(requester.steamId))
			}
		}
	}
	const users = userIds.size > 0 ? DB.all(ctx, Q.userNamesByIds({ ids: [...userIds] })) : []
	const players = steamIds.size > 0 ? DB.all(ctx, Q.playerNamesBySteamIds({ ids: [...steamIds] })) : []
	const pluginNames = new Map(PluginsSys.listRuntimeInfo().map((p) => [p.id, p.name]))
	return {
		users: Object.fromEntries(users.map((u) => [u.discordId.toString(), u.nickname || u.username])),
		players: Object.fromEntries(players.flatMap((p) => (p.steamId === null ? [] : [[p.steamId.toString(), p.username]]))),
		plugins: Object.fromEntries([...pluginIds].flatMap((id) => (pluginNames.has(id) ? [[id, pluginNames.get(id)!]] : []))),
	}
}

async function resolveForQuery(ctx: QueryCtx, query: HQ.Query) {
	const node = HQ.queryFilterNode(query)
	const problems = HQ.validateQueryNode(node)
	if (problems.length > 0) {
		return {
			code: 'err:invalid-query' as const,
			message: problems.map((p) => ('column' in p ? `unknown column ${p.column}` : p.code)).join('; '),
		}
	}
	const canAccess = await Rbac.getUserAccessCheck(ctx)
	const visible = await HistoryResolve.visibleServerIds(ctx)
	const scoped = HistoryQuery.boundsOf(query, visible)
	const redactions = ER.redactionsFor(canAccess, scoped.serverIds ?? visible)
	const bounds = { ...scoped, redactions }
	const reachable = HistoryQuery.reachableGuardedTypes(node)
	const mayBeRedacted = redactions.some((r) => reachable.has(r.type))
	const rewritten = await HistoryResolve.rewriteLayerNodes(ctx, node, bounds)
	if (rewritten.code !== 'ok') return rewritten
	return {
		code: 'ok' as const,
		node: rewritten.node,
		bounds,
		mayBeRedacted,
		unrecognisedLayerMatches: rewritten.unrecognisedLayerMatches,
	}
}

export const router = {
	query: orpcBase
		.input(
			z.object({
				query: HQ.QuerySchema,
				// events page backwards from newest by compound cursor; players/matches page by offset
				cursor: HQ.EventCursorSchema.optional().describe('For an events query: the nextCursor of the previous page.'),
				page: z.number().int().nonnegative().prefault(0).describe('For a players or matches query: the page number, from 0.'),
				render: RenderSchema.prefault({}),
				// 'html' is the default because a results feed only displays what it gets; 'wire' is for a caller that
				// has to do something with the results themselves, like interleave events with live ones (the player
				// details window).
				format: z
					.enum(['html', 'wire'])
					.prefault('html')
					.describe(
						'html returns rendered rows in rowsHtml. wire returns data instead: events in `events`, players in `rows`, matches in `matches`.',
					),
				// keep the match-boundary events of the matches on the page, even though no filter selected
				// them. A slice of one player's history reads as a flat run of events without them.
				includeMatchBoundaries: z.boolean().prefault(false),
			}),
		)
		.handler(async ({ input, context: ctx }) => {
			const { from, to } = input.query
			if (from !== undefined && to !== undefined && from > to) {
				return { code: 'err:invalid-range' as const, msg: '`from` is later than `to`.' }
			}
			const resolved = await resolveForQuery(ctx, input.query)
			if (resolved.code !== 'ok') return resolved
			const { node, bounds, unrecognisedLayerMatches, mayBeRedacted } = resolved

			switch (input.query.type) {
				case 'events': {
					const order = input.query.order ?? 'newest'
					const res = await dispatch(ctx, {
						kind: 'events',
						node,
						bounds,
						cursor: input.cursor,
						pageSize: HQ.PAGE_SIZES.events,
						withTotal: !input.cursor,
						order,
						chat: Settings.GLOBAL_SETTINGS.chat,
						includeMatchBoundaries: input.includeMatchBoundaries,
					})
					if (res.code !== 'ok') return res
					if (res.kind !== 'events') throw new Error('engine returned a mismatched response kind')
					const page = assembleEventPage(ctx, input.query, res, input.render, input.format)
					return {
						code: 'ok' as const,
						type: 'events' as const,
						...page,
						nextCursor: nextCursorOf(res.hits),
						total: res.total,
						totalCapped: res.totalCapped,
						unrecognisedLayerMatches,
						mayBeRedacted,
					}
				}
				case 'players': {
					const res = await playersPage(ctx, resolved, input.query, input.page)
					if (res.code !== 'ok') return res
					const timeZone = resultZone(input.query, input.render, () => [HQ.soleServerId(input.query)])
					const base = { code: 'ok' as const, type: 'players' as const, total: res.total, unrecognisedLayerMatches, mayBeRedacted }
					if (input.format === 'wire') return { ...base, rowsHtml: [] as string[], rows: res.rows }
					const rowGroup = await rowGroupOf(ctx, input.query)
					const rowsHtml = withResultsAmbient(input.render, timeZone, () =>
						res.rows.map((row) =>
							renderToStaticMarkup(createElement(HistoryTemplates.PlayerRow, { row, timeZone, group: rowGroup(row) })),
						),
					)
					return { ...base, rowsHtml, rows: null }
				}
				case 'matches': {
					const res = await matchesPage(ctx, resolved, input.query, input.page)
					if (res.code !== 'ok') return res
					const timeZone = resultZone(input.query, input.render, () => res.matches.map((details) => details.serverId))
					const { displayTeamsNormalized } = input.render
					const rowsHtml =
						input.format === 'wire'
							? []
							: withResultsAmbient(input.render, timeZone, () =>
									matchRows(res).map((row) =>
										renderToStaticMarkup(createElement(HistoryTemplates.MatchRow, { ...row, displayTeamsNormalized, timeZone })),
									),
								)
					// the matches stay as data: the events a row expands to resolve their match tooltips and server frames against them
					return {
						code: 'ok' as const,
						type: 'matches' as const,
						rowsHtml,
						matches: res.matches,
						total: res.total,
						unrecognisedLayerMatches,
						mayBeRedacted,
					}
				}
				default:
					assertNever(input.query.type)
			}
		}),

	// the text a copied selection puts on the clipboard, in the query's time zone
	selectionText: orpcBase
		.input(
			z.object({
				query: HQ.QuerySchema,
				sel: HQ.RowSelectionParamSchema,
				render: RenderSchema.prefault({}),
			}),
		)
		.handler(async ({ input, context: ctx }) => {
			return selectionText(ctx, input.query, { anchor: input.sel[0], head: input.sel[1] }, input.render)
		}),

	// Who a player is, independent of any server: what the frameless player-details window opens with. Their ids and
	// the admin-list groups they hold are true of the person; whether those groups make them an admin is a property of
	// the lists a *server* recognises, so there is deliberately no isAdmin here and the window shows no badge.
	playerInfo: orpcBase.input(z.object({ playerId: z.string() })).handler(async ({ input, context: ctx }) => {
		const row = DB.get(ctx, Q.playerById({ eosId: input.playerId }))
		if (!row) return { code: 'err:not-found' as const }
		const usernames = PlayerUsernames.getPeriods(ctx, input.playerId)
		const adminLists = await AdminList.getAllLists(ctx)
		const ids: SM.PlayerIds.IdQuery<'eos'> = { eos: input.playerId, steam: row.steamId?.toString() }
		const standing = AdminList.playerStanding(adminLists, ids)
		return {
			code: 'ok' as const,
			username: row.username,
			tag: row.tag || null,
			steamId: row.steamId?.toString() ?? null,
			adminGroups: standing.groups,
			adminListUrls: standing.listUrls,
			usernames,
		}
	}),

	// what the player field's combo-box lists as you type: a pasted steam, eos or epic id finds its player, and
	// anything else is a name substring, which the trigram index makes an index lookup (resolveNamedPlayerIds)
	searchPlayers: orpcBase.input(z.object({ needle: z.string() })).handler(({ input, context: ctx }) => {
		const needle = input.needle.trim()
		const eosIds = HQ.isPlayerIdRef(needle)
			? HistoryQuery.resolvePlayerRefs(ctx, [needle])
			: HistoryQuery.resolveNamedPlayerIds(ctx, needle)
		if (eosIds.length === 0) return { code: 'ok' as const, players: [] }
		const rows = DB.all(ctx, Q.playerSearchResults({ ids: eosIds }))
		return { code: 'ok' as const, players: rows }
	}),

	// Every SLM user, for the user field to search and to label its selection from. Listed rather than
	// searched: an install has hundreds of users where it has hundreds of thousands of players, so the whole
	// table is cheaper than a round trip per keystroke plus another to name what is already selected.
	listUsers: orpcBase.handler(({ context: ctx }) => {
		const rows = DB.all(ctx, Q.allUserNames({}))
		return { code: 'ok' as const, users: rows.map((r) => ({ userId: r.discordId.toString(), name: r.nickname || r.username })) }
	}),

	// names for players already chosen, which the search-by-needle path cannot supply: a query arriving by
	// url or as a saved row carries ids nobody typed a needle for. Each id-shaped ref comes back with the eos id it
	// resolves to, since a ref may be a steam or epic id.
	playerLabels: orpcBase.input(z.object({ playerIds: z.array(z.string()) })).handler(({ input, context: ctx }) => {
		const steam64s: bigint[] = []
		const hexIds: string[] = []
		for (const ref of input.playerIds) {
			if (HQ.STEAM64_RE.test(ref)) steam64s.push(BigInt(ref))
			else if (HQ.EOS_ID_RE.test(ref)) hexIds.push(ref.toLowerCase())
		}
		if (steam64s.length === 0 && hexIds.length === 0) return { code: 'ok' as const, players: [] }
		const rows = DB.all(ctx, Q.playersByIdRefs({ steamIds: steam64s, hexIds }))
		const byRef = new Map<string, { eosId: string; username: string }>()
		for (const r of rows) {
			const player = { eosId: r.eosId, username: r.username }
			byRef.set(r.eosId, player)
			if (r.steamId !== null) byRef.set(r.steamId.toString(), player)
			if (r.epicId !== null) byRef.set(r.epicId, player)
		}
		const players: { ref: string; eosId: string; username: string }[] = []
		for (const ref of input.playerIds) {
			const player = byRef.get(HQ.EOS_ID_RE.test(ref) ? ref.toLowerCase() : ref)
			if (player) players.push({ ref, ...player })
		}
		return { code: 'ok' as const, players }
	}),

	// -------- saved queries --------

	listSaved: orpcBase.handler(({ context: ctx }) => {
		const rows = DB.all(ctx, Q.savedQueriesVisibleTo({ ownerId: ctx.user.discordId }))
		const out: (HQ.SavedQuery & { ownerName: string | null })[] = []
		for (const { row, ownerName } of rows) {
			const query = HQ.QuerySchema.safeParse(row.query)
			if (!query.success) {
				log.warn('saved query %s does not parse; skipping', row.id)
				continue
			}
			out.push({
				id: row.id,
				name: row.name,
				ownerId: row.ownerId,
				ownerName,
				visibility: row.visibility,
				query: query.data,
				updatedAt: row.updatedAt.getTime(),
			})
		}
		return { code: 'ok' as const, queries: out }
	}),

	save: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ id: HQ.SAVED_QUERY_ID.optional() }).extend(HQ.SavedQueryUpdateSchema.shape))
		.handler(({ input, context: ctx }) => {
			if (input.id) {
				const existing = DB.get(ctx, Q.savedQueryById({ id: input.id }))
				if (!existing) return { code: 'err:not-found' as const }
				if (existing.ownerId !== ctx.user.discordId) return { code: 'err:not-owner' as const }
				DB.run(
					ctx,
					Q.updateSavedQuery({
						id: input.id,
						name: input.name,
						visibility: input.visibility,
						query: input.query,
						updatedAt: new Date(),
					}),
				)
				return { code: 'ok' as const, id: input.id }
			}
			const id = createId(12)
			const now = new Date()
			DB.run(
				ctx,
				Q.insertSavedQuery({
					id,
					name: input.name,
					ownerId: ctx.user.discordId,
					visibility: input.visibility,
					query: input.query,
					createdAt: now,
					updatedAt: now,
				}),
			)
			return { code: 'ok' as const, id }
		}),

	deleteSaved: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ id: HQ.SAVED_QUERY_ID }))
		.handler(({ input, context: ctx }) => {
			const existing = DB.get(ctx, Q.savedQueryById({ id: input.id }))
			if (!existing) return { code: 'err:not-found' as const }
			if (existing.ownerId !== ctx.user.discordId) return { code: 'err:not-owner' as const }
			DB.run(ctx, Q.deleteSavedQuery({ id: input.id }))
			return { code: 'ok' as const }
		}),
}

function toMatchDetails(row: (typeof Schema.matchHistory)['$inferSelect']): MH.MatchDetails | undefined {
	try {
		const managed = SquadServer.globalState.managedServers.get(row.serverId)
		const isCurrentMatch = !!managed && MatchHistory.peekCurrentMatch(managed)?.historyEntryId === row.id
		return MH.matchHistoryEntryToMatchDetails(row, isCurrentMatch)
	} catch (err) {
		log.warn(err, 'match %d does not map to details; dropping it from the page', row.id)
		return undefined
	}
}

// Event bodies are read, replayed and filtered to the page on the worker (see loadEventPage there). The rows go
// out as rendered html rather than event data: the same builders the live feed uses run here against a shadow
// dom, the client inserts the strings and holds them behind content-visibility, and interactivity is all
// attributes resolved against the client's scope (see feed/render-context.ts).
function assembleEventPage(ctx: QueryCtx, query: HQ.Query, page: HistoryWorker.EventPage, render: RenderOpts, format: 'html' | 'wire') {
	const matches = page.matches.flatMap((row) => toMatchDetails(row) ?? [])
	if (format === 'wire') return { rowsHtml: [] as string[], events: page.events, matches }
	const events = page.events ? CHAT.Wire.decode(page.events) : []
	const timeZone = resultZone(query, render, () => eventServerIds(events, matches))
	const rows = renderEventRows(events, matches, render, actorLabels(ctx, events), timeZone, HQ.focusItemId(query))
	return { rowsHtml: rows, events: null, matches }
}

/** `serverIds` are the servers the result's rows are from, read only where the defaultTimeZone setting needs them. */
function resultZone(query: HQ.Query, render: RenderOpts, serverIds: () => Iterable<string | undefined>): string {
	const local = () => render.viewerTimeZone ?? defaultZone(serverIds())
	return HQ.zoneFor(query.tz, { local, ofServer: serverZone })
}

function defaultZone(serverIds: Iterable<string | undefined>): string {
	const setting = Settings.GLOBAL_SETTINGS.defaultTimeZone
	if (setting !== 'server') return setting
	const servers = new Set(serverIds)
	const [sole] = servers
	return (servers.size === 1 && sole !== undefined ? serverZone(sole) : undefined) ?? 'UTC'
}

function serverZone(serverId: string): string | undefined {
	return Settings.getServerEntry(serverId)?.timeZone
}

function* eventServerIds(events: CHAT.EventEnriched[], matches: Iterable<MH.MatchDetails>): Generator<string | undefined> {
	const serverOfMatch = new Map<number, string>()
	for (const match of matches) serverOfMatch.set(match.historyEntryId, match.serverId)
	for (const event of events) {
		if (event.type === 'APP_EVENT' && event.appEvent.serverId) yield event.appEvent.serverId
		else yield event.matchId === null || event.matchId === undefined ? undefined : serverOfMatch.get(event.matchId)
	}
}

// display names for the actors the page's app events name. Resolved here rather than by the rows, which are inert
// templates: the same lookup the client does through its stores (see use-actor-labels.ts).
function actorLabels(ctx: C.Db, events: CHAT.EventEnriched[]) {
	const userIds = new Set<USR.UserId>()
	for (const event of events) {
		if (event.type !== 'APP_EVENT') continue
		for (const id of AppEvents.iterAssocUserIds(event.appEvent)) userIds.add(id)
	}
	// nickname over the discord username, and no discord fetch: a row is not worth a round trip per actor, and
	// this is the fallback every lookup lands on anyway when discord is disabled (see selectBestDisplayName)
	const users = userIds.size > 0 ? DB.all(ctx, Q.userNamesByIds({ ids: [...userIds] })) : []
	const names = new Map(users.map((u) => [u.discordId, u.nickname || u.username]))
	const pluginNames = new Map(PluginsSys.listRuntimeInfo().map((p) => [p.id, p.name]))
	return {
		userLabel: (userId: USR.UserId) => names.get(userId),
		pluginName: (pluginId: string) => pluginNames.get(pluginId),
	}
}

function resultsRenderCtx(
	matches: MH.MatchDetails[],
	render: RenderOpts,
	labels: Pick<RC.RenderCtx, 'userLabel' | 'pluginName'>,
): RC.RenderCtx {
	const byId = new Map(matches.map((m) => [m.historyEntryId, m]))
	return {
		scopeId: '',
		stores: {} as never,
		outletKey: 'default',
		zIndexBase: 0,
		displayTeamsNormalized: render.displayTeamsNormalized,
		showTeamlessChat: true,
		placeholderUndrawn: true,
		matchById: (matchId) => (matchId === null || matchId === undefined ? undefined : byId.get(matchId)),
		latestMatch: undefined,
		currentMatch: undefined,
		groupColor: () => null,
		...labels,
	}
}

// Safe to set-and-restore without a scope: `fn` is synchronous, so nothing else can read the ambient locale while
// it is ours. Same for the timestamp format: results span days and servers, so a row's time on its own does not
// place it, unlike in a feed of one match.
function withResultsAmbient<T>(render: RenderOpts, timeZone: string, fn: () => T, opts?: { fullTimestamps?: boolean }): T {
	const prevLocale = I18n.getAmbientLocale()
	I18n.setAmbientLocale(render.locale)
	const prevFull = RC.setFullTimestamps(opts?.fullTimestamps ?? true)
	const prevZone = RC.setTimeZone(timeZone)
	try {
		return fn()
	} finally {
		I18n.setAmbientLocale(prevLocale)
		RC.setFullTimestamps(prevFull)
		RC.setTimeZone(prevZone)
		RC.setRowMatchId(undefined)
	}
}

function renderEventRows(
	events: CHAT.EventEnriched[],
	matches: MH.MatchDetails[],
	render: RenderOpts,
	labels: Pick<RC.RenderCtx, 'userLabel' | 'pluginName'>,
	timeZone: string,
	focusItemId?: string,
): string[] {
	const rctx = { ...resultsRenderCtx(matches, render, labels), focusItemId }
	// a queue item's history dates each match on its start line, so its rows only need their time of day
	return withResultsAmbient(
		render,
		timeZone,
		() => {
			const out: string[] = []
			for (const event of events) {
				// per row rather than per pass: results span matches, and which one a row is from is the thing a
				// timestamp alone does not say
				// a queue item's history heads each match instead (see NewGame)
				if (focusItemId === undefined) RC.setRowMatchId(event.matchId ?? undefined)
				const html = renderRow(rctx, event)
				if (html !== '') out.push(RC.withRowIdentity(html, event))
			}
			return out
		},
		{ fullTimestamps: focusItemId === undefined },
	)
}

// -------- results as text and csv --------
//
// Events as copying rows in the feed gives them (see row-text.ts), always with match boundaries, the way the page
// shows events. Players and matches as a table (see result-table.ts). Scoped to the servers `ctx.user` can see,
// like any query.

// how far a selection's ends are looked for, the same bound the page itself pages to when a link opens
const SELECTION_MAX_PAGES = 20

async function eventsPage(ctx: QueryCtx, resolved: Resolved, order: HistoryWorker.EventOrder, cursor: HQ.EventCursor | undefined) {
	const res = await dispatch(ctx, {
		kind: 'events',
		node: resolved.node,
		bounds: resolved.bounds,
		cursor,
		pageSize: HQ.PAGE_SIZES.events,
		withTotal: false,
		order,
		chat: Settings.GLOBAL_SETTINGS.chat,
		includeMatchBoundaries: true,
	})
	if (res.code !== 'ok') return res
	if (res.kind !== 'events') throw new Error('engine returned a mismatched response kind')
	return {
		code: 'ok' as const,
		events: res.events ? CHAT.Wire.decode(res.events) : [],
		matches: res.matches.flatMap((row) => toMatchDetails(row) ?? []),
		nextCursor: nextCursorOf(res.hits),
	}
}

function eventsAsText(ctx: QueryCtx, events: CHAT.EventEnriched[], matches: MH.MatchDetails[], render: RenderOpts, timeZone: string) {
	const rctx = resultsRenderCtx(matches, render, actorLabels(ctx, events))
	return withResultsAmbient(render, timeZone, () => RowText.eventsText(rctx, events, { timeZone, withMatchIds: true }))
}

/** The events between a selection's ends in `query`'s results. Pages until both ends are in; `err:not-found` when they never are. */
export async function selectionText(ctx: QueryCtx, query: HQ.Query, selection: RC.RowSelection, render: RenderOpts) {
	if (query.type !== 'events') return { code: 'err:not-events' as const }
	const resolved = await resolveForQuery(ctx, query)
	if (resolved.code !== 'ok') return resolved
	const order = query.order ?? 'newest'
	const events: CHAT.EventEnriched[] = []
	const matches = new Map<number, MH.MatchDetails>()
	// each page carries the NEW_GAME of every match on it, so a match spanning pages repeats it
	const seen = new Set<CHAT.EventEnriched['id']>()
	let cursor: HQ.EventCursor | undefined
	for (let page = 0; page < SELECTION_MAX_PAGES; page++) {
		const res = await eventsPage(ctx, resolved, order, cursor)
		if (res.code !== 'ok') return res
		for (const event of res.events) {
			if (seen.has(event.id)) continue
			seen.add(event.id)
			events.push(event)
		}
		for (const match of res.matches) matches.set(match.historyEntryId, match)

		const selected = RC.selectedEvents(events, selection)
		if (selected) {
			let from = Infinity
			let to = -Infinity
			for (const event of selected) {
				if (event.time < from) from = event.time
				if (event.time > to) to = event.time
			}
			const timeZone = resultZone(query, render, () => eventServerIds(selected, matches.values()))
			const text = eventsAsText(ctx, selected, [...matches.values()], render, timeZone)
			return { code: 'ok' as const, text, count: selected.length, from, to, timeZone }
		}
		if (!res.nextCursor) break
		cursor = res.nextCursor
	}
	return { code: 'err:not-found' as const }
}

/**
 * The history url answered in one of its raw forms (see HQ.rawContentTypes), with the params of the page after it
 * when there is one. Events: the url's selection when it has one, else the page of events its cursor starts. Players
 * and matches: the page it names, as a table.
 */
export async function searchRaw(ctx: QueryCtx, search: HQ.Search, contentType: 'text/plain' | 'text/csv', render: RenderOpts) {
	const { query, sel, cursor, page = 1 } = HQ.splitSearch(search)
	if (!HQ.rawContentTypes(query.type).includes(contentType)) return { code: 'err:no-raw-form' as const }
	if (query.type === 'events' && sel) {
		const res = await selectionText(ctx, query, { anchor: sel[0], head: sel[1] }, render)
		return res.code === 'ok' ? { code: 'ok' as const, body: res.text, next: undefined } : res
	}
	const resolved = await resolveForQuery(ctx, query)
	if (resolved.code !== 'ok') return resolved
	const tableOpts = (timeZone: string): ResultTable.TableOpts => ({ timeZone, displayTeamsNormalized: render.displayTeamsNormalized })
	const format = (table: ResultTable.Table) => (contentType === 'text/csv' ? ResultTable.tableCsv(table) : ResultTable.tableText(table))
	const nextPage = (total: number, size: number): HQ.SearchExtras | undefined => (page * size < total ? { page: page + 1 } : undefined)

	switch (query.type) {
		case 'events': {
			const res = await eventsPage(ctx, resolved, query.order ?? 'newest', cursor)
			if (res.code !== 'ok') return res
			const next: HQ.SearchExtras | undefined = res.nextCursor ? { cursor: res.nextCursor } : undefined
			const timeZone = resultZone(query, render, () => eventServerIds(res.events, res.matches))
			return { code: 'ok' as const, body: eventsAsText(ctx, res.events, res.matches, render, timeZone), next }
		}
		case 'players': {
			const res = await playersPage(ctx, resolved, query, page - 1)
			if (res.code !== 'ok') return res
			// a player row is from every server the player played on, so only a query of one server names one
			const timeZone = resultZone(query, render, () => [HQ.soleServerId(query)])
			const body = withResultsAmbient(render, timeZone, () =>
				format(ResultTable.playersTable(res.rows, { ...tableOpts(timeZone), grouped: query.grouping !== undefined })),
			)
			return { code: 'ok' as const, body, next: nextPage(res.total, HQ.PAGE_SIZES.players) }
		}
		case 'matches': {
			const res = await matchesPage(ctx, resolved, query, page - 1)
			if (res.code !== 'ok') return res
			const rows = matchRows(res)
			const timeZone = resultZone(query, render, () => res.matches.map((details) => details.serverId))
			const body = withResultsAmbient(render, timeZone, () => format(ResultTable.matchesTable(rows, tableOpts(timeZone))))
			return { code: 'ok' as const, body, next: nextPage(res.total, HQ.PAGE_SIZES.matches) }
		}
		default:
			assertNever(query.type)
	}
}
