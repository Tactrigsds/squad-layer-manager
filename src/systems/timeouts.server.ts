import * as E from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'

import * as Schema from '$root/drizzle/schema'
import type * as SchemaModels from '$root/drizzle/schema.models.ts'
import { createId } from '@/lib/id'
import { IsolatedSubject } from '@/lib/isolated-subject'
import * as Rx from '@/lib/rxjs'
import { z } from '@/lib/zod'
import * as ZodUtils from '@/lib/zod-utils'
import * as SM_Msgs from '@/messages/squad.messages'
import * as AMS from '@/models/admin-message-shorthands.models'
import * as AppEvents from '@/models/app-events.models'
import * as CHAT from '@/models/chat.models'
import type * as CS from '@/models/context-shared.models'
import type * as MH from '@/models/match-history.models'
import type * as SQS from '@/models/squad-server.models'
import * as SM from '@/models/squad.models'
import type * as USR from '@/models/users.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context.ts'
import * as DB from '@/server/db'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Sql from '@/server/sql'
import * as AppEventsSys from '@/systems/app-events.server'
import * as MatchHistory from '@/systems/match-history.server'
import * as Rbac from '@/systems/rbac.server'
import * as SquadServerActions from '@/systems/squad-server-actions.server'
import * as SquadServer from '@/systems/squad-server.server'

// Kick timeouts: a row is active while cancelled=false and expiresAt > now, and is enforced globally --
// players with an active timeout are re-kicked on PLAYER_CONNECTED and on every NEW_GAME's roster on every SLM server
// (see the enforcement subscription in squad-server-lifecycle.server.ts).

const module = initModule('timeouts')
const orpcBase = getOrpcBase(module)
const SQL = Sql.forModule(module)

export const update$ = new IsolatedSubject<void>()

function isActive(now: Sql.Parameter<Date>) {
	return E.and(E.eq(Schema.timeouts.cancelled, SQL.lit(false)), E.gt(Schema.timeouts.expiresAt, now))
}

// the players table is joined twice: once for the player under timeout, once for the admin who issued it
const actorPlayer = alias(Schema.players, 'actorPlayer')

namespace Q {
	const activeForPlayersP = SQL.params({ now: Schema.timeouts.expiresAt, ids: SQL.list(Schema.timeouts.playerId) })
	export const activeForPlayers = SQL.def(
		'activeForPlayers',
		activeForPlayersP,
		SQL.select()
			.from(Schema.timeouts)
			.where(E.and(isActive(activeForPlayersP.now), SQL.inJson(Schema.timeouts.playerId, activeForPlayersP.ids))),
	)
	const activeByIdP = SQL.params({ id: Schema.timeouts.id, now: Schema.timeouts.expiresAt })
	export const activeById = SQL.def(
		'activeById',
		activeByIdP,
		SQL.select()
			.from(Schema.timeouts)
			.where(E.and(E.eq(Schema.timeouts.id, activeByIdP.id), isActive(activeByIdP.now))),
	)
	const listActiveP = SQL.params({ now: Schema.timeouts.expiresAt })
	export const listActive = SQL.def(
		'listActive',
		listActiveP,
		SQL.select({
			timeout: Schema.timeouts,
			username: Schema.players.username,
			steamId: Schema.players.steamId,
			actorType: Schema.appEvents.actorType,
			actorUserId: Schema.appEvents.actorUserId,
			actorPlayerId: Schema.appEvents.actorPlayerId,
			actorUsername: actorPlayer.username,
		})
			.from(Schema.timeouts)
			.leftJoin(Schema.players, E.eq(Schema.timeouts.playerId, Schema.players.eosId))
			.leftJoin(Schema.appEvents, E.eq(Schema.timeouts.appEventId, Schema.appEvents.id))
			.leftJoin(actorPlayer, E.eq(Schema.appEvents.actorPlayerId, actorPlayer.eosId))
			.where(isActive(listActiveP.now))
			.orderBy(E.asc(Schema.timeouts.expiresAt)),
	)
	const ensurePlayerP = SQL.params({
		eosId: Schema.players.eosId,
		steamId: Schema.players.steamId,
		// the whole in-game name: the tag stays unknown until the player is seen on a server
		name: Schema.players.name,
		now: Schema.players.createdAt,
	})
	export const ensurePlayer = SQL.def(
		'ensurePlayer',
		ensurePlayerP,
		SQL.insert(Schema.players)
			.values({
				eosId: ensurePlayerP.eosId,
				steamId: ensurePlayerP.steamId,
				name: ensurePlayerP.name,
				createdAt: ensurePlayerP.now,
				modifiedAt: ensurePlayerP.now,
			})
			.onConflictDoNothing({ target: Schema.players.eosId }),
	)
	const insertTimeoutP = SQL.params({
		id: Schema.timeouts.id,
		playerId: Schema.timeouts.playerId,
		expiresAt: Schema.timeouts.expiresAt,
		createdAt: Schema.timeouts.createdAt,
		appEventId: Schema.timeouts.appEventId,
		issuedServerId: Schema.timeouts.issuedServerId,
		reasonLabel: Schema.timeouts.reasonLabel,
		reasonTemplate: Schema.timeouts.reasonTemplate,
		reasonVars: Schema.timeouts.reasonVars,
	})
	export const insertTimeout = SQL.def(
		'insertTimeout',
		insertTimeoutP,
		SQL.insert(Schema.timeouts).values({
			id: insertTimeoutP.id,
			playerId: insertTimeoutP.playerId,
			expiresAt: insertTimeoutP.expiresAt,
			cancelled: SQL.lit(false),
			createdAt: insertTimeoutP.createdAt,
			appEventId: insertTimeoutP.appEventId,
			issuedServerId: insertTimeoutP.issuedServerId,
			reasonLabel: insertTimeoutP.reasonLabel,
			reasonTemplate: insertTimeoutP.reasonTemplate,
			reasonVars: insertTimeoutP.reasonVars,
		}),
	)
	const cancelP = SQL.params({ id: Schema.timeouts.id })
	export const cancel = SQL.def(
		'cancel',
		cancelP,
		SQL.update(Schema.timeouts)
			.set({ cancelled: SQL.lit(true) })
			.where(E.eq(Schema.timeouts.id, cancelP.id)),
	)
}

