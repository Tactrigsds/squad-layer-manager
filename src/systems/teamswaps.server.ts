import { Mutex } from 'async-mutex'

import * as Arr from '@/lib/array-utils'
import { withThrownAsync } from '@/lib/error'
import { IsolatedSubject } from '@/lib/isolated-subject'
import * as MapUtils from '@/lib/map-utils'
import * as ODSM from '@/lib/odsm'
import * as Prom from '@/lib/promise-utils'
import * as Rx from '@/lib/rxjs'
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import * as TSW_Msgs from '@/messages/teamswaps.messages'
import * as AppEvents from '@/models/app-events.models'
import * as CS from '@/models/context-shared.models'
import * as L from '@/models/layer.models'
import * as MH from '@/models/match-history.models'
import type { TString } from '@/models/messages.models'
import * as ATTRS from '@/models/otel-attrs.models'
import * as PendingEvents from '@/models/pending-events.models'
import * as PG from '@/models/player-groupings.models'
import * as SE from '@/models/server-events.models'
import type * as SETTINGS from '@/models/settings.models'
import type * as SR from '@/models/squad-rcon.models'
import type * as SQS from '@/models/squad-server.models'
import * as SM from '@/models/squad.models'
import * as TSWCB from '@/models/teamswap-counterbalance.models'
import * as TSW from '@/models/teamswaps.models'
import * as USR from '@/models/users.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Instr from '@/server/instrumentation'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Battlemetrics from '@/systems/battlemetrics.server'
import * as CleanupSys from '@/systems/cleanup.server'
import * as MatchHistory from '@/systems/match-history.server'
import * as Settings from '@/systems/settings.server'
import * as SquadRcon from '@/systems/squad-rcon.server'
import * as SquadServerActions from '@/systems/squad-server-actions.server'
import * as SquadServer from '@/systems/squad-server.server'
import * as UserPresence from '@/systems/user-presence.server'
import * as Users from '@/systems/users.server'

export const module = initModule('teamswaps')

let log!: CS.Logger

// Only the identifying, bounded fields of a side effect go on the record; the payload itself is already in op$.
// Logged as-is, a `save` would flatten its two full TeamswapCollections into a key per swap per collection.
function sideEffectAttrs(se: TSW.SideEffect): Record<string, unknown> {
	const attrs: Record<string, unknown> = { [ATTRS.Teamswap.SIDE_EFFECT]: se.code }
	switch (se.code) {
		case 'op-outcome':
			attrs[ATTRS.Teamswap.OP_CODE] = se.op.code
			attrs[ATTRS.Teamswap.OP_ID] = se.op.opId
			attrs[ATTRS.Teamswap.OP_SUCCESS] = se.success
			break
		case 'notify-upcoming-teamswaps':
		case 'notify-teamswaps-cancelled':
			attrs[ATTRS.Teamswap.PLAYER_COUNT] = se.players.length
			break
		case 'execute-teamswaps':
			attrs[ATTRS.Teamswap.OP_ID] = se.opId
			attrs[ATTRS.Teamswap.SWAP_COUNT] = se.swaps.size
			break
		case 'teamswaps-executed':
			attrs[ATTRS.Teamswap.SWAP_COUNT] = se.swapCount
			break
		case 'teamswap-execution-failed':
			attrs[ATTRS.Teamswap.FAILURE_REASON] = se.reason
			if (se.playerIds) attrs[ATTRS.Teamswap.PLAYER_COUNT] = se.playerIds.length
			break
		case 'save':
			attrs[ATTRS.Teamswap.SWAP_COUNT] = se.swaps.size
			break
		case 'end-all-teamswap-editing':
			break
		default:
			assertNever(se)
	}
	return attrs
}

async function resolveSourceName(ctx: C.Db, source: TSW.Teamswap['source'], players?: { ids: SM.PlayerIds.Schema }[]): Promise<string> {
	if (source.discordId) {
		return await Users.resolveDisplayName(ctx, source.discordId, 'Admin')
	}
	if (source.steamId && players) {
		const player = players.find((p) => p.ids.steam === source.steamId)
		return player?.ids.usernameNoTag ?? player?.ids.username ?? 'Admin'
	}
	return 'Admin'
}

// Whether a swap tells the whole admin team about itself. An in-game command never does: every admin has already
// read it in admin chat. A dashboard one does only where the server asks for it.
function notifiesAdmins(ctx: C.Db & SQS.Ctx & CS.AbortSignal, source: TSW.Teamswap['source']) {
	if (USR.isFromChat(source)) return false
	const serverState = SquadServer.getServerState(ctx)
	return serverState.settings.warnOnGuiTeamswaps
}

type Dispatched = ODSM.Server.Dispatched<TSW.Op, TSW.Rejection>

export function setup() {
	log = module.getLogger()
}

