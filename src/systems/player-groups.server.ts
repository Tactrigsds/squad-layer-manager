import * as E from 'drizzle-orm'
import * as Crypto from 'node:crypto'

import * as Schema from '$root/drizzle/schema'
import * as Rx from '@/lib/rxjs'
import * as CS from '@/models/context-shared.models'
import * as PG from '@/models/player-groupings.models'
import * as SM from '@/models/squad.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Instr from '@/server/instrumentation'
import { initModule } from '@/server/logger'
import * as Sql from '@/server/sql'
import * as AdminList from '@/systems/adminlist.server'
import * as Battlemetrics from '@/systems/battlemetrics.server'
import * as CleanupSys from '@/systems/cleanup.server'
import * as PlayerDiscordRoles from '@/systems/player-discord-roles.server'
import * as Settings from '@/systems/settings.server'

// The group index: playerGroups holds the group every known player resolves to under each configured grouping, so
// history can filter players by group. Groups are resolved with PG.resolveGroup, the function the roster uses, over
// facts as they stand now: current flags, admin lists, discord roles and name. The party grouping is not indexed,
// since a party only exists for the match being played.
//
// A player is recomputed once they are in playerGroupsStale. Triggers put them there when a fact held in the database
// changes (migration 0148), and this module puts them there when a discord role changes. A change to the groupings
// or the admin lists recomputes every player. Those two are hashed into playerGroupsInputs, so a change made while
// the app was down is caught at the next drain.

const module = initModule('player-groups')
const SQL = Sql.forModule(module)
let log!: CS.Logger

const DRAIN_BATCH = 1_000
// how often the stale table is checked for players the triggers marked
const DRAIN_INTERVAL_MS = 5_000
// steam ids per mark, to keep each json list small
const MARK_CHUNK = 500

const Groups = Schema.playerGroups
const Stale = Schema.playerGroupsStale
const Inputs = Schema.playerGroupsInputs

namespace Q {
	const batchP = SQL.params({ limit: SQL.count() })
	export const staleBatch = SQL.def('staleBatch', batchP, SQL.select({ playerId: Stale.playerId }).from(Stale).limit(batchP.limit), {
		scans: ['playerGroupsStale'],
	})
	const idsP = SQL.params({ ids: SQL.list(Schema.players.eosId) })
	export const playersByIds = SQL.def(
		'playersByIds',
		idsP,
		SQL.select({
			eosId: Schema.players.eosId,
			steamId: Schema.players.steamId,
			username: Schema.players.username,
			usernameNoTag: Schema.players.usernameNoTag,
		})
			.from(Schema.players)
			.where(SQL.inJson(Schema.players.eosId, idsP.ids)),
	)
	const flagIdsP = SQL.params({ ids: SQL.list(Schema.bmPlayerFlags.playerId) })
	export const flagsOfPlayers = SQL.def(
		'flagsOfPlayers',
		flagIdsP,
		SQL.select({ playerId: Schema.bmPlayerFlags.playerId, flagId: Schema.bmPlayerFlags.flagId })
			.from(Schema.bmPlayerFlags)
			.where(SQL.inJson(Schema.bmPlayerFlags.playerId, flagIdsP.ids)),
	)
	const groupIdsP = SQL.params({ ids: SQL.list(Groups.playerId) })
	export const deleteGroupsOf = SQL.def('deleteGroupsOf', groupIdsP, SQL.delete(Groups).where(SQL.inJson(Groups.playerId, groupIdsP.ids)))
	const groupP = SQL.params({ groupingId: Groups.groupingId, groupName: Groups.groupName, playerId: Groups.playerId })
	export const insertGroup = SQL.def(
		'insertGroup',
		groupP,
		SQL.insert(Groups)
			.values({ groupingId: groupP.groupingId, groupName: groupP.groupName, playerId: groupP.playerId })
			.onConflictDoNothing(),
	)
	const staleIdsP = SQL.params({ ids: SQL.list(Stale.playerId) })
	export const clearStale = SQL.def('clearStale', staleIdsP, SQL.delete(Stale).where(SQL.inJson(Stale.playerId, staleIdsP.ids)))
	const afterP = SQL.params({ after: Schema.players.eosId, limit: SQL.count() })
	export const playerIdsAfter = SQL.def(
		'playerIdsAfter',
		afterP,
		SQL.select({ eosId: Schema.players.eosId })
			.from(Schema.players)
			.where(E.gt(Schema.players.eosId, afterP.after))
			.orderBy(E.asc(Schema.players.eosId))
			.limit(afterP.limit),
	)
	const steamIdsP = SQL.params({ ids: SQL.list(Schema.players.steamId) })
	export const playersBySteamIds = SQL.def(
		'playersBySteamIds',
		steamIdsP,
		SQL.select({ eosId: Schema.players.eosId }).from(Schema.players).where(SQL.inJson(Schema.players.steamId, steamIdsP.ids)),
	)
	const markP = SQL.params({ playerId: Stale.playerId })
	export const markStale = SQL.def('markStale', markP, SQL.insert(Stale).values({ playerId: markP.playerId }).onConflictDoNothing())
	export const inputsKey = SQL.def('inputsKey', SQL.params({}), SQL.select({ inputsKey: Inputs.inputsKey }).from(Inputs), {
		scans: ['playerGroupsInputs'],
	})
	export const clearInputsKey = SQL.def('clearInputsKey', SQL.params({}), SQL.delete(Inputs), { scans: ['playerGroupsInputs'] })
	const inputsKeyP = SQL.params({ inputsKey: Inputs.inputsKey })
	export const writeInputsKey = SQL.def('writeInputsKey', inputsKeyP, SQL.insert(Inputs).values({ inputsKey: inputsKeyP.inputsKey }))
}

