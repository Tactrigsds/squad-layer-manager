import * as Rx from 'rxjs'

import * as RxExt from 'slm/lib/rxjs-ext'
import * as Templating from 'slm/lib/templating'
import * as ZU from 'slm/lib/zod-utils'
import * as L from 'slm/models/layer'
import type * as P from 'slm/plugin'
import * as PluginConfig from 'slm/plugin/config'
import * as Servers from 'slm/plugin/servers'
import * as Instr from 'slm/server/instrumentation'
import * as MatchHistory from 'slm/systems/match-history'
import * as PlayerActivity from 'slm/systems/player-activity'
import * as SquadRcon from 'slm/systems/squad-rcon'
import * as SquadServer from 'slm/systems/squad-server'

import * as Afk from './afk.ts'
import type manifest from './plugin.ts'

type Ctx = P.ServerCtx<typeof manifest>
type Config = P.Config<typeof manifest>

const EVALUATE_EVERY_MS = 5_000
const FINAL_WARNING_MS = 5_000
// how long a kick counts as a freed slot; see Afk.kicksNeeded
const KICK_SETTLE_MS = 30_000

const REASONS: Record<Afk.Afk['reason'], string> = {
	squadless: 'you have not joined a squad',
	idle: 'you have not done anything for a while',
}

const CONDITIONS: Record<Afk.Afk['reason'], string> = {
	squadless: 'you are still not in a squad',
	idle: 'you are still inactive',
}

export async function activate(ctx: P.Ctx<typeof manifest>) {
	Servers.setup(ctx, (sctx) => {
		const tracker = Afk.init()

		// tracked whether or not the server is enabled, so switching it on does not start from a blank slate
		sctx.cleanup.push(
			SquadServer.events$(sctx)
				.pipe(
					Instr.durableSub('note-new-game', { module: sctx.module }, async (event) => {
						Afk.note(tracker, event)
					}),
				)
				.subscribe(),
		)

		// exhaust: a tick that kicks holds on the final warning longer than the interval, and one kick round at a
		// time is what keeps two rounds from picking the same players
		sctx.cleanup.push(
			Rx.interval(EVALUATE_EVERY_MS)
				.pipe(
					Instr.durableSub('evaluate', { module: sctx.module, taskScheduling: 'exhaust' }, async (_, signal) => {
						await evaluate({ ...sctx, signal }, tracker)
					}),
				)
				.subscribe(),
		)
	})
}

type Reading = { afk: Afk.Afk[]; needed: number; now: number }

async function read(ctx: Ctx, tracker: Afk.Tracker, cfg: Config): Promise<Reading | null> {
	const [info, match] = await Promise.all([SquadRcon.getServerInfo(ctx), MatchHistory.getCurrentMatch(ctx)])
	const curr = SquadServer.getCurrTeams(ctx)
	// an unsettled roster shows players who are still loading in as squadless
	if (!curr?.settled || info.code !== 'ok') return null
	const teams = curr.teams
	const now = Date.now()
	Afk.observe(tracker, teams.players, now)
	// nobody can join a squad or do anything between the round ending and the next one starting
	if (!match || match.status === 'post-game') return null
	Afk.pruneKicks(tracker, now, KICK_SETTLE_MS)
	const needed = Afk.kicksNeeded(info.data, cfg.targetQueue, tracker.recentKicks.length)
	if (needed === null) {
		ctx.log.warn('server info does not add up, not kicking: %o', info.data)
		return null
	}
	const gamemode = gamemodeOf(match.layerId)
	const rule: Afk.Rule =
		gamemode && cfg.idleGamemodes.includes(gamemode)
			? { kind: 'idle', window: cfg.idleWindow, grace: cfg.graceWindow, connectGrace: cfg.connectGrace }
			: { kind: 'squadless', window: cfg.squadlessWindow, grace: cfg.graceWindow, connectGrace: cfg.connectGrace }
	const idle = rule.kind === 'idle' ? PlayerActivity.idlePlayers(ctx, rule.window, now) : []
	return { afk: Afk.afkPlayers(tracker, teams.players, rule, now, idle), needed, now }
}

async function evaluate(ctx: Ctx, tracker: Afk.Tracker) {
	const cfg = PluginConfig.get(ctx)
	if (!cfg.enabledServers.includes(ctx.serverId)) {
		const curr = SquadServer.getCurrTeams(ctx)
		if (curr?.settled) Afk.observe(tracker, curr.teams.players, Date.now())
		return
	}
	const reading = await read(ctx, tracker, cfg)
	if (!reading) return

	const kickable = reading.afk.filter((afk) => afk.kickableAt <= reading.now)
	const inGrace = reading.afk.filter((afk) => afk.kickableAt > reading.now)
	const selected = reading.needed > 0 ? kickable.slice(0, reading.needed) : []
	if (reading.needed >= 0) {
		await Promise.all([
			warnPeriodically(ctx, tracker, cfg.warnInterval, kickable.slice(selected.length), (afk) =>
				Templating.renderTemplate(cfg.warning, { reason: REASONS[afk.reason] }),
			),
			warnPeriodically(ctx, tracker, cfg.graceWarnInterval, inGrace, (afk) =>
				Templating.renderTemplate(cfg.graceWarning, {
					condition: CONDITIONS[afk.reason],
					time: ZU.formatDurationApprox(afk.kickableAt - reading.now),
				}),
			),
		])
	}
	if (selected.length === 0) return

	const seconds = String(Math.round(FINAL_WARNING_MS / 1000))
	await Promise.all(
		selected.map((afk) =>
			SquadRcon.warn(ctx, afk.player.ids, Templating.renderTemplate(cfg.finalWarning, { reason: REASONS[afk.reason], seconds })),
		),
	)
	await RxExt.firstValueFrom(Rx.timer(FINAL_WARNING_MS), ctx.signal)

	// anyone who came back in the meantime keeps their slot, and a queue that cleared needs nobody gone
	const after = await read(ctx, tracker, cfg)
	if (!after || after.needed <= 0) return
	const stillAfk = new Set(after.afk.filter((afk) => afk.kickableAt <= after.now).map((afk) => afk.id))
	const targets = selected
		.map((afk) => afk.id)
		.filter((id) => stillAfk.has(id))
		.slice(0, after.needed)
	if (targets.length === 0) return

	ctx.log.info('kicking %d AFK players, %d needed', targets.length, after.needed)
	const kicked = new Set(await SquadServer.tryKickPlayers(ctx, targets, { counted: false, reason: cfg.kickReason }))
	const now = Date.now()
	for (const id of targets) {
		if (kicked.has(id)) tracker.recentKicks.push(now)
		else tracker.unkickable.add(id)
	}
	if (kicked.size < targets.length) ctx.log.info('%d AFK players could not be kicked, ignoring them', targets.length - kicked.size)
}

async function warnPeriodically(ctx: Ctx, tracker: Afk.Tracker, interval: number, afk: Afk.Afk[], message: (afk: Afk.Afk) => string) {
	const now = Date.now()
	const due = afk.filter((a) => now - (tracker.lastWarned.get(a.id) ?? 0) >= interval)
	for (const a of due) tracker.lastWarned.set(a.id, now)
	await Promise.all(due.map((a) => SquadRcon.warn(ctx, a.player.ids, message(a))))
}

function gamemodeOf(layerId: L.LayerId) {
	try {
		return L.toLayer(layerId)?.Gamemode
	} catch {
		return undefined
	}
}