export function initContext(ctx: SQS.Ctx & C.Db & C.ManagedServerCleanup) {
	const context: TSW.Ctx.Payload = {
		session: ODSM.Server.initSession(TSW.initState()),
		op$: new IsolatedSubject<Dispatched>(),
		dispatchMtx: new Mutex(),
		teamswapExecutedAt: null,
		haveReadSavedSwapsFromDb: false,
		counterbalanceCheck$: new Rx.Subject<void>(),
		counterbalanceSettled: null,
	}
	ctx.cleanup.push(context.op$, context.dispatchMtx, context.counterbalanceCheck$)

	// sync with team updates
	ctx.cleanup.push(
		ctx.server.event$
			.pipe(
				Rx.filter(
					([ctx, e]) => Arr.includesEnum(PendingEvents.TeamModifyingEventTypes.options, e.type) || e.type === 'TEAMS_POLLED_UPDATE',
				),
				Instr.durableSub('onTeamsModified', { module }, async ([evtCtx, e], signal) => {
					const ctx = SquadServer.eventCtx(evtCtx, signal)
					const match = (await MatchHistory.getMatchById(ctx, e.matchId))!
					if (!Arr.includesEnum(PendingEvents.TeamModifyingEventTypes.options, e.type) && e.type !== 'TEAMS_POLLED_UPDATE') return
					// the fast path for completing an execution: the teams poll usually observes the swapped players before
					// watchExecution's first check. it only ever completes -- a player who hasn't swapped yet may still be
					// about to (or may be about to be re-fired at), so failing the execution is watchExecution's call alone.
					function tryEndSwapping() {
						const curr = SquadServer.getCurrTeams(ctx)
						const state = getState(ctx)
						const executedAt = ctx.teamswaps.teamswapExecutedAt
						// an unsettled roster can show a swapped player on no team, which reads as done
						if (!curr?.settled || !state.swapping || executedAt === null) return
						const players = curr.teams.players
						// buffer event time to deal with potential latency
						if (executedAt >= e.time) return

						for (const [playerId, { toTeam }] of state.pendingSwaps.entries()) {
							const player = players.get(playerId)
							if (!player || player.teamId === null) continue
							if (MH.getNormedTeamId(player.teamId, match.ordinal) !== toTeam) return
						}

						ctx.teamswaps.teamswapExecutedAt = null
						ops.push({
							opId: TSW.createOpId(),
							code: 'teamswap-execution-completed',
						})
					}
					const ops: TSW.Op[] = []
					// PLAYER_RECONCILED is a roster backfill but still means the player is present on a team, so it is
					// tracked as a join here just like PLAYER_CONNECTED.
					if (e.type === 'PLAYER_CONNECTED' || e.type === 'PLAYER_RECONCILED') {
						if (e.player.teamId === null) return
						const team = MH.getNormedTeamId(e.player.teamId, match.ordinal)
						ops.push({
							opId: TSW.createOpId(),
							code: 'player-joined',
							playerId: SM.PlayerIds.getPlayerId(e.player.ids),
							team,
						})
					} else if (e.type === 'NEW_GAME') {
						// a roll carries players over with no team, and the resync that follows places them
						const players = new Map<string, MH.NormedTeamId>()
						for (const p of SE.eventRoster(e)?.players ?? []) {
							if (p.teamId == null) continue
							players.set(SM.PlayerIds.getPlayerId(p.ids), MH.getNormedTeamId(p.teamId, match.ordinal))
						}
						ops.push({
							opId: TSW.createOpId(),
							code: 'reset-players',
							players,
						})
					} else if (e.type === 'ROSTER_SYNCED') {
						tryEndSwapping()
						restoreSavedBlock: if (!ctx.teamswaps.haveReadSavedSwapsFromDb) {
							ctx.teamswaps.haveReadSavedSwapsFromDb = true
							// after a restart, resync events name only the players who changed while SLM was down
							const players = new Map<string, MH.NormedTeamId>()
							for (const p of SquadServer.getCurrTeams(ctx)?.teams.players.values() ?? []) {
								if (p.teamId == null) continue
								players.set(SM.PlayerIds.getPlayerId(p.ids), MH.getNormedTeamId(p.teamId, match.ordinal))
							}
							ops.push({ opId: TSW.createOpId(), code: 'reset-players', players })
							const serverState = SquadServer.getServerState(ctx)
							if (!serverState.teamswaps) break restoreSavedBlock
							const { matchHistoryEntryId, swaps } = serverState.teamswaps
							if (matchHistoryEntryId === match.historyEntryId) {
								ops.push({
									opId: TSW.createOpId(),
									code: 'init-saved-teamswaps',
									swaps,
								})
							}
						}
					} else if (e.type === 'PLAYER_CHANGED_TEAM') {
						if (e.newTeamId == null) return
						const team = MH.getNormedTeamId(e.newTeamId, match.ordinal)

						ops.push({
							opId: TSW.createOpId(),
							code: 'player-changed-team',
							playerId: e.player,
							toTeam: team,
						})
					} else if (e.type === 'PLAYER_DISCONNECTED') {
						ops.push({
							opId: TSW.createOpId(),
							code: 'player-left',
							playerId: e.player,
						})
					} else if (e.type === 'TEAMS_POLLED_UPDATE') {
						tryEndSwapping()
					} else {
						assertNever(e.type)
					}

					if (ops.length > 0) {
						await dispatchOp(ctx, ops)
					}
				}),
			)
			.subscribe(),
	)

	// Schedule teamswaps on map roll. NEW_GAME is a roster-less boundary that precedes the roster, so this waits
	// for the new match's teams to land before executing (see waitForQueuedPlayers). taskScheduling 'switch' aborts
	// a pending wait if another match boundary arrives first.
	//
	// Only a NEW_GAME that is actually a roll may execute: a 'slm-started' one fires this on boot, which would
	// execute swaps saved moments later against the still-current match.
	ctx.cleanup.push(
		ctx.server.event$
			.pipe(
				Rx.filter(([, e]) => e.type === 'NEW_GAME' && SE.newGameIsRoll(e.source)),
				Instr.durableSub('performTeamswaps', { module, taskScheduling: 'switch' }, async ([evtCtx, e], signal) => {
					const ctx = SquadServer.eventCtx(evtCtx, signal)
					await waitForQueuedPlayers(ctx, e.matchId)
					await dispatchOp(ctx, [{ opId: TSW.createOpId(), code: 'execute-teamswaps' }])
				}),
			)
			.subscribe(),
	)

	return context
}

