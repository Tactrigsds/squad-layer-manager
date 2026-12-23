import { AsyncResource, type AsyncResourceInvocation } from '@/lib/async-resource'
import type * as Cleanup from '@/lib/cleanup'
import { matchLog } from '@/lib/log-parsing'
import * as Prom from '@/lib/promise-utils'
import * as Rx from '@/lib/rxjs'
import * as SM_Msgs from '@/messages/squad.messages'
import * as CS from '@/models/context-shared.models'
import * as L from '@/models/layer.models'
import * as Msgs from '@/models/messages.models'
import type * as SETTINGS from '@/models/settings.models'
import * as SR from '@/models/squad-rcon.models'
import * as SM from '@/models/squad.models'
import * as Env from '@/server/env'
import * as Instr from '@/server/instrumentation'
import { initModule } from '@/server/logger'
import * as AdminList from '@/systems/adminlist.server'
import type { DecodedPacket } from '@/systems/core-rcon.server'
import * as PlayerDiscordRoles from '@/systems/player-discord-roles.server'

const module = initModule('squad-rcon')
let log!: CS.Logger
let reportedUnmatchedListPlayers = false
let reportedListPlayersWithoutIds = false

const envBuilder = Env.getEnvBuilder({ ...Env.groups.general })

// each is both how often the resource is polled and how stale a read of it may be before it refetches
const LAYERS_STATUS_TTL_MS = 5_000
const SERVER_INFO_TTL_MS = 10_000
const TEAMS_TTL_MS = 5_000
let pollIntervalScale = 1

export function setup() {
	log = module.getLogger()
	pollIntervalScale = envBuilder().RCON_POLL_INTERVAL_SCALE
}

export function initSquadRcon(
	ctx: SR.Ctx.Rcon & CS.ServerId & CS.AbortSignal,
	cleanup: Cleanup.Tasks,
	opts: { onFatalError?: (err: unknown) => void },
): SR.Ctx.Payload {
	const rcon = ctx.rcon
	const layersStatus: SR.Ctx.Payload['layersStatus'] = new AsyncResource<SM.LayerStatusRes, SR.Ctx.Rcon & CS.AbortSignal>(
		`serverStatus`,
		(ctx) => fetchLayerStatus(ctx),
		module,
		{
			defaultTTL: LAYERS_STATUS_TTL_MS * pollIntervalScale,
			retries: 4,
			retryDelay: 1000,
			// a reconnect invalidates the resource, which refetches it
			canRetryResponse: () => rcon.connected,
			isErrorResponse: (res: SM.LayerStatusRes) => res.code !== 'ok',
			onFatalError: opts.onFatalError,
		},
	)
	cleanup.push(() => layersStatus.dispose())

	const serverInfo: SR.Ctx.Payload['serverInfo'] = new AsyncResource<SM.ServerInfoRes, SR.Ctx.Rcon & CS.AbortSignal>(
		`serverInfo`,
		(ctx) => fetchServerInfo(ctx),
		module,
		{
			defaultTTL: SERVER_INFO_TTL_MS * pollIntervalScale,
			retries: 4,
			retryDelay: 1000,
			// a reconnect invalidates the resource, which refetches it
			canRetryResponse: () => rcon.connected,
			isErrorResponse: (res: SM.ServerInfoRes) => res.code !== 'ok',
			onFatalError: opts.onFatalError,
		},
	)
	cleanup.push(() => serverInfo.dispose())

	const knownRosterAnomalies = new Set<string>()
	const teams: SR.Ctx.Payload['teams'] = new AsyncResource<SM.TeamsRes, SR.Ctx.Rcon & CS.ServerId & CS.AbortSignal>(
		'teams',
		(ctx) => fetchTeams(ctx, knownRosterAnomalies),
		module,
		{
			defaultTTL: TEAMS_TTL_MS * pollIntervalScale,
			retries: 4,
			retryDelay: 1000,
			// a reconnect invalidates the resource, which refetches it
			canRetryResponse: () => rcon.connected,
			isErrorResponse: (res: SM.TeamsRes) => res.code !== 'ok',
			onFatalError: opts.onFatalError,
		},
	)
	cleanup.push(() => teams.dispose())

	const rconEventBase$ = Rx.fromEvent(rcon, 'server', (...args) => args) as unknown as Rx.Observable<[CS.Log & CS.Otel, DecodedPacket]>
	const rconEvent$: Rx.Observable<[CS.Otel, SM.RconEvents.Event]> = rconEventBase$.pipe(
		Rx.concatMap(([ctx, pkt]): Rx.Observable<[CS.Otel, SM.RconEvents.Event]> => {
			log.debug('RCON PACKET: %s', pkt.body)
			const [event, err] = matchLog(pkt.body, SM.RCON_EVENT_MATCHERS)
			if (err) {
				log.error((err as any)?.stack ?? err, `Error matching event. packet: %s`, pkt.body)
				return Rx.EMPTY
			}
			if (!event) return Rx.EMPTY
			return Rx.of([ctx, event])
		}),
		Rx.share(),
	)

	cleanup.push(
		rcon.connected$.subscribe(() => {
			const rconCtx = { ...ctx, rcon }
			layersStatus.invalidate(rconCtx)
			teams.invalidate(rconCtx)
			serverInfo.invalidate(rconCtx)
		}),
	)

	return {
		layersStatus,
		serverInfo,
		teams,
		rconEvent$,
	}
}