/** The groupings the index holds: every configured one, without the party grouping. */
export function indexedGroupings(): [string, PG.Grouping][] {
	const groupings = Settings.GLOBAL_SETTINGS?.playerGroupings ?? PG.EMPTY_PLAYER_GROUPINGS
	return Object.entries(groupings).filter(([id]) => id !== PG.PARTY_GROUPING_ID)
}

function readsRule(groupings: [string, PG.Grouping][], types: PG.GroupRuleSource[]): boolean {
	return groupings.some(([, grouping]) => grouping.rules.some((rule) => types.includes(rule.type)))
}

// Everything held outside the database that a full recompute depends on. The admin lists count only when a rule
// reads them, so a list refresh does not recompute every player for a grouping that ignores it.
function inputsKeyOf(groupings: [string, PG.Grouping][], lists: SM.AdminLists): string {
	const hash = Crypto.createHash('sha256')
	// only the rules decide membership: a group's color is read when a row is drawn
	hash.update(JSON.stringify(groupings.map(([id, grouping]) => [id, grouping.rules])))
	hash.update(Battlemetrics.isEnabled() ? 'bm' : 'no-bm')
	if (readsRule(groupings, ['admin-list', 'server-admin'])) {
		for (const [listId, list] of [...lists].sort(([a], [b]) => a.localeCompare(b))) {
			hash.update(`${listId}:${AdminList.fingerprint(list)}`)
		}
	}
	return hash.digest('hex')
}

const kick$ = new Rx.Subject<void>()
// resolved by the next drain to find no stale player
let settledWaiters: (() => void)[] = []

/** Resolves once every player marked stale so far has been recomputed. */
export function settled(): Promise<void> {
	return new Promise((resolve) => {
		settledWaiters.push(resolve)
		kick$.next()
		// a drain that has just finished drops the kick above until it has unwound, so kick again once it has
		setImmediate(() => kick$.next())
	})
}

function recompute(ctx: C.Db, playerIds: string[], groupings: [string, PG.Grouping][], lists: SM.AdminLists) {
	const bmEnabled = Battlemetrics.isEnabled()
	DB.transaction(ctx, {}, (ctx) => {
		const players = DB.all(ctx, Q.playersByIds({ ids: playerIds }))
		const flags = new Map<string, { id: string }[]>()
		if (bmEnabled) {
			for (const row of DB.all(ctx, Q.flagsOfPlayers({ ids: playerIds }))) {
				let held = flags.get(row.playerId)
				if (!held) flags.set(row.playerId, (held = []))
				held.push({ id: row.flagId })
			}
		}
		DB.run(ctx, Q.deleteGroupsOf({ ids: playerIds }))
		for (const player of players) {
			// a player SLM has only seen by eos id is looked up by that alone, as playerStanding does
			const ids = { eos: player.eosId, steam: player.steamId?.toString() } as SM.PlayerIds.IdQuery<'steam'>
			const facts: PG.PlayerFacts = {
				flags: flags.get(player.eosId) ?? [],
				adminGroups: SM.AdminList.collectPlayerGroups(lists, ids),
				isAdmin: SM.AdminList.isAdminInAny(lists, ids),
				username: player.username,
				tag: SM.PlayerIds.getTag({ username: player.username, usernameNoTag: player.usernameNoTag ?? undefined }),
				discordRoles: PlayerDiscordRoles.rolesForSteamId(player.steamId),
				partyId: null,
			}
			for (const [groupingId, grouping] of groupings) {
				const group = PG.resolveGroup(grouping, facts)
				if (group !== undefined) DB.run(ctx, Q.insertGroup({ groupingId, groupName: group, playerId: player.eosId }))
			}
		}
		DB.run(ctx, Q.clearStale({ ids: playerIds }))
	})
}