function getState(ctx: TSW.Ctx) {
	return ctx.teamswaps.session.state
}

type CounterbalanceTimerEvent = { kind: 'scheduled'; dueAt: number } | { kind: 'cleared' } | { kind: 'fired' }

// Re-picks the counterbalance swaps once roster changes have left the saved swaps uneven for `rosterChangeDelay`. The
// timer starts when that becomes true and is dropped as soon as it stops being true, and its deadline is published in
// the state so the dashboard can count it down. A re-pick that changes nothing, such as one with no eligible players
// left, is remembered, so the same roster does not restart the timer. Events are handled in order, so a deadline is
// never published after the clear that follows it.
export function setupInstance(ctx: C.ManagedServer & C.Db) {
	const serverId = ctx.serverId
	ctx.cleanup.push(
		Rx.merge(ctx.teamswaps.counterbalanceCheck$, ctx.serverSettings.update$)
			.pipe(
				Rx.map(() => counterbalanceDue(ctx)),
				Rx.distinctUntilChanged(),
				Rx.switchMap((due): Rx.Observable<CounterbalanceTimerEvent> => {
					if (!due) return Rx.of({ kind: 'cleared' })
					const delay = ctx.serverSettings.settings.teamswapCounterbalance.rosterChangeDelay
					return Rx.concat(
						Rx.of({ kind: 'scheduled' as const, dueAt: Date.now() + delay }),
						Rx.timer(delay).pipe(Rx.map(() => ({ kind: 'fired' as const }))),
					)
				}),
				Instr.durableSub('counterbalanceTimer', { module }, async (evt, signal) => {
					const ctx = SquadServer.resolveCtx(CS.addSignal(SquadServer.getBaseCtx(), signal), serverId)
					switch (evt.kind) {
						case 'scheduled':
							return await setCounterbalanceDueAt(ctx, evt.dueAt)
						case 'cleared':
							return await setCounterbalanceDueAt(ctx, null)
						case 'fired':
							return await counterbalanceSavedSwaps(ctx)
						default:
							assertNever(evt)
					}
				}),
			)
			.subscribe(),
	)
}

async function setCounterbalanceDueAt(ctx: TSW.Ctx & C.ManagedServer & C.Db, dueAt: number | null) {
	if (getState(ctx).counterbalanceDueAt === dueAt) return
	await dispatchOp(ctx, [{ opId: TSW.createOpId(), code: 'counterbalance-timer', dueAt }])
}

// drops the pending re-pick until the roster or the saved swaps change again
function skipCounterbalance(ctx: TSW.Ctx) {
	const state = getState(ctx)
	ctx.teamswaps.counterbalanceSettled = TSW.counterbalanceKey(state)
	ctx.teamswaps.counterbalanceCheck$.next()
}

function counterbalanceDue(ctx: TSW.Ctx & SETTINGS.Ctx): boolean {
	if (!ctx.serverSettings.settings.teamswapCounterbalance.enabled) return false
	const state = getState(ctx)
	if (state.swapping || state.editedSwaps !== state.savedSwaps) return false
	if (![...state.savedSwaps.values()].some((swap_) => !swap_.counterbalance)) return false
	const counts = TSW.teamCountsAfterSwaps(state.players, state.savedSwaps)
	if (Math.abs(counts.A - counts.B) <= 1) return false
	return ctx.teamswaps.counterbalanceSettled !== TSW.counterbalanceKey(state)
}

// `source` is the admin who asked for the re-pick early, and empty when the timer fired it
async function counterbalanceSavedSwaps(ctx: TSW.Ctx & C.ManagedServer & C.Db, source: USR.GuiOrChatUserId = {}) {
	try {
		if (!counterbalanceDue(ctx)) return
		const state = getState(ctx)
		const match = await MatchHistory.requireCurrentMatch(ctx)
		const chat = ctx.server.chatInterpolatedState
		const players = TSWCB.candidates(chat.players.values(), chat.playerStats, match.ordinal, (playerId, player) =>
			PG.playerFacts(player, Battlemetrics.cachedPlayerFlags(playerId)),
		)
		const manualSwaps = new Map<SM.PlayerId, MH.NormedTeamId>()
		const current = new Set<SM.PlayerId>()
		for (const [playerId, swap_] of state.savedSwaps) {
			if (swap_.counterbalance) current.add(playerId)
			else manualSwaps.set(playerId, swap_.toTeam)
		}
		const result = TSWCB.compute({
			settings: ctx.serverSettings.settings.teamswapCounterbalance,
			groupings: Settings.GLOBAL_SETTINGS.playerGroupings,
			players,
			manualSwaps,
			skipped: new Set(),
			pending: new Set(state.pendingSwaps.keys()),
			current,
		})
		log.info('counterbalance re-pick after roster changes: %d swap(s), %d short of even', result.swaps.size, result.shortfall)
		await dispatchOp(ctx, [{ opId: TSW.createOpId(), code: 'set-counterbalance-swaps', saved: true, source, swaps: result.swaps }])
	} finally {
		const state = getState(ctx)
		ctx.teamswaps.counterbalanceSettled = TSW.counterbalanceKey(state)
		ctx.teamswaps.counterbalanceCheck$.next()
	}
}