export async function getCurrentLayer(ctx: SR.Ctx.Rcon & CS.AbortSignal) {
	const response = await ctx.rcon.execute('ShowCurrentMap', { signal: ctx.signal })
	if (response.code !== 'ok') return response
	const match = response.data.match(/^Current level is (.*), layer is (.*), factions (.*)/)
	if (!match) return unreadableResponse('ShowCurrentMap', response.data)
	const layer = match[2]
	const factions = match[3]
	const parsedLayer = L.parseRawLayerText(`${layer} ${factions}`)
	if (!parsedLayer) return unreadableResponse('ShowCurrentMap', response.data)
	return { code: 'ok' as const, layer: parsedLayer }
}

export async function getNextLayer(ctx: SR.Ctx.Rcon & CS.AbortSignal) {
	const response = await ctx.rcon.execute('ShowNextMap', { signal: ctx.signal })
	if (response.code !== 'ok') return response
	if (!response.data) return { code: 'ok' as const, layer: null }
	const match = response.data.match(/^Next level is (.*), layer is (.*), factions (.*)/)
	if (!match) return { code: 'ok' as const, layer: null }
	const layer = match[2]
	const factions = match[3]
	if (!layer || !factions) return { code: 'ok' as const, layer: null }
	return { code: 'ok' as const, layer: L.parseRawLayerText(`${layer} ${factions}`) }
}

// Returned as an rcon error rather than thrown: a thrown error on a polled resource's last retry tears the managed server down.
function unreadableResponse(command: string, body: string) {
	log.warn('Unreadable response to %s: %s', command, body.slice(0, 200))
	return { code: 'err:rcon' as const, msg: `Unreadable response to ${command}` }
}

async function fetchPlayers(ctx: SR.Ctx.Rcon & CS.ServerId & CS.AbortSignal) {
	const res = await ctx.rcon.execute('ListPlayers', { signal: ctx.signal })
	if (res.code !== 'ok') return res

	const players: SM.Player[] = []

	if (!res || res.data.length < 1) return { code: 'ok' as const, players: [] }

	// ttl Infinity: take whatever is cached and never block on a refetch. This runs inside the teams poll, which
	// event correlation waits on, so a slow admin-list fetch here stalls match ingestion. Resolved once for the whole
	// roster rather than per player.
	const adminLists = await AdminList.getListsForServerId(ctx, ctx.serverId, { ttl: Infinity })

	const parsed = SR.parseListPlayers(res.data)
	if (parsed.unmatched.length > 0) {
		// polled every few seconds, so a format change is reported loudly once and quietly after that
		const level = reportedUnmatchedListPlayers ? 'debug' : 'warn'
		reportedUnmatchedListPlayers = true
		log[level]('ListPlayers rows not understood, these players are left out of the roster:\n%s', parsed.unmatched.join('\n'))
	}

	for (const row of parsed.rows) {
		const data: any = { ...row }
		const idsInput = { username: row.name, idsStr: row.idsStr }
		let ids: SM.PlayerIds.Type
		try {
			ids = SM.PlayerIds.parse(idsInput)
		} catch (e) {
			log.error(e, 'Failed to parse player ids. row: %o, input: %o', row, idsInput)
			continue
		}
		// a 10.7 server lists a nameless, teamless ID 0 with `INVALID ID` on every poll
		if (!ids.eos) {
			const level = reportedListPlayersWithoutIds ? 'debug' : 'warn'
			reportedListPlayersWithoutIds = true
			log[level]('ListPlayers row with no online ids, left out of the roster: %o', row)
			continue
		}
		data.ids = ids

		data.isAdmin = false
		data.adminGroups = []
		data.discordRoles = []
		if (data.ids.steam) {
			data.isAdmin = SM.AdminList.isAdminInAny(adminLists, data.ids)
			data.adminGroups = SM.AdminList.collectPlayerGroups(adminLists, data.ids)
			data.discordRoles = PlayerDiscordRoles.rolesForSteamId(BigInt(data.ids.steam))
		} else {
			log.info('parsed player info data without steam id: %o', data)
		}

		const playerResult = SM.PlayerSchema.safeParse(data)
		if (!playerResult.success) {
			log.error(playerResult.error, 'Failed to parse player. row: %o, input: %o', row, data)
			continue
		}
		players.push(playerResult.data)
	}
	return { code: 'ok' as const, players }
}