// the batches are synchronous, so a drain yields between them to keep the event loop serving requests
async function yieldBetweenBatches(ctx: CS.AbortSignal) {
	await new Promise((resolve) => setImmediate(resolve))
	ctx.signal.throwIfAborted()
}

const drain = Instr.spanOp('drainStalePlayerGroups', { module }, async (ctx: C.Db & CS.AbortSignal) => {
	const lists = await AdminList.getAllLists(ctx)
	const groupings = indexedGroupings()
	const key = inputsKeyOf(groupings, lists)
	let recomputed = 0
	if (DB.get(ctx, Q.inputsKey({}))?.inputsKey !== key) {
		log.info('player groupings or admin lists changed: recomputing every player group')
		// the key is written once the walk is through, so a walk the app stopped in the middle of starts over
		let after = ''
		for (;;) {
			const batch = DB.all(ctx, Q.playerIdsAfter({ after, limit: DRAIN_BATCH })).map((r) => r.eosId)
			if (batch.length === 0) break
			recompute(ctx, batch, groupings, lists)
			recomputed += batch.length
			after = batch[batch.length - 1]
			await yieldBetweenBatches(ctx)
		}
		DB.transaction(ctx, {}, (ctx) => {
			DB.run(ctx, Q.clearInputsKey({}))
			DB.run(ctx, Q.writeInputsKey({ inputsKey: key }))
		})
	}
	for (;;) {
		const batch = DB.all(ctx, Q.staleBatch({ limit: DRAIN_BATCH })).map((r) => r.playerId)
		if (batch.length === 0) break
		recompute(ctx, batch, groupings, lists)
		recomputed += batch.length
		await yieldBetweenBatches(ctx)
	}
	if (recomputed > 0) log.debug('recomputed the groups of %d players', recomputed)
	const waiters = settledWaiters
	settledWaiters = []
	for (const resolve of waiters) resolve()
})

function markSteamIdsStale(ctx: C.Db, steamIds: bigint[]) {
	DB.transaction(ctx, {}, (ctx) => {
		for (let i = 0; i < steamIds.length; i += MARK_CHUNK) {
			for (const { eosId } of DB.all(ctx, Q.playersBySteamIds({ ids: steamIds.slice(i, i + MARK_CHUNK) }))) {
				DB.run(ctx, Q.markStale({ playerId: eosId }))
			}
		}
	})
}

// after Settings, AdminList and PlayerDiscordRoles are set up
export function setup() {
	log = module.getLogger()
	const ctx = () => DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal })

	const rolesSub = PlayerDiscordRoles.rolesChanged$.subscribe((steamIds) => {
		if (!readsRule(indexedGroupings(), ['discord-role'])) return
		markSteamIdsStale(ctx(), steamIds)
		kick$.next()
	})

	const drainSub = Rx.merge(
		Rx.timer(0, DRAIN_INTERVAL_MS),
		kick$,
		Settings.settings$.pipe(Rx.filter((event) => event.scope === 'global')),
		AdminList.changed$,
	)
		.pipe(
			Instr.durableSub('player-groups-drain', { module, root: true, taskScheduling: 'exhaust' }, async (_, signal) => {
				await drain(DB.withDb({ ...CS.init(), signal })).catch((err) => {
					log.warn({ err }, 'failed to recompute player groups')
				})
			}),
		)
		.subscribe()

	CleanupSys.register(() => {
		rolesSub.unsubscribe()
		drainSub.unsubscribe()
		for (const resolve of settledWaiters) resolve()
		settledWaiters = []
	})
}