export function getActiveTimeouts(ctx: C.Db, playerIds: SM.PlayerId[]): SchemaModels.Timeout[] {
	if (playerIds.length === 0) return []
	return DB.all(ctx, Q.activeForPlayers({ now: new Date(), ids: playerIds }))
}

export type ActiveTimeoutRow = SchemaModels.Timeout & {
	username: string | null
	steamId: bigint | null
	actor: AppEvents.Actor | null
	// the in-game admin who issued it, for an 'ingame-user' actor: this window has no roster to resolve one against
	actorUsername: string | null
	// the reason as originally delivered (rendered from the stored template + vars); null when kicked without one
	reasonMessage: string | null
}

// reconstructs the AppliedReason snapshot from a timeout row (see the reasonTemplate/reasonVars columns)
function appliedReasonFromRow(t: SchemaModels.Timeout): AMS.AppliedReason | null {
	if (t.reasonTemplate === null) return null
	return {
		label: t.reasonLabel ?? undefined,
		template: t.reasonTemplate,
		vars: (t.reasonVars as Record<string, string> | null) ?? {},
	}
}

export function listActiveTimeouts(ctx: C.Db): ActiveTimeoutRow[] {
	const rows = DB.all(ctx, Q.listActive({ now: new Date() }))
	return rows.map((row): ActiveTimeoutRow => {
		let actor: AppEvents.Actor | null = null
		if (row.actorType === 'slm-user' && row.actorUserId !== null) actor = { type: 'slm-user', userId: row.actorUserId }
		else if (row.actorType === 'ingame-user' && row.actorPlayerId !== null) actor = { type: 'ingame-user', playerId: row.actorPlayerId }
		else if (row.actorType === 'system') actor = { type: 'system' }
		const applied = appliedReasonFromRow(row.timeout)
		return {
			...row.timeout,
			username: row.username,
			steamId: row.steamId,
			actor,
			actorUsername: row.actorUsername,
			reasonMessage: applied && AMS.renderAppliedReason(applied),
		}
	})
}