async function fetchSquads(ctx: SR.Ctx.Rcon & CS.AbortSignal) {
	const resSquad = await ctx.rcon.execute('ListSquads', { signal: ctx.signal })
	if (resSquad.code !== 'ok') return resSquad

	const squads: SM.Squad[] = []
	const tickets: (number | null)[] = [null, null]
	let teamName: string | undefined
	let teamId: number | undefined

	if (!resSquad.data || resSquad.data.length === 0) return { code: 'ok' as const, squads, tickets: null }

	for (const line of resSquad.data.split('\n')) {
		const match = line.match(
			/ID: (?<squadId>\d+) \| Name: (?<squadName>.+) \| Size: (?<size>\d+) \| Locked: (?<locked>True|False) \| Creator Name: (?<creatorName>.+) \| Creator Online IDs:([^|]+)/,
		)
		const matchSide = line.match(/Team ID: (\d) \((.+)\)(?: - Tickets: (-?\d+))?\s*$/)
		if (matchSide) {
			teamId = +matchSide[1]
			teamName = matchSide[2]
			if (matchSide[3] !== undefined && +matchSide[3] !== SM.LOADING_TICKETS && (teamId === 1 || teamId === 2)) {
				tickets[teamId - 1] = +matchSide[3]
			}
		}
		if (!match) continue
		const ids = match.groups as any
		ids.squadId = +match.groups!.squadId
		const creatorIdsInput = { username: match.groups!.creatorName, idsStr: match[6] }
		let creatorIds: SM.PlayerIds.Type
		try {
			creatorIds = SM.PlayerIds.parse(creatorIdsInput)
		} catch (e) {
			log.error(e, 'Failed to parse squad creator ids. line: %s, input: %o', line, creatorIdsInput)
			continue
		}
		const squad: any = {
			squadId: +match.groups!.squadId,
			teamId: teamId ?? null,
			teamName: teamName,
			squadName: match.groups!.squadName,
			locked: match.groups?.locked === 'True',
			creator: SM.PlayerIds.getPlayerId(creatorIds),
		}
		const squadResult = SM.SquadSchema.safeParse(squad)
		if (!squadResult.success) {
			log.error(squadResult.error, 'Failed to parse squad. line: %s, input: %o', line, squad)
			continue
		}
		squads.push(squadResult.data)
	}
	return {
		code: 'ok' as const,
		squads,
		tickets: tickets[0] !== null && tickets[1] !== null ? ([tickets[0], tickets[1]] satisfies SM.Tickets) : null,
	}
}

// A roster mismatch between ListPlayers and ListSquads, which are separate snapshots.
type RosterAnomaly = { key: string; message: string; repair: () => void }

// Mismatches are refetched first, since most are a player moving between the two snapshots. One that survives every
// retry is a Squad bug: it is repaired and logged, so a bad roster from the game cannot stop the managed server.
// knownAnomalies holds the keys repaired by the last fetch, so a persisting anomaly is repaired at once without
// refetching or logging again on every poll.
async function fetchTeams(
	ctx: SR.Ctx.Rcon & CS.ServerId & AsyncResourceInvocation & CS.AbortSignal,
	knownAnomalies: Set<string>,
): Promise<SM.TeamsRes> {
	// stamped before the requests go out so it's a lower bound on the snapshot's validity; see TeamsRes.polledAt
	const polledAt = Date.now()
	const [playersRes, squadsRes] = await Promise.all([fetchPlayers(ctx), fetchSquads(ctx)])

	if (playersRes.code === 'err:rcon') return playersRes
	if (squadsRes.code === 'err:rcon') return squadsRes
	const players = playersRes.players
	let squads = squadsRes.squads

	for (const player of players) {
		if (player.isLeader && player.squadId === null) {
			log.error(`player ${SM.PlayerIds.prettyPrint(player.ids)} is a leader without a squad, setting isLeader to false`)
			player.isLeader = false
		}
	}

	const anomalies = findRosterAnomalies(players, squads, (dropped) => {
		squads = squads.filter((squad) => squad !== dropped)
	})

	if (anomalies.length === 0) {
		knownAnomalies.clear()
	} else {
		const unknown = anomalies.filter((anomaly) => !knownAnomalies.has(anomaly.key))
		if (unknown.length > 0) {
			if (!ctx.finalAttempt) {
				log.warn('Received error while validating players and squads: %s', unknown[0].message)
				throw ctx.refetch(unknown[0].message)
			}
			// kept in the message rather than as attributes: as an object these two exploded into one key per
			// player and per squad. As a body it stays a single (large, but rare) line.
			log.error(
				'Squad bug: the roster stayed inconsistent across every refetch, repairing it: %s. Parsed responses: players=%o squads=%o',
				unknown.map((anomaly) => anomaly.message).join('; '),
				playersRes,
				squadsRes,
			)
		}
		knownAnomalies.clear()
		for (const anomaly of anomalies) {
			anomaly.repair()
			knownAnomalies.add(anomaly.key)
		}
	}

	return {
		code: 'ok',
		polledAt,
		players,
		squads,
		tickets: squadsRes.tickets,
	}
}

