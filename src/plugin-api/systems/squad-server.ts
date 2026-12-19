/**
 * The managed server itself: its live event stream, its current roster and match, ending a match and
 * kicking players.
 *
 * `endMatch` and `kickPlayers` are here rather than on slm/systems/squad-rcon because a bare rcon end or
 * kick is unattributed. The host emits the SLM_MATCH_ENDED or SLM_PLAYER_KICKED app event and arms the expectation
 * for the server event it produces, which is also why a plugin cannot assemble this itself:
 * slm/systems/app-events only writes SLM_PLUGIN_EVENT.
 */
import * as Rx from '@/lib/rxjs'
import * as AMS from '@/models/admin-message-shorthands.models'
import type * as CS from '@/models/context-shared.models'
import type * as SE from '@/models/server-events.models'
import type * as SQS from '@/models/squad-server.models'
import type * as SM from '@/models/squad.models'
import type * as PluginsSys from '@/systems/plugins.server'
import * as SquadServerActions from '@/systems/squad-server-actions.server'

/** Ends the current match, attributed to the calling plugin, and waits for the round end it produces. */
export async function endMatch(ctx: PluginsSys.ServerCtx<any>) {
	return await SquadServerActions.endMatchAction(ctx, { type: 'plugin', pluginId: ctx.plugin.id })
}

/** How a plugin kicks players. */
export type KickOptions = {
	/**
	 * Whether the kick counts against the players in their admin action totals, as a kick by an admin does. Pass false
	 * for routine kicks, such as kicking AFK players to make room.
	 */
	counted: boolean
	/** Shown to the kicked players. */
	reason?: string
}

/** Kicks players, attributed to the calling plugin, under one SLM_PLAYER_KICKED app event. */
export async function kickPlayers(ctx: PluginsSys.ServerCtx<any>, targets: SM.PlayerId[], opts: KickOptions) {
	await tryKickPlayers(ctx, targets, opts)
}

/**
 * `kickPlayers`, returning the players that are gone from the server afterwards. The server refuses to kick some
 * players, such as Squad's developers, and the SLM_PLAYER_KICKED app event lists only the players it kicked.
 */
export async function tryKickPlayers(ctx: PluginsSys.ServerCtx<any>, targets: SM.PlayerId[], opts: KickOptions) {
	const applied = opts.reason === undefined ? undefined : AMS.applyCustomReason(opts.reason, {})
	return await SquadServerActions.kickPlayersAction(ctx, targets, { type: 'plugin', pluginId: ctx.plugin.id }, opts.counted, applied)
}

/**
 * Every server event as it lands: connects, chat, squad changes, kills, round ends. Hot and unbuffered,
 * so a subscriber sees only what happens after it subscribes. Wrap it in `durableSub`.
 *
 * Every change to the roster arrives as its own event. A NEW_GAME carries the roster the match starts with: after a
 * roll, the players who stayed connected, with no team or squad. Changes SLM did not see happen, because the server
 * was rolling or RCON was down, arrive flagged `resync` when SLM next polls the roster, and a ROSTER_SYNCED follows
 * them.
 */
export function events$(ctx: SQS.Ctx & CS.ServerId): Rx.Observable<SE.Event> {
	return ctx.server.event$.pipe(Rx.map(([_otel, event]) => event))
}

export { getCurrTeams, peekCurrentMatch } from '@/systems/squad-server.server'