// creates the timeout (app event + row) and kicks the player from the issuing server. `reason` carries the
// unrendered template + vars (with the ORIGINAL duration); enforcement re-renders with the remaining one.
export async function kickWithTimeout(
	ctx: C.Db & C.ManagedServer & CS.AbortSignal,
	// counted: whether the timeout counts against the player (see admin-incidents.models.ts)
	opts: { target: SM.RecentPlayer; durationMs: number; actor: AppEvents.Actor; counted: boolean; reason?: AMS.AppliedReason },
): Promise<{ code: 'ok'; timeoutId: string } | { code: 'err:already-timed-out'; msg: string }> {
	const targetId = SM.PlayerIds.getPlayerId(opts.target.ids)
	// stacking timeouts on one player is almost always a mistake (two admins reacting to the same incident);
	// the existing one must be cancelled before a new one can be issued. checked before the app event is
	// emitted so a rejected kick leaves no audit record.
	const [existing] = getActiveTimeouts(ctx, [targetId])
	if (existing) {
		const remaining = ZodUtils.formatDurationApprox(existing.expiresAt.getTime() - Date.now())
		return {
			code: 'err:already-timed-out',
			msg: `${
				opts.target.ids.username ?? targetId
			} already has an active timeout (expires in ${remaining}). Cancel it first to issue a new one.`,
		}
	}
	const currentMatch = await MatchHistory.getCurrentMatch(ctx)
	const timeoutId = createId(16)
	const expiresAt = new Date(Date.now() + opts.durationMs)
	const appEvent = AppEvents.create<AppEvents.PlayerKicked>({
		type: 'SLM_PLAYER_KICKED',
		actor: opts.actor,
		serverId: ctx.serverId,
		matchId: currentMatch?.historyEntryId ?? null,
		causeId: null,
		targets: [targetId],
		timeout: { timeoutId, durationMs: opts.durationMs, expiresAt: expiresAt.getTime() },
		reason: opts.reason,
		counted: opts.counted,
	})
	await SquadServerActions.emitAppEvent(ctx, appEvent)
	// player rows are normally upserted lazily by event persistence, which may not have run yet for a
	// fresh connect; ensure the FK target exists
	const now = new Date()
	DB.transaction(ctx, {}, (ctx) => {
		DB.run(
			ctx,
			Q.ensurePlayer({
				eosId: targetId,
				steamId: opts.target.ids.steam ? BigInt(opts.target.ids.steam) : null,
				name: opts.target.ids.username ?? targetId,
				now,
			}),
		)
		DB.run(
			ctx,
			Q.insertTimeout({
				id: timeoutId,
				playerId: targetId,
				expiresAt,
				createdAt: now,
				appEventId: appEvent.id,
				issuedServerId: ctx.serverId,
				reasonLabel: opts.reason?.label ?? null,
				reasonTemplate: opts.reason?.template ?? null,
				reasonVars: opts.reason?.vars ?? null,
			}),
		)
		// ahead of the kick and the admin notice, so watchers list the timeout without waiting on rcon
		DB.afterCommit(ctx, () => update$.next())
	})
	const message = ctx.tr.text(SM_Msgs.notifyKicked(opts.reason && AMS.renderAppliedReason(opts.reason)))
	await SquadServerActions.kickPlayerAction(ctx, targetId, { type: 'event', id: appEvent.id }, message)
	await SquadServerActions.notifyAdminsOfWebAction(ctx, appEvent)
	return { code: 'ok', timeoutId }
}

// sets the cancelled flag and records the cancellation. serverCtx (when the cancellation originates in-game)
// routes the app event into that server's activity feed; otherwise it is audit-only.
export async function cancelTimeout(
	ctx: C.Db,
	opts: { timeoutId: string; actor: AppEvents.Actor; serverCtx?: C.Db & SQS.Ctx & MH.Ctx & CS.AbortSignal },
): Promise<{ code: 'ok' } | { code: 'err:not-found'; msg: string }> {
	const timeout = DB.get(ctx, Q.activeById({ id: opts.timeoutId, now: new Date() }))
	if (!timeout) return { code: 'err:not-found', msg: 'No active timeout found' }
	DB.run(ctx, Q.cancel({ id: opts.timeoutId }))
	update$.next()
	const appEvent = AppEvents.create<AppEvents.TimeoutCancelled>({
		type: 'SLM_TIMEOUT_CANCELLED',
		actor: opts.actor,
		serverId: opts.serverCtx?.serverId ?? null,
		matchId: opts.serverCtx ? ((await MatchHistory.getCurrentMatch(opts.serverCtx))?.historyEntryId ?? null) : null,
		causeId: null,
		target: timeout.playerId,
		timeoutId: timeout.id,
	})
	if (opts.serverCtx) await SquadServerActions.emitAppEvent(opts.serverCtx, appEvent)
	else AppEventsSys.persistAppEvent(ctx, appEvent)
	return { code: 'ok' }
}

// kicks any of the given (just-connected or roster-swept) players that hold an active timeout,
// attributing the PLAYER_KICKED server event to the timeout's original app event. the kick text is
// re-rendered from the stored template + vars with the REMAINING time substituted for {{duration}}
// (empty when none, so {{#duration}} sections drop out) so the player sees how much longer they're timed out.
export async function enforceTimeouts(ctx: C.Db & C.ManagedServer & CS.AbortSignal, playerIds: SM.PlayerId[]) {
	const active = getActiveTimeouts(ctx, playerIds)
	for (const timeout of active) {
		const applied = appliedReasonFromRow(timeout)
		const remainingMs = timeout.expiresAt.getTime() - Date.now()
		const rendered =
			applied &&
			AMS.renderAppliedReason(applied, { extraVars: { duration: remainingMs > 0 ? ZodUtils.formatDurationApprox(remainingMs) : '' } })
		const message = ctx.tr.text(SM_Msgs.notifyKicked(rendered ?? undefined))
		await SquadServerActions.kickPlayerAction(
			ctx,
			timeout.playerId,
			timeout.appEventId ? { type: 'event', id: timeout.appEventId } : { type: 'system' },
			message,
		)
	}
}