function findRosterAnomalies(players: SM.Player[], squads: SM.Squad[], dropSquad: (squad: SM.Squad) => void): RosterAnomaly[] {
	const anomalies: RosterAnomaly[] = []
	const grouped = SM.Players.groupIntoSquads(players)

	for (const player of players) {
		if (player.squadId === null || player.teamId !== null) continue
		const playerId = SM.PlayerIds.getPlayerId(player.ids)
		anomalies.push({
			key: `squad-without-team:${playerId}`,
			message: `player ${SM.PlayerIds.prettyPrint(player.ids)} is in a squad without a team, removing them from the squad`,
			repair: () => {
				player.squadId = null
				player.isLeader = false
			},
		})
	}

	for (const squad of squads) {
		const key = SM.Squads.printKey(squad)
		const group = grouped.find((group) => SM.Squads.idsEqual(squad, group))
		if (!group) {
			anomalies.push({ key: `empty:${key}`, message: `squad ${key} is empty, dropping it`, repair: () => dropSquad(squad) })
			continue
		}
		const leaders = group.players.filter((player) => player.isLeader)
		if (leaders.length === 0) {
			anomalies.push({ key: `leaderless:${key}`, message: `squad ${key} has no leaders, keeping it without one`, repair: () => {} })
		} else if (leaders.length > 1) {
			anomalies.push({
				key: `multiple-leaders:${key}`,
				message: `squad ${key} has multiple leaders: ${leaders.map((p) => SM.PlayerIds.prettyPrint(p.ids)).join(', ')}, keeping the first`,
				repair: () => {
					for (const extra of leaders.slice(1)) extra.isLeader = false
				},
			})
		}
	}

	for (const group of grouped) {
		if (squads.some((squad) => SM.Squads.idsEqual(squad, group))) continue
		const key = SM.Squads.printKey(group)
		anomalies.push({
			key: `nonexistent:${key}`,
			message: `players ${group.players.map((p) => SM.PlayerIds.prettyPrint(p.ids)).join(', ')} are in a nonexistent squad ${key}, removing them from it`,
			repair: () => {
				for (const player of group.players) {
					player.squadId = null
					player.isLeader = false
				}
			},
		})
	}

	return anomalies
}

const BROADCAST_PREFIX = 'AdminBroadcast '
const BROADCAST_MAX_BYTES = SM.RCON_MAX_BUF_LEN - Buffer.byteLength(BROADCAST_PREFIX, 'utf8')
const truncateBuf = new Uint8Array(SM.RCON_MAX_BUF_LEN)
const utf8Encoder = new TextEncoder()

// the rcon calls a broadcast takes: one per message, each of which the game logs separately. Exposed so a caller
// attributing the broadcast can arm an expectation per line (see broadcastAction).
/**
 * Splits a message into chunks rcon will accept, breaking at blank lines first, then packing lines into as few
 * chunks as fit. A single line over the limit is truncated.
 */
export function splitBroadcast(message: string): string[] {
	if (Buffer.byteLength(message, 'utf8') <= BROADCAST_MAX_BYTES) return [message]
	const chunks: string[] = []
	for (const paragraph of message.split('\n\n')) {
		if (paragraph.trim() === '') continue
		if (Buffer.byteLength(paragraph, 'utf8') <= BROADCAST_MAX_BYTES) {
			chunks.push(paragraph)
			continue
		}
		let chunk = ''
		let chunkBytes = 0
		for (let line of paragraph.split('\n')) {
			let lineBytes = Buffer.byteLength(line, 'utf8')
			if (lineBytes > BROADCAST_MAX_BYTES) {
				line = truncateUtf8(line, BROADCAST_MAX_BYTES)
				lineBytes = Buffer.byteLength(line, 'utf8')
			}
			if (chunk !== '' && chunkBytes + 1 + lineBytes <= BROADCAST_MAX_BYTES) {
				chunk += '\n' + line
				chunkBytes += 1 + lineBytes
				continue
			}
			if (chunk.trim() !== '') chunks.push(chunk)
			chunk = line
			chunkBytes = lineBytes
		}
		if (chunk.trim() !== '') chunks.push(chunk)
	}
	return chunks
}