// how long the roll may spend sorting players onto their new teams before the queue fires anyway
const ROLL_ROSTER_TIMEOUT_MS = 30_000
const ROLL_ROSTER_POLL_MS = 2_000

// A roll travels every player at once, and the server places them on their new teams over the next few seconds. A
// player with no team yet can't be swapped (the execution skips them), so the queue has to wait for them rather
// than fire into the gap. Two things are needed to see out of it: the new match's ROSTER_SYNCED, which is what
// establishes that the app is looking at the match the swaps are for, and then a live rcon read -- the roster the
// app carries is a poll behind by construction, since the first poll after a roll holds only the players already sorted.
async function waitForQueuedPlayers(ctx: TSW.Ctx & SQS.Ctx & SR.Ctx.Rcon & CS.AbortSignal, matchId: number) {
	const deadline = Date.now() + ROLL_ROSTER_TIMEOUT_MS
	await Rx.firstValueFrom(
		ctx.server.event$.pipe(
			Rx.filter(([, e]) => e.matchId === matchId && e.type === 'ROSTER_SYNCED'),
			Rx.timeout(ROLL_ROSTER_TIMEOUT_MS),
			Rx.catchError(() => Rx.of(null)),
			Rx.Ext.withAbortSignal(ctx.signal),
		),
		{ defaultValue: null },
	)

	while (true) {
		const swaps = getState(ctx).savedSwaps
		if (swaps.size === 0) return
		const teamsRes = await ctx.squadRcon.teams.get(ctx, { ttl: 0 })
		// only a player the server still lists is worth waiting on: mid-roll they are listed with no team yet,
		// whereas one who left over the boundary is gone from the list entirely and would hold up everyone else
		const unplaced =
			teamsRes.code === 'err:rcon'
				? swaps.size
				: Array.from(swaps.keys()).filter((playerId) => {
						const player = SM.PlayerIds.find(teamsRes.players, (p) => p.ids, playerId)
						return !!player && player.teamId == null
					}).length
		if (unplaced === 0) return
		if (Date.now() >= deadline) {
			log.warn('roll roster never settled: %d of %d queued player(s) still have no team, executing anyway', unplaced, swaps.size)
			return
		}
		await Prom.sleep(ROLL_ROSTER_POLL_MS, ctx.signal)
	}
}

// how long to wait for a fired swap to show up in the teams before checking (a swap lands within a poll cycle)
const EXECUTION_VERIFY_DELAY_MS = 5_000
// including the dispatch handler's initial fire, so 2 re-fires
const MAX_EXECUTION_ATTEMPTS = 3
// backstop for an execution that neither lands nor errors: better to cancel the pending swaps and say so than
// to leave them pending forever
const EXECUTION_TIMEOUT_MS = 60_000

// the queued players who still aren't on their assigned team, read from the live teams. a player who left, or who
// has no team yet, can't be swapped and isn't counted as outstanding -- same rule onTeamsModified applies.
// null means the teams couldn't be read, which says nothing either way.
async function unswappedPlayers(
	ctx: SQS.Ctx & SR.Ctx.Rcon & CS.AbortSignal,
	swaps: TSW.TeamswapCollection,
	ordinal: number,
): Promise<SM.PlayerId[] | null> {
	const teamsRes = await ctx.squadRcon.teams.get(ctx, { ttl: 0 })
	if (teamsRes.code === 'err:rcon') return null
	const unswapped: SM.PlayerId[] = []
	for (const [playerId, _swap] of swaps.entries()) {
		const player = SM.PlayerIds.find(teamsRes.players, (p) => p.ids, playerId)
		if (!player || player.teamId == null) continue
		if (MH.getNormedTeamId(player.teamId, ordinal) === _swap.toTeam) continue
		unswapped.push(playerId)
	}
	return unswapped
}

// the app event for a change to the saved queue. undefined when the save moved nothing (the collection is rebuilt
// even when a delete matched nothing), which is not an update anyone needs to see.
async function emitTeamswapsUpdated(ctx: SQS.Ctx & C.Db & CS.AbortSignal, se: Extract<TSW.SideEffect, { code: 'save' }>, matchId: number) {
	const appEvent = AppEvents.create<AppEvents.TeamswapsUpdated>({
		type: 'SLM_TEAMSWAPS_UPDATED',
		actor: SquadServer.actorFromUser(ctx, se.source),
		serverId: ctx.serverId,
		matchId,
		causeId: null,
		trigger: se.trigger,
		prevSwaps: se.prevSaved,
		swaps: se.swaps,
		balance: se.balance,
	})
	if (AppEvents.summarizeTeamswapChanges(appEvent).length === 0) return
	await SquadServerActions.emitAppEvent(ctx, appEvent)
	return appEvent
}

