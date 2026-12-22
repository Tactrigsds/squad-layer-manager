import * as E from 'drizzle-orm'

import * as Schema from '$root/drizzle/schema'
import * as PUN from '@/models/player-usernames.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import { initModule } from '@/server/logger'
import * as Sql from '@/server/sql'

const module = initModule('player-usernames')
const SQL = Sql.forModule(module)

namespace Q {
	const periodsP = SQL.params({ playerId: Schema.playerUsernames.playerId })
	export const usernamesOf = SQL.def(
		'usernamesOf',
		periodsP,
		SQL.select({ username: Schema.playerUsernames.username, time: Schema.playerUsernames.time })
			.from(Schema.playerUsernames)
			.where(E.eq(Schema.playerUsernames.playerId, periodsP.playerId))
			.orderBy(E.desc(Schema.playerUsernames.time))
			.limit(PUN.MAX_PERIODS),
	)
	const currentNamesP = SQL.params({ ids: SQL.list(Schema.players.eosId) })
	export const currentNames = SQL.def(
		'currentNames',
		currentNamesP,
		SQL.select({ eosId: Schema.players.eosId, username: Schema.players.username })
			.from(Schema.players)
			.where(SQL.inJson(Schema.players.eosId, currentNamesP.ids)),
	)
}

// the latest username of each player, by EOS id. A player SLM has no record of is left out.
export function currentNames(ctx: C.Db, playerIds: Iterable<string>): Record<string, string> {
	const ids = [...new Set(playerIds)]
	if (ids.length === 0) return {}
	return Object.fromEntries(DB.all(ctx, Q.currentNames({ ids })).map((p) => [p.eosId, p.username]))
}

export function getPeriods(ctx: C.Db, playerId: string): PUN.UsernamePeriod[] {
	return PUN.toPeriods(DB.all(ctx, Q.usernamesOf({ playerId })))
}