// encodeInto stops before a character that would not fit, so the cut never splits a code point
function truncateUtf8(str: string, maxBytes: number) {
	const { read } = utf8Encoder.encodeInto(str, truncateBuf.subarray(0, maxBytes))
	return str.slice(0, read)
}

export async function broadcast(ctx: SR.Ctx.Rcon & CS.AbortSignal, message: string) {
	for (const chunk of splitBroadcast(message)) {
		await ctx.rcon.execute(BROADCAST_PREFIX + chunk, { level: 'debug', signal: ctx.signal })
	}
}

export async function getPlayer(ctx: SR.Ctx & CS.AbortSignal, query: SM.PlayerIds.Ref, opts?: { ttl?: number }) {
	const playersRes = await getTeams(ctx, opts)
	if (playersRes.code !== 'ok') return playersRes
	const players = playersRes.players
	const player = SM.PlayerIds.find(players, (p) => p.ids, query)
	if (!player) return { code: 'err:player-not-found' as const }
	return { code: 'ok' as const, player }
}

// Takes the message itself, and resolves it here: RCON renders plain strings, and this is the point where the
// reader is known, so a per-recipient message gets the player it is being written to.
/** Warns one player. See warnAll for a list of them, warnAllAdmins for everyone holding admin. */
export async function warn(ctx: SR.Ctx & CS.AbortSignal & Msgs.Ctx, ids: SM.PlayerIds.EosIdQueryOrPlayerId, input: SR.WarnInput) {
	const _opts = Msgs.isMsg(input) ? ctx.tr.warn(input) : input
	let opts: SR.WarnOptionsBase<string>
	if (typeof _opts === 'function') {
		const playerRes = await getPlayer(ctx, ids)
		if (playerRes.code !== 'ok') return playerRes
		const optsRes = _opts({ ...CS.init(), player: playerRes.player, locale: ctx.tr.locale })
		if (!optsRes) return
		opts = optsRes
	} else {
		opts = _opts
	}

	let msgArr: string[]
	if (typeof opts === 'string') {
		msgArr = [opts]
	} else if (Array.isArray(opts)) {
		msgArr = opts
	} else {
		msgArr = Array.isArray(opts.msg) ? opts.msg : [opts.msg]
	}

	log.info(`Warning player: %s: %s`, SM.PlayerIds.prettyPrint(ids), msgArr)
	for (const msg of msgArr) {
		await ctx.rcon.execute(`AdminWarn "${SM.PlayerIds.normalizeToPlayerId(ids)}" ${msg}`, { level: 'debug', signal: ctx.signal })
	}
}

/** Warns each of the given players. For everyone holding admin instead, see warnAllAdmins. */
export const warnAll = Instr.spanOp(
	'warnAll',
	{ module, levels: { event: 'info' } },
	async (ctx: SR.Ctx & CS.AbortSignal & Msgs.Ctx, players: SM.PlayerIds.EosIdQueryOrPlayerId[], options: SR.WarnInput) => {
		const ops: Promise<unknown>[] = []
		for (const player of players) {
			ops.push(warn(ctx, player, options))
		}

		await Promise.all(ops)
	},
)

/** Warns every admin currently in game, resolved from the server's admin lists. Silent if rcon is down. */
export const warnAllAdmins = Instr.spanOp(
	'warnAllAdmins',
	{ module, levels: { event: 'info' } },
	async (ctx: SR.Ctx & CS.AbortSignal & Msgs.Ctx, options: SR.WarnInput, excludeSteamIds?: Set<string>) => {
		const [adminLists, teamsRes] = await Promise.all([AdminList.getListsForServerId(ctx, ctx.serverId), ctx.squadRcon.teams.get(ctx)])
		if (teamsRes.code === 'err:rcon') return
		const admins: SM.PlayerIds.Schema[] = []
		for (const player of teamsRes.players) {
			if (
				player.ids.steam &&
				SM.AdminList.isAdminInAny(adminLists, player.ids as SM.PlayerIds.IdQuery<'steam' | 'eos'>) &&
				!excludeSteamIds?.has(player.ids.steam)
			) {
				admins.push(player.ids)
			}
		}
		await warnAll(ctx, admins, options)
	},
)