// Runs outside the dispatch mutex (holding it here would block every teamswap op for the duration, and would
// deadlock against the completion this is waiting for).
async function watchExecution(
	ctx: TSW.Ctx & C.ManagedServer & C.Db,
	execution: {
		opId: string
		swaps: TSW.TeamswapCollection
		ordinal: number
		retry: boolean
		// the event that logged this execution, which its re-fires attribute to as well
		causeId: AppEvents.AppEventId | undefined
	},
) {
	const deadline = Date.now() + EXECUTION_TIMEOUT_MS
	let attempts = 1
	while (true) {
		await Prom.sleep(EXECUTION_VERIFY_DELAY_MS, ctx.signal)
		// the execution resolved while we waited (onTeamsModified saw the swaps land), or a later one replaced it
		if (getState(ctx).swappingOpId !== execution.opId) return

		const unswapped = await unswappedPlayers(ctx, execution.swaps, execution.ordinal)
		// onTeamsModified may have completed it while we were querying
		if (getState(ctx).swappingOpId !== execution.opId) return
		if (unswapped?.length === 0) {
			await dispatchOp(ctx, [{ opId: TSW.createOpId(), code: 'teamswap-execution-completed' }])
			return
		}

		if (unswapped && execution.retry && attempts < MAX_EXECUTION_ATTEMPTS) {
			attempts++
			log.warn(
				'teamswap execution %s: %d swap(s) did not land, re-firing (attempt %d/%d)',
				execution.opId,
				unswapped.length,
				attempts,
				MAX_EXECUTION_ATTEMPTS,
			)
			// a re-fire is the same swap, already logged: it only re-arms attribution for the events it produces
			if (execution.causeId) await SquadServerActions.armTeamChangeAttribution(ctx, unswapped, execution.causeId)
			await SquadRcon.switchPlayers(ctx, unswapped)
			ctx.teamswaps.teamswapExecutedAt = Date.now()
			continue
		}

		// out of attempts (or not retrying and out of time): cancel the pending swaps rather than leave them
		// hanging, and report which players are still on the wrong team
		if (unswapped && (execution.retry || Date.now() >= deadline)) {
			log.error('teamswap execution %s failed: %d player(s) never swapped', execution.opId, unswapped.length)
			await dispatchOp(ctx, [
				{
					opId: TSW.createOpId(),
					code: 'teamswap-execution-failed',
					reason: 'not-all-players-swapped',
					playerIds: unswapped,
				},
			])
			return
		}

		// the teams never came back (rcon is down), so we can't say who did or didn't swap
		if (Date.now() >= deadline) {
			log.error('teamswap execution %s timed out', execution.opId)
			await dispatchOp(ctx, [{ opId: TSW.createOpId(), code: 'teamswap-execution-failed', reason: 'timeout' }])
			return
		}
	}
}

// past this many players a warn lists counts only, rather than a wall of names
const NAMED_PLAYER_LIMIT = 8

// the players named, grouped by the team they are headed to. `swaps` is whichever collection those players are
// described by, which for a set that a save removed is the previously saved one.
function buildSwapGroups(
	playerIds: SM.PlayerId[],
	swaps: TSW.TeamswapCollection,
	players: { ids: SM.PlayerIds.Schema }[],
	layer: { Faction_1: string; Faction_2: string } | null | undefined,
	ordinal: number,
): { faction: TString; names: string[] }[] {
	const groups = new Map<MH.NormedTeamId, { faction: TString; names: string[] }>()
	for (const playerId of playerIds) {
		const toTeam = swaps.get(playerId)?.toTeam
		if (!toTeam) continue
		const player = SM.PlayerIds.find(players, (p) => p.ids, playerId)
		const playerName = player?.ids.usernameNoTag ?? player?.ids.username ?? playerId
		if (!groups.has(toTeam)) {
			const factionProp = MH.getTeamNormalizedFactionProp(ordinal, toTeam)
			groups.set(toTeam, { faction: TSW_Msgs.destination(toTeam, layer?.[factionProp]), names: [] })
		}
		groups.get(toTeam)!.names.push(playerName)
	}
	for (const group of groups.values()) group.names.sort((a, b) => a.localeCompare(b))
	return (['A', 'B'] as MH.NormedTeamId[]).filter((team) => groups.has(team)).map((team) => groups.get(team)!)
}