// The join is the same for every watcher, and a permission change re-runs every affected watcher at once, so it is read
// once per change to the timeouts and filtered per caller. Subscribed at module load, ahead of any watcher, so the
// cache is dropped before a watcher reacts to the same change.
let activeTimeouts: ActiveTimeoutRow[] | null = null
update$.subscribe(() => (activeTimeouts = null))
function cachedActiveTimeouts(ctx: C.Db): ActiveTimeoutRow[] {
	activeTimeouts ??= listActiveTimeouts(ctx)
	return activeTimeouts
}

// A timeout names the player, the admin who issued it and why, so it is shown only to those who can see the server that
// issued it. One whose server is gone is shown to anyone who can see any server.
async function listVisibleActiveTimeouts(ctx: C.Db & USR.Ctx.Id & CS.AbortSignal): Promise<ActiveTimeoutRow[]> {
	const canAccess = await Rbac.getUserAccessCheck(ctx)
	const rows = cachedActiveTimeouts(ctx)
	const now = Date.now()
	return rows.filter(
		(row) =>
			row.expiresAt.getTime() > now &&
			canAccess(row.issuedServerId === null ? RBAC.Req.viewAnyServer() : RBAC.Req.viewServer(row.issuedServerId)),
	)
}

export const router = {
	listActiveTimeouts: orpcBase.handler(async ({ context: ctx }) => {
		return await listVisibleActiveTimeouts(ctx)
	}),

	watchActiveTimeouts: orpcBase.meta({ logLevel: 'trace' }).handler(async function* ({ signal, context: ctx }) {
		yield await listVisibleActiveTimeouts(ctx)
		const changed$ = Rx.merge(update$, Rbac.userInvalidation$(ctx.user.discordId))
		for await (const _ of Rx.Ext.toAsyncGenerator(changed$.pipe(Rx.Ext.withAbortSignal(signal!)))) {
			yield await listVisibleActiveTimeouts(ctx)
		}
	}),

	cancelTimeout: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ timeoutId: z.string() }))
		.handler(async ({ context: ctx, input }) => {
			// which server's grant applies is a property of the timeout, so the row is read before the check rather
			// than taken from the request
			const timeout = DB.get(ctx, Q.activeById({ id: input.timeoutId, now: new Date() }))
			if (!timeout) return { code: 'err:not-found' as const, msg: 'No active timeout found' }
			const denyRes = await Rbac.tryDenyPermissionsForUser(ctx, SM.Grants.anyTimeout(timeout.issuedServerId))
			if (denyRes) return denyRes
			return await cancelTimeout(ctx, { timeoutId: input.timeoutId, actor: { type: 'slm-user', userId: ctx.user.discordId } })
		}),

	timeoutPlayer: orpcBase
		.meta({ type: 'mutation' })
		.input(
			z
				.object({
					serverId: z.string(),
					playerId: SM.PlayerIdSchema,
					durationMs: z.number().int().positive(),
					reason: z.string().trim().min(1).optional(),
					presetReasonLabel: z.string().min(1).optional(),
					// set when the target is being timed out as part of a whole squad; exposed to reason templates as {{squadName}}
					squadName: z.string().min(1).optional(),
					// false leaves the timeout out of the player's admin incidents
					counted: z.boolean(),
				})
				.refine((i) => !(i.reason && i.presetReasonLabel), { error: 'At most one of reason or presetReasonLabel may be provided' }),
		)
		.handler(async ({ context: _ctx, input }) => {
			const ctxRes = await SquadServer.tryCtx(_ctx, input.serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			const ctx = ctxRes.ctx
			const reasonRes = SquadServerActions.resolveReasonInput('timeout', input, {
				duration: ZodUtils.formatHumanTime(input.durationMs),
				...(input.squadName ? { squadName: input.squadName } : {}),
			})
			if (reasonRes.code !== 'ok') return reasonRes
			const teamsRes = await ctx.squadRcon.teams.get(ctx)
			if (teamsRes.code !== 'ok') return teamsRes
			const target =
				SM.PlayerIds.find(teamsRes.players, (p) => p.ids, input.playerId) ??
				CHAT.InterpolableState.findRecentPlayer(ctx.server.chatInterpolatedState, { eos: input.playerId })
			if (!target) return { code: 'err:player-not-found' as const, msg: 'Player has not been on the server this match' }
			return await kickWithTimeout(ctx, {
				target,
				durationMs: input.durationMs,
				actor: { type: 'slm-user', userId: ctx.user.discordId },
				counted: input.counted,
				reason: reasonRes.applied,
			})
		}),
}