async function fetchServerInfo(ctx: SR.Ctx.Rcon & CS.AbortSignal): Promise<SM.ServerInfoRes> {
	const rawDataRes = await ctx.rcon.execute(`ShowServerInfo`, { signal: ctx.signal })
	if (rawDataRes.code !== 'ok') return rawDataRes
	let data: unknown
	try {
		data = JSON.parse(rawDataRes.data)
	} catch {
		return unreadableResponse('ShowServerInfo', rawDataRes.data)
	}
	const res = SM.ServerRawInfoSchema.safeParse(data)
	if (!res.success) {
		log.error(res.error, `Failed to parse server info: %s`, rawDataRes.data)
		return { code: 'err:rcon' as const, msg: 'Failed to parse server info' }
	}

	const rawInfo = res.data
	const serverStatus: SM.ServerInfo = {
		name: rawInfo.ServerName_s,
		maxPlayerCount: rawInfo.MaxPlayers,
		playerCount: rawInfo.PlayerCount_I,
		queueLength: rawInfo.PublicQueue_I,
		maxQueueLength: rawInfo.PublicQueueLimit_I,
		reserveSlots: rawInfo.PlayerReserveCount_I,
		reserveQueueLength: rawInfo.ReservedQueue_I,
	}

	return {
		code: 'ok' as const,
		data: serverStatus,
	}
}

// -------- the polled state: the roster, server info and layer status --------
//
// Each is a cached resource that SLM polls while anything observes it. A read is answered from the cache unless the
// cached answer is older than its `ttl`, and an observer is pushed every new answer. `ttl` is in ms and defaults to the
// resource's poll interval. It cannot go below MIN_TTL_MS: an observer's ttl becomes the poll interval for everyone,
// and a read with a tiny ttl is an rcon round trip per call.

export const MIN_TTL_MS = 1_000

function ttlAtLeastMin(opts?: { ttl?: number }) {
	return opts?.ttl === undefined ? undefined : { ttl: Math.max(opts.ttl, MIN_TTL_MS) }
}

/** The current roster, both teams and their squads. `polledAt` says how old the answer is. */
export async function getTeams(ctx: SR.Ctx & CS.AbortSignal, opts?: { ttl?: number }): Promise<SM.TeamsRes> {
	return await ctx.squadRcon.teams.get(ctx, ttlAtLeastMin(opts))
}

/** Every new roster, starting with the current one. */
export function teams$(ctx: SR.Ctx & CS.AbortSignal, opts?: { ttl?: number }): Rx.Observable<SM.TeamsRes> {
	return ctx.squadRcon.teams.observe(ctx, ttlAtLeastMin(opts))
}

/** Player and queue counts. */
export async function getServerInfo(ctx: SR.Ctx & CS.AbortSignal, opts?: { ttl?: number }): Promise<SM.ServerInfoRes> {
	return await ctx.squadRcon.serverInfo.get(ctx, ttlAtLeastMin(opts))
}

/** Every new answer of getServerInfo, starting with the current one. */
export function serverInfo$(ctx: SR.Ctx & CS.AbortSignal, opts?: { ttl?: number }): Rx.Observable<SM.ServerInfoRes> {
	return ctx.squadRcon.serverInfo.observe(ctx, ttlAtLeastMin(opts))
}

/** Current and next layer. Prefer it over getCurrentLayer + getNextLayer, which cost two rcon round trips per call. */
export async function getLayerStatus(ctx: SR.Ctx & CS.AbortSignal, opts?: { ttl?: number }): Promise<SM.LayerStatusRes> {
	return await ctx.squadRcon.layersStatus.get(ctx, ttlAtLeastMin(opts))
}

/** Every new answer of getLayerStatus, starting with the current one. */
export function layerStatus$(ctx: SR.Ctx & CS.AbortSignal, opts?: { ttl?: number }): Rx.Observable<SM.LayerStatusRes> {
	return ctx.squadRcon.layersStatus.observe(ctx, ttlAtLeastMin(opts))
}

const fetchLayerStatus = Instr.spanOp(
	'getLayerStatus',
	{ module },
	async (ctx: SR.Ctx.Rcon & CS.AbortSignal): Promise<SM.LayerStatusRes> => {
		const currentLayerTask = getCurrentLayer(ctx)
		const nextLayerTask = getNextLayer(ctx)
		const currentLayerRes = await currentLayerTask
		const nextLayerRes = await nextLayerTask
		if (currentLayerRes.code !== 'ok') return currentLayerRes
		if (nextLayerRes.code !== 'ok') return nextLayerRes

		const serverStatus: SM.LayersStatus = {
			currentLayer: currentLayerRes.layer,
			nextLayer: nextLayerRes.layer,
		}

		return {
			code: 'ok' as const,
			data: serverStatus,
		}
	},
)