const orpcBase = getOrpcBase(module)
export const orpcRouter = {
	watchUpdates: orpcBase
		.meta({ logLevel: 'trace' })
		.input(z.object({ serverId: z.string() }))
		.handler(async function* watchOps({ context, signal, input }) {
			const obs = SquadServer.stream$(context, input.serverId, (ctx) => {
				const init: TSW.UpdateForClient = {
					code: 'init',
					state: ctx.teamswaps.session.state,
					ops: ctx.teamswaps.session.ops,
				}
				return ctx.teamswaps.op$.pipe(
					Rx.map((dispatched) => ODSM.Server.toClientUpdate(dispatched, context.wsClientId)),
					Rx.filter((update): update is NonNullable<typeof update> => update !== null),
					Rx.startWith(init),
				)
			}).pipe(Rx.Ext.withAbortSignal(signal!))
			yield* Rx.Ext.toAsyncGenerator(obs)
		}),

	counterbalanceNow: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ serverId: z.string() }))
		.handler(async ({ context, input }) => {
			const ctxRes = await SquadServer.tryCtx(context, input.serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			await counterbalanceSavedSwaps(ctxRes.ctx, { discordId: ctxRes.ctx.user.discordId, origin: 'gui' })
		}),

	skipCounterbalance: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ serverId: z.string() }))
		.handler(async ({ context, input }) => {
			const ctxRes = await SquadServer.tryCtx(context, input.serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			log.info('counterbalance re-pick skipped by %s', ctxRes.ctx.user.discordId)
			skipCounterbalance(ctxRes.ctx)
		}),

	// TODO we need to filter errors back to the client that might have occured while handling side-effects
	dispatchOp: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ serverId: z.string(), op: TSW.OpSchema }))
		.handler(async ({ context, input: { serverId, op: input } }) => {
			const ctxRes = await SquadServer.tryCtx(context, serverId)
			if (ctxRes.code !== 'ok') return ctxRes
			const ctx = ctxRes.ctx
			const source = 'source' in input ? input.source : undefined
			if (!source?.discordId || source.discordId !== ctx.user.discordId) {
				return { code: 'err:invalid-source' as const }
			}
			// the op joins the shared session here, so its side effects (persisting a save, warning players) run for the life
			// of the server rather than of this request
			const serverCtx = SquadServer.resolveCtx({ ...ctx, signal: CleanupSys.shutdownSignal }, serverId)
			await dispatchOp(serverCtx, [input], { sourceWsClientId: context.wsClientId })
		}),
}