/** Sets the next layer on the game server directly. Bypasses the queue: LayerQueue.dispatchOp is the path that keeps SLM's state in step. */
export const setNextLayer = Instr.spanOp(
	'setNextLayer',
	{ module },
	async (ctx: SR.Ctx & CS.AbortSignal, layer: L.LayerId | L.UnvalidatedLayer) => {
		const cmd = L.getLayerCommand(layer, 'set-next')
		log.info(`Setting next layer: %s, `, cmd)
		const execRes = await ctx.rcon.execute(cmd, { level: 'info', signal: ctx.signal })
		// the read-back would wait out the reconnect while the caller holds updateLayerMtx. A command that landed before
		// the drop is read back by the resync that follows the reconnect.
		if (execRes.code !== 'ok' && !ctx.rcon.connected) return execRes
		ctx.squadRcon.layersStatus.invalidate(ctx)
		const newStatus = await ctx.squadRcon.layersStatus.get(ctx)
		if (newStatus.code !== 'ok') return newStatus

		// a dropped connection can lose the command, which leaves the server on whatever it had before. That is not a
		// refusal, and when a roll has just cleared the next layer there is nothing to read back at all.
		const landed = !!newStatus.data.nextLayer && L.areLayersCompatible(layer, newStatus.data.nextLayer)
		if (!landed && execRes.code !== 'ok') return execRes

		// the server accepted the command and reports no next layer, so the read-back confirms nothing
		if (!newStatus.data.nextLayer) {
			return { code: 'err:rcon' as const, msg: `Set ${L.getLayerCommand(layer, 'none')} as next, but the server reports no next layer` }
		}

		if (!landed) {
			return {
				code: 'err:unable-to-set-next-layer' as const,
				unexpectedLayerId: newStatus.data.nextLayer.id,
				msg: `Failed to set next layer. Expected ${L.toLayer(layer).id}, received ${newStatus.data.nextLayer.id}`,
			}
		}
		return { code: 'ok' as const }
	},
)

// AdminEnableVoting is what turns Squad's own end-of-match vote on and off. Turning it off is the only way to stop
// the vote deciding the next layer, so re-enabling SLM's updates without it would just leave the two fighting.
export function setIngameVotingEnabled(ctx: SR.Ctx.Rcon & CS.AbortSignal, enabled: boolean) {
	return ctx.rcon.execute(`AdminEnableVoting ${enabled ? 1 : 0}`, { level: 'info', signal: ctx.signal })
}

export function setFogOfWar(ctx: SR.Ctx.Rcon & CS.AbortSignal, mode: 'on' | 'off') {
	log.info(`Setting fog of war to %s`, mode)
	return ctx.rcon.execute(`AdminSetFogOfWar ${mode}`, { level: 'info', signal: ctx.signal })
}

/** Ends the match in progress immediately. The server rolls to whatever the next layer is set to. */
export async function endMatch(ctx: SR.Ctx.Rcon) {
	log.info(`Ending match`)
	await ctx.rcon.execute('AdminEndMatch', { level: 'info' })
}

export async function switchPlayers(ctx: SR.Ctx.Rcon & SR.Ctx & CS.AbortSignal, players: SM.PlayerIds.EosIdQueryOrPlayerId[]) {
	const ops: Promise<unknown>[] = []
	for (const ids of players) {
		const id = SM.PlayerIds.normalizeToPlayerId(ids)
		ops.push(ctx.rcon.execute(`AdminForceTeamChange ${id}`, { level: 'info', signal: ctx.signal }))
	}
	await Promise.all(ops)
	ctx.squadRcon.teams.invalidate(ctx)
}

// "Kill" trick: AdminForceTeamChange toggles a player's team and forces a respawn (death), so issuing it
// twice ~1s apart kills the player while returning them to their original team. Unlike the teamswap flow
// this doesn't broadcast switch notifications to admins, only warns the killed player, and invalidates
// teams once after both switches complete so the intermediate (swapped) team state is never surfaced.
export async function killPlayers(
	ctx: SR.Ctx.Rcon & SR.Ctx & SETTINGS.Ctx & CS.AbortSignal & Msgs.Ctx,
	players: SM.PlayerIds.EosIdQueryOrPlayerId[],
	reason?: string,
) {
	const ids = players.map((p) => SM.PlayerIds.normalizeToPlayerId(p))
	if (ids.length === 0) return
	log.info(`Killing players via double team switch: %o`, ids)
	// The two force-switches (and the wait between them) are atomic and deliberately ignore ctx.signal:
	// once the first switch fires, aborting must not skip the second, or the player is left stranded on the
	// opposite team instead of dead on their own.
	const forceSwitch = () => Promise.all(ids.map((id) => ctx.rcon.execute(`AdminForceTeamChange ${id}`, { level: 'info' })))
	// hold the teams fetch mutex across the double switch so no poll/refetch observes the player mid-swap
	// (on the opposite team). We invalidate only after releasing, triggering one fresh fetch of the settled
	// (back-to-original) state.
	await ctx.squadRcon.teams.fetchMtx.runExclusive(async () => {
		await forceSwitch()
		await Prom.sleep(1000)
		await forceSwitch()
	})
	ctx.squadRcon.teams.invalidate(ctx)
	await warnAll(ctx, ids, ctx.tr.warn(SM_Msgs.notifyKilled(reason)))
}

export async function demoteCommander(ctx: SR.Ctx.Rcon & SR.Ctx & CS.AbortSignal, ids: SM.PlayerIds.EosIdQueryOrPlayerId) {
	const id = SM.PlayerIds.normalizeToPlayerId(ids)
	log.info(`Demoting commander %s`, id)
	await ctx.rcon.execute(`AdminDemoteCommander ${id}`, { level: 'info', signal: ctx.signal })
	ctx.squadRcon.teams.invalidate(ctx)
}

export async function disbandSquad(ctx: SR.Ctx.Rcon & SR.Ctx & CS.AbortSignal, teamId: SM.TeamId, squadId: SM.SquadId) {
	log.info(`Disbanding squad %d on team %d`, squadId, teamId)
	await ctx.rcon.execute(`AdminDisbandSquad ${teamId} ${squadId}`, { level: 'info', signal: ctx.signal })
	ctx.squadRcon.teams.invalidate(ctx)
}

export async function kickPlayer(ctx: SR.Ctx.Rcon & SR.Ctx & CS.AbortSignal, ids: SM.PlayerIds.EosIdQueryOrPlayerId, reason?: string) {
	const id = SM.PlayerIds.normalizeToPlayerId(ids)
	log.info(`Kicking player %s`, id)
	await ctx.rcon.execute(`AdminKick "${id}" ${reason ?? ''}`.trim(), { level: 'info', signal: ctx.signal })
	ctx.squadRcon.teams.invalidate(ctx)
}

// A kicked player stays in ListPlayers until the server finishes closing their connection. Across 124 kicks in
// production logs that took a median of 114ms after the kick and at most 2s.
const KICK_CONFIRM_TIMEOUT_MS = 3_000
const KICK_CONFIRM_POLL_MS = 500

/**
 * Kicks players and returns the ones the roster stops listing within KICK_CONFIRM_TIMEOUT_MS. The server refuses to
 * kick some players, such as Squad's developers, and the reply to a refused kick has not been captured, so the roster
 * is the evidence.
 */
export async function kickPlayersConfirmed(ctx: SR.Ctx.Rcon & SR.Ctx & CS.AbortSignal, targets: SM.PlayerId[], reason?: string) {
	log.info(`Kicking players %o`, targets)
	await Promise.all(
		targets.map((id) => ctx.rcon.execute(`AdminKick "${id}" ${reason ?? ''}`.trim(), { level: 'info', signal: ctx.signal })),
	)
	const deadline = Date.now() + KICK_CONFIRM_TIMEOUT_MS
	let remaining = new Set(targets)
	for (;;) {
		ctx.squadRcon.teams.invalidate(ctx)
		const teams = await ctx.squadRcon.teams.get(ctx)
		if (teams.code !== 'ok') {
			log.warn('Could not read the roster after kicking %o, so these kicks are unconfirmed: %s', [...remaining], teams.msg)
			break
		}
		const listed = new Set(teams.players.map((p) => SM.PlayerIds.getPlayerId(p.ids)))
		remaining = new Set([...remaining].filter((id) => listed.has(id)))
		if (remaining.size === 0) break
		if (Date.now() >= deadline) {
			log.warn('Players still on the server %dms after a kick: %o', KICK_CONFIRM_TIMEOUT_MS, [...remaining])
			break
		}
		await Prom.sleep(KICK_CONFIRM_POLL_MS, ctx.signal)
	}
	return targets.filter((id) => !remaining.has(id))
}

export async function removeFromSquad(ctx: SR.Ctx.Rcon & SR.Ctx & CS.AbortSignal, ids: SM.PlayerIds.EosIdQueryOrPlayerId) {
	const id = SM.PlayerIds.normalizeToPlayerId(ids)
	log.info(`Removing player %s from squad`, id)
	await ctx.rcon.execute(`AdminRemovePlayerFromSquad ${id}`, { level: 'info', signal: ctx.signal })
	ctx.squadRcon.teams.invalidate(ctx)
}

export async function adminRenameSquad(ctx: SR.Ctx.Rcon & SR.Ctx & CS.AbortSignal, teamId: SM.TeamId, squadId: SM.SquadId) {
	await ctx.rcon.execute(`AdminRenameSquad ${teamId} ${squadId}`, { level: 'info', signal: ctx.signal })
	ctx.squadRcon.teams.invalidate(ctx)
}