const dispatchOp = Instr.spanOp(
	'dispatchOp',
	{
		module,
		mutexes: (ctx) => ctx.teamswaps.dispatchMtx,
		attrs: (ctx, ops) => ({ [ATTRS.Teamswap.OP_CODES]: ops.map((o) => o.code).join(',') }),
		extraText: (ctx, ops) => ops.map((o) => o.code).join(','),
	},
	async (ctx: TSW.Ctx & C.ManagedServer & C.Db, ops: TSW.Op[], opts?: { sourceWsClientId?: string }) => {
		const applied = ODSM.Server.applyOps(ctx.teamswaps.session, ops, TSW.reducer)
		ctx.teamswaps.session = applied.session

		const opErrors = new Map<string, unknown[]>()
		const addError = (opId: string, error: unknown) => {
			const errors = MapUtils.defaultInsGet(opErrors, opId, [])
			errors.push(error)
			opErrors.set(opId, errors)
		}

		// a rejected batch failed (or was a no-op) and produced no side effects. surface a real op
		// failure to the rpc caller via opErrors and log it; a 'noop' rejection has nothing to report
		if (applied.rejected) {
			const rejection = applied.error.data as TSW.Rejection
			ctx.teamswaps.op$.next({ ops, sourceWsClientId: opts?.sourceWsClientId, rejection })
			if (rejection.code !== 'noop') {
				if (rejection.code === 'err:unexpected') {
					log.error('op error while executing operation: %s op: %o', rejection.code, rejection.op)
					Instr.recordGenericError(rejection)
					Instr.setSpanStatus('error')
				} else {
					log.warn('op was not succesful: %s op: %o', rejection.code, rejection.op)
				}
				addError(rejection.op.opId, rejection)
			}
			return opErrors
		}
		ctx.teamswaps.op$.next({ ops, sourceWsClientId: opts?.sourceWsClientId })
		ctx.teamswaps.counterbalanceCheck$.next()

		const nextOps: TSW.Op[] = []
		// draining the queue and forcing the swaps are the same action, so an execution logs one event for both: the
		// save's SLM_TEAMSWAPS_UPDATED, created before the swaps are issued so their PLAYER_CHANGED_TEAM events can
		// attribute to it. Emitted below by 'execute-teamswaps', which is why 'save' has to know it already happened.
		const executedSave = applied.sideEffects.find(
			(se): se is Extract<TSW.SideEffect, { code: 'save' }> => se.code === 'save' && se.trigger === 'executed',
		)
		let executedAppEvent: AppEvents.TeamswapsUpdated | undefined
		for (const se of applied.sideEffects) {
			log.debug(sideEffectAttrs(se), 'side effect: %s', se.code)
			try {
				switch (se.code) {
					case 'execute-teamswaps': {
						const [res, thrownError] = await withThrownAsync(async () => {
							// The scheduled (map-roll) trigger waits for the roster to settle before dispatching, so in the
							// common path no target is team-less here. As a safety net for other dispatch paths (e.g. a manual
							// swap issued mid-staging), skip a team-less target rather than throwing: we can't faithfully
							// place a player who has no team yet, and a later poll's PLAYER_CHANGED_TEAM will reconcile them.
							const currentMatch = await MatchHistory.requireCurrentMatch(ctx)
							const teamsRes = await ctx.squadRcon.teams.get(ctx, { ttl: 300 })
							if (teamsRes.code === 'err:rcon') return teamsRes
							log.info('players: %o', teamsRes.players)
							const toSwap: SM.PlayerId[] = []
							for (const [playerId, _swap] of se.swaps.entries()) {
								const player = SM.PlayerIds.find(teamsRes.players, (p) => p.ids, playerId)
								if (!player) continue
								if (player.teamId == null) {
									log.warn('skipping teamswap for team-less (unsettled) player %s', playerId)
									continue
								}
								const playerNormedTeamId = MH.getNormedTeamId(player.teamId, currentMatch.ordinal)
								if (playerNormedTeamId === _swap.toTeam) continue
								toSwap.push(playerId)
							}
							const manualOp = ops.find((o) => o.opId === se.opId && (o as any).source) as
								| (TSW.Op & { source: TSW.Teamswap['source'] })
								| undefined
							// every target may already be on its destination team, in which case there's nothing to
							// announce to anyone
							const isManual = manualOp && toSwap.length > 0 ? manualOp : undefined
							// attribute the resulting PLAYER_CHANGED_TEAM events to whoever triggered the swap. An
							// immediate swap has no queue drain to fold into, so it logs itself as a forced change
							let causeId: AppEvents.AppEventId | undefined
							if (executedSave) {
								executedAppEvent = await emitTeamswapsUpdated(ctx, executedSave, currentMatch.historyEntryId)
							}
							if (executedAppEvent) {
								causeId = executedAppEvent.id
								await SquadServerActions.armTeamChangeAttribution(ctx, toSwap, executedAppEvent.id)
							} else {
								const forced = await SquadServerActions.forceTeamChangeAppEvent(
									ctx,
									toSwap,
									SquadServer.actorFromUser(ctx, manualOp?.source),
								)
								causeId = forced?.id
							}
							const swapped$ = SquadRcon.switchPlayers(ctx, toSwap)
							if (isManual) {
								// notifications should outlive this dispatch, so bind them to the shutdown signal rather than the task signal
								const notifyCtx = { ...ctx, signal: CleanupSys.shutdownSignal }
								Prom.sleep(500, notifyCtx.signal)
									.then(() => SquadRcon.warnAll(notifyCtx, toSwap, TSW_Msgs.notifyManualSwap()))
									.catch((error) => {
										if (!Prom.isAbortError(error)) log.error(error)
									})
							}
							await swapped$
							ctx.teamswaps.teamswapExecutedAt = Date.now()
							// nothing else guarantees this execution ever resolves: pendingSwaps only clears once a
							// team-modifying event lets onTeamsModified observe the players on their new teams, and a swap
							// that silently did nothing (the roster wasn't settled yet, so the rcon call was a no-op)
							// produces no such event. the watcher checks the live teams instead.
							watchExecution(
								{ ...ctx, signal: CleanupSys.shutdownSignal },
								{
									opId: se.opId,
									swaps: se.swaps,
									ordinal: currentMatch.ordinal,
									// only the map roll fires early enough for a retry to be the right answer. a manual swap
									// that didn't land is reported, not re-issued behind the admin's back
									retry: !manualOp,
									causeId,
								},
							).catch((error) => {
								if (!Prom.isAbortError(error)) log.error(error)
							})
							if (isManual && notifiesAdmins(ctx, isManual.source)) {
								const name = await resolveSourceName(ctx, isManual.source, teamsRes.players)
								const excludeSteamIds = isManual.source.steamId ? new Set([isManual.source.steamId]) : undefined
								const current = L.toLayer(currentMatch.layerId)
								const layer =
									current.Faction_1 && current.Faction_2 ? { Faction_1: current.Faction_1, Faction_2: current.Faction_2 } : null
								const swapped =
									toSwap.length <= NAMED_PLAYER_LIMIT
										? buildSwapGroups(toSwap, se.swaps, teamsRes.players, layer, currentMatch.ordinal)
										: undefined
								SquadRcon.warnAllAdmins(
									{ ...ctx, signal: CleanupSys.shutdownSignal },
									TSW_Msgs.notifyAdminManualSwap(name, toSwap.length, swapped),
									excludeSteamIds,
								).catch((error) => {
									if (!Prom.isAbortError(error)) log.error(error)
								})
							}

							DB.transaction(ctx, {}, (ctx) => {
								SquadServer.updateServerState(ctx, { teamswaps: null }, { type: 'system', event: 'teamswaps-saved' })
							})

							return { code: 'ok' as const }
						})

						const toMessage = (error: unknown) =>
							error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error)

						let message: string | undefined
						let finalError: unknown
						if (thrownError) {
							message = (thrownError as any)?.message ?? toMessage(thrownError)
							finalError = thrownError
						} else if (res && res.code !== 'ok') {
							message = res.msg ?? res.code
							finalError = res
						}

						// if successful, no need to do anything here. we will wait for the next polling cycle and fire the event in `onTeamsModified`

						if (finalError) {
							nextOps.push({
								code: 'teamswap-execution-failed',
								reason: 'error',
								message: message ?? toMessage(finalError),
								opId: TSW.createOpId(),
							})
						}

						break
					}

					case 'save': {
						const currentMatch = await MatchHistory.requireCurrentMatch(ctx)
						const saved = se.swaps.size > 0 ? { swaps: se.swaps, matchHistoryEntryId: currentMatch.historyEntryId } : null
						DB.transaction(ctx, {}, (ctx) => {
							SquadServer.updateServerState(ctx, { teamswaps: saved }, { type: 'system', event: 'teamswaps-saved' })
						})

						// an immediate swap is already recorded as a SLM_TEAM_CHANGE_FORCED; the queue losing that player is
						// a consequence of it, not a second action to log. an execution emitted this event above,
						// before the swaps it drained went out
						if (se.trigger !== 'swapped-now' && !executedAppEvent) {
							await emitTeamswapsUpdated(ctx, se, currentMatch.historyEntryId)
						}

						// only an edit to the queue is announced as one. an execution empties the saved swaps too, but it
						// has its own admin warn (notifyAdminManualSwap) and would otherwise report itself as a clear
						const { added, removed } = TSW.getTeamswapChanges(se.swaps, se.prevSaved)
						if (se.source && se.trigger === 'user-edit' && added.length + removed.length > 0 && notifiesAdmins(ctx, se.source)) {
							const name = await resolveSourceName(ctx, se.source)
							const excludeSteamIds = se.source.steamId ? new Set([se.source.steamId]) : undefined
							const current = L.toLayer(currentMatch.layerId)
							const layer =
								current.Faction_1 && current.Faction_2 ? { Faction_1: current.Faction_1, Faction_2: current.Faction_2 } : null
							const currPlayers = [...(SquadServer.getCurrTeams(ctx)?.teams.players.values() ?? [])]
							const groups = (playerIds: SM.PlayerId[], swaps: TSW.TeamswapCollection) =>
								buildSwapGroups(playerIds, swaps, currPlayers, layer, currentMatch.ordinal)
							// the players this save changed are named; the queue it left behind is only counted, so a long
							// standing queue does not read as this admin's doing
							const named = added.length + removed.length <= NAMED_PLAYER_LIMIT
							// notification should outlive this dispatch, so bind it to the shutdown signal rather than the task signal
							SquadRcon.warnAllAdmins(
								{ ...ctx, signal: CleanupSys.shutdownSignal },
								TSW_Msgs.notifyAdminSwapsSaved(
									name,
									{
										added: added.length,
										removed: removed.length,
										addedGroups: named ? groups(added, se.swaps) : undefined,
										removedGroups: named ? groups(removed, se.prevSaved) : undefined,
									},
									groups(Array.from(se.swaps.keys()), se.swaps),
								),
								excludeSteamIds,
							).catch((error) => {
								if (!Prom.isAbortError(error)) log.error(error)
							})
						}
						break
					}

					case 'notify-upcoming-teamswaps': {
						await SquadRcon.warnAll(ctx, se.players, TSW_Msgs.notifyPlayerOfUpcomingTeamswap())
						break
					}

					case 'notify-teamswaps-cancelled': {
						await SquadRcon.warnAll(ctx, se.players, TSW_Msgs.notifyTeamswapCancelled())
						break
					}

					case 'teamswap-execution-failed': {
						log.error(
							'teamswap execution failed (%s): %s',
							se.reason,
							se.message ?? (se.playerIds ? `${se.playerIds.length} player(s) never swapped` : ''),
						)
						Instr.setSpanStatus('error')
						break
					}

					case 'end-all-teamswap-editing': {
						UserPresence.dispatchEndAllTeamswapEditing(ctx.serverId)
						break
					}

					case 'teamswaps-executed':
					case 'op-outcome':
						break

					default:
						assertNever(se)
				}
			} catch (_e) {
				const e = _e as any
				log.error('error processing side effects: %o', e?.message ?? e?.msg ?? e?.code ?? e)
				Instr.recordGenericError(e, true)
			}
		}

		for (const op of nextOps) {
			const errors = await dispatchOp(ctx, [op])
			MapUtils.assign(opErrors, errors)
		}

		return opErrors
	},
)

export async function dispatchRevertToSaved(ctx: TSW.Ctx & C.ManagedServer & C.Db) {}

export async function dispatchClearSwaps(ctx: TSW.Ctx & C.ManagedServer & C.Db, source?: TSW.Teamswap['source']) {
	const opId = TSW.createOpId()
	const errors = await dispatchOp(ctx, [{ opId, code: 'clear-teamswaps', save: true, source }])
	return errors.get(opId) ?? []
}

export async function dispatchSwapNow(
	ctx: TSW.Ctx & C.ManagedServer & C.Db,
	swaps: TSW.TeamswapCollection,
	source: TSW.Teamswap['source'],
) {
	const opId = TSW.createOpId()
	const errors = await dispatchOp(ctx, [{ opId, code: 'swap-now', swaps, source }])
	return errors.get(opId) ?? []
}

export async function dispatchSwapNext(ctx: TSW.Ctx & C.ManagedServer & C.Db, swaps: TSW.TeamswapCollection) {
	// dispatch each add on its own -- a batch is all-or-nothing (a rejection discards the whole batch),
	// so batching would let one already-marked player block swapping everyone else
	const errors: unknown[] = []
	for (const [playerId, { toTeam, source }] of swaps.entries()) {
		const opErrors = await dispatchOp(ctx, [
			{
				opId: TSW.createOpId(),
				code: 'add-player-teamswap',
				playerId,
				toTeam,
				source,
				saved: true,
			},
		])
		for (const errs of opErrors.values()) errors.push(...errs)
	}
	return errors
}
