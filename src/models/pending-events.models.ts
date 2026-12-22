import * as ExpHist from '@/lib/exp-histogram'
import * as Gen from '@/lib/generator-utils'
import * as Obj from '@/lib/object-utils'
import { assertNever } from '@/lib/type-guards'
import type * as Types from '@/lib/types'
import { z } from '@/lib/zod'
import * as CS from '@/models/context-shared.models'
import * as DSTR from '@/models/destruction.models'
import * as L from '@/models/layer.models'
import type * as MH from '@/models/match-history.models'
import type { ActionSource } from '@/models/server-events-base.models'
import * as SE from '@/models/server-events.models'
import * as SM from '@/models/squad.models'
import * as TLG from '@/models/ticket-ledger.models'
import * as VS from '@/models/vehicle-seats.models'
import * as VEH from '@/models/vehicles.models'
// `time` is when the poll's response was received; it drives ordering, staleness and the log-lead guard exactly
// as any other event. `polledAt` is when the underlying ListPlayers request was issued (see TeamsRes.polledAt) --
// a lower bound on when the snapshot was taken. Only the roll-completion gate keys off `polledAt`: a response in
// flight across the (near-instant) roll still carries the pre-roll roster yet is received after the roll's
// NEW_GAME, so gating on receive time would let that stale snapshot complete the roll. Everything else, including
// ordering, stays on `time` -- a poll whose snapshot reflects a just-landed connect must sort after that connect's
// log, and the sync boundary (unlike a roll) is never straddled by an in-flight poll (see the syncing branch).
type TeamsUpdateEvent = {
	type: 'TEAMS_UPDATE'
	id: number
	teams: SM.Teams
	tickets: SM.Tickets | null
	// the join queues from the latest ShowServerInfo, which polls apart from ListPlayers
	queue: SM.JoinQueue | null
	time: number
	polledAt: number
}
export type Attribution = {
	type: 'MAP_SET_ATTRIBUTION'
	itemId: string
	layerId: L.LayerId
	time: number
	// when set, the resulting MAP_SET links to this app event instead of the bespoke layer-queue source. it's whichever
	// app event renders in the feed (a SLM_QUEUE_UPDATED, or a SLM_MAP_SET for an override), so the server event collapses into it
	appEventId?: string
}

// how long an armed expectation lives before it's GC'd if its event never lands (RCON error, player left).
// matched expectations are consumed immediately, so this is only a safety net -- NOT the matching window.
export const DEFAULT_EXPECTATION_TTL_MS = 60_000

// how long a pending MAP_SET attribution lives before it's GC'd if its MAP_SET never lands. Same safety-net role
// as the expectation TTL: matching ones are consumed on match, so this only drops sets the server never reported.
export const ATTRIBUTION_TTL_MS = 60_000

// number of consecutive teams polls a player in currTeams must be absent from RCON ListPlayers before we cull
// them, and a squad absent from ListSquads before we disband it. 2 == one grace poll, so a single dropped/partial
// poll never evicts a still-connected player or disbands every squad. At the ~5s teams TTL this is a ~10s window; a
// real disconnect or disband is normally applied far sooner by its log line, so this only fires when that line was
// missed.
export const POLL_ABSENCE_CULL_THRESHOLD = 2

// membership, not order: the admin lists a server recognises are read in whatever order they are configured
function sameAdminGroups(a: string[] | undefined, b: string[] | undefined): boolean {
	const left = a ?? []
	const right = b ?? []
	return left.length === right.length && left.every((group) => right.includes(group))
}

// consecutive teams polls an unknown squad is tolerated before we give up waiting on its SQUAD_CREATED log and
// synthesize the event from poll data. Must comfortably exceed ordinary log-vs-poll lag (the driver already holds
// back TEAMS_UPDATE processing by minSafeLeadTimeForOtherEventsSinceLog, so this is extra margin on a heuristic).
export const UNKNOWN_SQUAD_SYNTHESIS_THRESHOLD = 3

// Adaptive tuning of State.minSafeLeadTimeForOtherEventsSinceLog.
// The hold-back only has to cover log delivery lag: receive time minus the line's log timestamp, which bundles
// transport delay, the parser's idle-flush hold, and clock skew between the game server's clock and ours. The
// static prior derived from transport config assumes zero skew and worst-case polling, so we measure instead.
// An out-of-order processing is only possible when a single line's lag exceeds the threshold (a non-log event is
// released after aging `threshold`, so a log line that reorders it must have arrived with at least that much lag),
// which reduces tuning to upper-bounding observed lag. One sample per second of log activity (the worst lag seen
// that second, so a burst-delivered poll doesn't flood the window with correlated lines), and the threshold
// follows the rolling P99 with margin: the quantile sheds outliers (a reconnect delivering backlog) so one
// incident doesn't set the operating point, and the margin absorbs bucket resolution and skew drift.
export namespace LogLagTuner {
	export const SAMPLE_WINDOW_MS = 1000
	// generations are half-windows: quantiles span two, so a sample influences the threshold for 30-60min
	export const GENERATION_MS = 30 * 60_000
	export const WARMUP_SAMPLES = 300
	export const QUANTILE = 0.99
	export const MARGIN = 1.5
	// only retune on a >20% move, so quantile jitter doesn't thrash the threshold
	export const HYSTERESIS = 0.2
	export const FLOOR_MS = 250
	// well under the 45s stale-event cutoff and the margin UNKNOWN_SQUAD_SYNTHESIS_THRESHOLD relies on; every ms
	// here is added latency on non-log events that lead the log stream
	export const CEILING_MS = 10_000

	export type State = {
		hist: ExpHist.ExpHistogram
		// never tune below this; a transport whose static prior is already tighter (the in-process emulator) keeps it
		floorMs: number
		// worst lag seen in the sample window currently accumulating, committed as one sample when the window closes
		sampleMax: number
		sampleWindowEnd: number
		lastFlipAt: number
		appliedMs: number | null
	}

	// null when there is no finite static prior to improve on (tests, callers without a log transport)
	export function init(staticLeadMs: number): State | null {
		if (!Number.isFinite(staticLeadMs)) return null
		return {
			// ~50 buckets at 25% resolution over 1ms-60s; two Uint32 generations, well under 1KB
			hist: ExpHist.create({ min: 1, max: 60_000, growth: 1.25 }),
			floorMs: Math.min(FLOOR_MS, staticLeadMs),
			sampleMax: 0,
			sampleWindowEnd: 0,
			lastFlipAt: 0,
			appliedMs: null,
		}
	}

	// Feed one log event's delivery lag into the tuner; called at ingestion for every parsed log event. `now`
	// closes sample windows and paces generation flips, so retuning only advances while logs actually flow -- a
	// quiet server keeps its last threshold rather than aging data out on no evidence. Returns the sample this
	// call committed (a closed window's worst lag) when it closed one, so the caller can mirror exactly what the
	// tuner saw into metrics. `host` is the pending-events State, typed structurally since that name is shadowed here.
	export function observe(
		host: { log: CS.Logger; minSafeLeadTimeForOtherEventsSinceLog: number; logLagTuner: State | null },
		logEventTime: number,
		now: number,
	): number | null {
		const tuner = host.logLagTuner
		if (!tuner) return null
		const lag = now - logEventTime
		if (tuner.sampleWindowEnd === 0) {
			tuner.sampleWindowEnd = now + SAMPLE_WINDOW_MS
			tuner.sampleMax = lag
			tuner.lastFlipAt = now
			return null
		}
		if (now < tuner.sampleWindowEnd) {
			if (lag > tuner.sampleMax) tuner.sampleMax = lag
			return null
		}
		const sample = tuner.sampleMax
		ExpHist.record(tuner.hist, sample)
		tuner.sampleWindowEnd = now + SAMPLE_WINDOW_MS
		tuner.sampleMax = lag
		if (now - tuner.lastFlipAt >= GENERATION_MS) {
			ExpHist.flip(tuner.hist)
			tuner.lastFlipAt = now
		}
		if (ExpHist.count(tuner.hist) < WARMUP_SAMPLES) return sample
		const q99 = ExpHist.quantile(tuner.hist, QUANTILE)!
		const suggested = Math.round(Math.min(CEILING_MS, Math.max(tuner.floorMs, q99 * MARGIN)))
		const current = tuner.appliedMs ?? host.minSafeLeadTimeForOtherEventsSinceLog
		if (Math.abs(suggested - current) <= current * HYSTERESIS) return sample
		host.log.info(
			'retuning minSafeLeadTimeForOtherEventsSinceLog %dms -> %dms (lag p50=%dms p99=%dms n=%d)',
			current,
			suggested,
			ExpHist.quantile(tuner.hist, 0.5)!,
			q99,
			ExpHist.count(tuner.hist),
		)
		host.minSafeLeadTimeForOtherEventsSinceLog = suggested
		tuner.appliedMs = suggested
		return sample
	}
}

// how long we tolerate being stuck mid-sync ('syncing'/'rolling') before the watchdog force-resyncs from RCON. A
// normal roll/sync completes within seconds (first teamed poll after the boundary), so this only fires when the
// state machine is genuinely wedged -- e.g. a roll whose real-layer NEW_GAME log never arrived.
export const SYNC_WATCHDOG_TIMEOUT_MS = 90_000

// SLM arms an expectation (before issuing an action's RCON command) so that when a matching server event is later
// produced, process() stamps its `source` -- linking it to the SLM app event that caused it -- and consumes
// the expectation. See squad-rcon.server.ts warn/warnAll.
export type ArmedActionSource = Extract<ActionSource, { type: 'event' } | { type: 'system' }>
// how to recognize the server event an armed action should be attributed to. player-keyed for actions whose server
// events carry a `player`; squad-keyed (by in-game teamId/squadId, resolved via currTeams) for disbands.
export type ExpectationMatch =
	| { type: 'PLAYER_WARNED'; playerId: SM.PlayerId; reason?: string }
	| { type: 'PLAYER_KICKED'; playerId: SM.PlayerId }
	| { type: 'PLAYER_LEFT_SQUAD'; playerId: SM.PlayerId }
	| { type: 'PLAYER_CHANGED_TEAM'; playerId: SM.PlayerId }
	| { type: 'SQUAD_DISBANDED'; teamId: SM.TeamId; squadId: number }
	| { type: 'SQUAD_RENAMED'; teamId: SM.TeamId; squadId: number }
	// the round end SLM's own end-match command produces. It stamps the action's source rather than the event's:
	// a round ends on its own too, and only the action within it has an actor.
	| { type: 'ROUND_ENDED' }
	// a broadcast SLM sent, matched on the exact text it sent (one per rcon call -- a long broadcast is split)
	| { type: 'ADMIN_BROADCAST'; message: string }
export type EventExpectation = {
	match: ExpectationMatch
	source: ArmedActionSource
	expiresAt: number
}
export type State = {
	lastKnownLogEventTime: number | null
	eventBufs: {
		rconEmittedEvents: (SM.RconEvents.Event & { id: number })[]
		logEvents: (SM.LogEvents.ParsedEvent & { id: number })[]
		lifecycleEvents: (
			| (Omit<SE.RconConnected, 'matchId' | 'reconnected'> & { currentLayerId: L.LayerId; nextLayerId: L.LayerId | null })
			| Omit<SE.RconDisconnected, 'matchId'>
		)[]
		teamsUpdates: TeamsUpdateEvent[]
	}

	attributions: Attribution[]

	// players an admin forced to change teams (keyed by player id) -> the admin action source ("why") and the log time
	// of the force. Consumed by the next teams poll requested after the force, whether or not it carries the change: a
	// poll requested before it still lists the old team even when it is processed after the force's log line.
	forcedTeamChanges: Map<SM.PlayerId, { source: SM.LogEvents.ActionSource; time: number }>

	// each victim's latest wound, so a death from that wound is judged by the teams at the time it was dealt rather
	// than after a bleed-out of up to five minutes, during which the attacker can change team
	lastWounds: Map<SM.PlayerId, { attacker: SM.PlayerId; variant: SE.PlayerWoundedOrDiedVariant; matchId: number }>

	// SLM-armed expectations: match an upcoming server event and stamp its `source` (see EventExpectation)
	expectations: EventExpectation[]

	nextLayerId: L.LayerId | null
	// set by a TransitionMap NEW_GAME to the layer the roll should load, and consumed by the real-layer NEW_GAME. Null
	// when no TransitionMap preceded, as when the game server starts
	expectedNewLayer: { layerId: L.LayerId | null } | null

	currentMatch:
		| {
				historyEntryId: number
				layerId: L.LayerId
		  }
		| 'PENDING'

	// Sync/roll lifecycle. In both 'syncing' and 'rolling' we've established the match boundary (and emitted a
	// NEW_GAME for new matches) and are awaiting the first teams poll timestamped after `boundaryTime`; that poll
	// is resynced against the roster (see resyncRoster) and flips us to 'synced'. Polls at or before
	// `boundaryTime` are stale (previous match / pre-boundary) and discarded. 'rolling' additionally waits for the
	// real-layer NEW_GAME log (`newGameEvent`) after the TransitionMap before its boundary is known.
	syncState:
		| { type: 'desynced' }
		| { type: 'syncing'; isNewMatch: boolean; boundaryTime: number }
		| { type: 'rolling'; newGameEvent?: SM.LogEvents.NewGame & { id: number } }
		| { type: 'synced' }

	// wall-clock time we entered a mid-sync state ('syncing'/'rolling'), for the roll watchdog. While non-synced
	// every event is dropped, so a roll whose real-layer NEW_GAME log never arrives would wedge us indefinitely;
	// the watchdog force-resyncs from RCON once this exceeds SYNC_WATCHDOG_TIMEOUT_MS. Null while synced/desynced.
	nonSyncedSince: number | null

	isFirstConnection: boolean | null
	admins: Set<string>
	currTeams: SM.LiveTeams | null
	// consecutive teams polls in which a player currently in currTeams was absent from RCON ListPlayers. Used to
	// debounce poll-driven culling (see reconcileTeamsUpdate) so a single dropped/partial poll doesn't evict a
	// still-connected player. Only ever holds currently-absent, not-yet-culled players; entries self-prune.
	pollAbsenceStreaks: Map<SM.PlayerId, number>
	// the same debounce for squads in currTeams absent from RCON ListSquads, keyed by uniqueId
	squadAbsenceStreaks: Map<number, number>

	// consecutive teams polls in which a polled squad had no match in currTeams (keyed by team-squadId:creator).
	// Once a streak reaches UNKNOWN_SQUAD_SYNTHESIS_THRESHOLD we assume the SQUAD_CREATED log was missed and
	// synthesize the event from poll data instead of blocking team updates until the next resync. Self-pruning.
	unknownSquadStreaks: Map<string, number>

	// the roster changes log and rcon events made since the last poll was requested (see reconcileTeamsUpdate)
	rosterChangesAwaitingPoll: RosterChanges

	// The roster that the events persisted so far build, which is what a replay of the feed holds at this point.
	// currTeams is not: a poll's reconcile computes all of its events before applying any of them. See createEvent.
	persistedTeams: SM.LiveTeams
	// The players a replay of the persisted events counts as having taken part in the match (its recentPlayers).
	persistedRecentPlayerIds: Set<SM.PlayerId>
	// the match persistedTeams belongs to, null before anything was persisted or seeded (see seedPersisted)
	persistedMatchId: number | null
	// the logger the persisted roster's mutations report to
	persistedLog: CS.Log

	// Until when a player's recorded clan tag outlasts a poll that reports them without it (see
	// SM.PlayerIds.lacksKnownTag). Set as a player enters the roster, which is when the tag has yet to load.
	tagHolds: Map<SM.PlayerId, number>

	// players RCON currently reports without a team (still loading / unassigned). currTeams stays teamed-only, so
	// these aren't in it yet. When one later appears teamed we recognize it as a backfill of a player we were
	// already aware of (PLAYER_RECONCILED) rather than a fresh arrival (PLAYER_CONNECTED). Rebuilt every poll.
	unassignedPlayers: Set<SM.PlayerId>

	// vehicle and deployable health and crews, for working out what was destroyed (see destruction.models.ts)
	destruction: DSTR.State

	// ticket polls and logged losses, for confirming FOB radio destructions (see ticket-ledger.models.ts)
	ticketLedger: TLG.State

	// the seat each player sits in, for PLAYER_VEHICLE_CHANGED (see vehicle-seats.models.ts)
	vehicleSeats: VS.State

	// the tickets the last TICKETS_CHANGED reported, so a poll only emits one when they move
	lastTickets: { matchId: number; tickets: SM.Tickets } | null

	// the join queues the last QUEUE_CHANGED reported, so a poll only emits one when they move
	lastQueue: { matchId: number; queue: SM.JoinQueue } | null

	// the polledAt of the newest teams update this pipeline has processed
	teamsPolledThrough: number | null

	counters: {
		squadId: Generator<number, never, unknown>
		pendingEventId: Generator<number, never, unknown>
	}
	log: CS.Logger
	hooks: {
		// replacedLayerId is the next layer the server last reported, when the server loaded a different one instead
		onNewGameDuringRoll: (
			newLayerId: L.LayerId,
			time: number,
			replacedLayerId: L.LayerId | null,
		) => Promise<{ match: MH.MatchDetails; nextLayerId: L.LayerId | null }>
		onNewGameDuringSync: (newLayerId: L.LayerId, time: number) => Promise<{ match: MH.MatchDetails; isNewMatch: boolean }>
		fetchLayersStatus: () => Promise<SM.LayersStatus | null>
		// the name each player was last recorded under, for those an earlier join log gave a tagless name
		fetchRecordedNames: (players: SM.PlayerId[]) => Promise<Map<SM.PlayerId, RecordedName>>
		// whether to leave destroyed vehicles and deployables unrecorded on a training layer, read per event so a
		// settings change applies straight away
		skipDestroyedOnTrainingLayers: () => boolean
		// Persists the event and returns it with the id the insert allocated. Every event this module emits goes
		// through here first, so an event is written before our own state sees it and committed before any consumer
		// does, and ids are handed out in emission order.
		createEvent: (event: SE.NewEvent) => Promise<SE.Event>
	}

	// if we receive a non-log event and we haven't received a log event in this amount of time since the time of the received event, we can assume that there are no log events older than this time that we have yet to receive
	minSafeLeadTimeForOtherEventsSinceLog: number

	// retunes minSafeLeadTimeForOtherEventsSinceLog from measured log lag (see LogLagTuner)
	logLagTuner: LogLagTuner.State | null

	debug__ticketOutcome?: { team1: number; team2: number }
}

type StateWithCurrentMatchAndPlayers = State & {
	currentMatch: { historyEntryId: number; layerId: L.LayerId }
	currTeams: SM.LiveTeams
}

type PendingEvent = State['eventBufs'][keyof State['eventBufs']][number]

export const TeamModifyingEventTypes = z.enum([
	'NEW_GAME',
	'ROSTER_SYNCED',
	'PLAYER_CONNECTED',
	'PLAYER_RECONCILED',
	'PLAYER_DISCONNECTED',
	'PLAYER_CHANGED_TEAM',
] satisfies SE.Event['type'][])

export function init(opts: {
	currentMatch: State['currentMatch']
	hooks: State['hooks']
	counters: Omit<State['counters'], 'pendingEventId'>
	log: State['log']
	minSafeLogLeadTimeForOtherEvents?: State['minSafeLeadTimeForOtherEventsSinceLog']
}): State {
	const staticLead = opts.minSafeLogLeadTimeForOtherEvents ?? Infinity
	return {
		lastKnownLogEventTime: null,
		admins: new Set(),
		currTeams: null,
		pollAbsenceStreaks: new Map(),
		squadAbsenceStreaks: new Map(),
		unknownSquadStreaks: new Map(),
		rosterChangesAwaitingPoll: initRosterChanges(),
		persistedTeams: { players: new Map(), squads: new Map() },
		persistedRecentPlayerIds: new Set(),
		persistedMatchId: null,
		persistedLog: { log: opts.log, ...CS.init() },
		unassignedPlayers: new Set(),
		tagHolds: new Map(),
		destruction: DSTR.init(),
		ticketLedger: TLG.init(),
		vehicleSeats: VS.init(),
		lastTickets: null,
		lastQueue: null,
		teamsPolledThrough: null,
		nonSyncedSince: null,
		expectedNewLayer: null,
		eventBufs: {
			rconEmittedEvents: [],
			logEvents: [],
			lifecycleEvents: [],
			teamsUpdates: [],
		},
		attributions: [],
		forcedTeamChanges: new Map(),
		lastWounds: new Map(),
		expectations: [],
		nextLayerId: null,
		currentMatch: opts.currentMatch,
		syncState: { type: 'desynced' },
		counters: { ...opts.counters, pendingEventId: Gen.counter() },
		log: opts.log,
		hooks: opts.hooks,
		isFirstConnection: null,
		minSafeLeadTimeForOtherEventsSinceLog: staticLead,
		logLagTuner: LogLagTuner.init(staticLead),
	}
}

export function pushAttribution(state: State, attribution: Omit<Attribution, 'time'>) {
	state.attributions.push({ ...attribution, time: Date.now() })
}

// for a set-next the server refused, whose attribution was pushed before the command was sent
export function withdrawAttribution(state: State, itemId: string, layerId: L.LayerId) {
	const index = state.attributions.findIndex((a) => a.itemId === itemId && a.layerId === layerId)
	if (index !== -1) state.attributions.splice(index, 1)
}

export function pushExpectation(state: State, expectation: EventExpectation) {
	state.expectations.push(expectation)
}

// arm an expectation that the next matching server event should be attributed to `source`
export function armExpectation(state: State, match: ExpectationMatch, source: ArmedActionSource, ttlMs?: number) {
	state.expectations.push({ match, source, expiresAt: Date.now() + (ttlMs ?? DEFAULT_EXPECTATION_TTL_MS) })
}

// convenience wrapper for the warn case (matches on message text too, since a warnAll fans out many warns)
export function expectWarn(state: State, opts: { playerId: SM.PlayerId; reason?: string; source: ArmedActionSource; ttlMs?: number }) {
	armExpectation(state, { type: 'PLAYER_WARNED', playerId: opts.playerId, reason: opts.reason }, opts.source, opts.ttlMs)
}

function expectationMatches(state: State, match: ExpectationMatch, event: SE.NewEvent): boolean {
	switch (match.type) {
		case 'PLAYER_WARNED':
			// warns have no organic equivalent (players don't warn each other), so match on player + message text
			return (
				event.type === 'PLAYER_WARNED' &&
				event.source?.type === 'rcon' &&
				event.player === match.playerId &&
				(match.reason === undefined || match.reason === event.reason)
			)
		case 'PLAYER_KICKED':
			// kicks never carry a native source either; match on player alone
			return event.type === 'PLAYER_KICKED' && event.player === match.playerId
		case 'PLAYER_LEFT_SQUAD':
			// squad-leaves / team-changes happen organically too (inferred from team polling, source undefined). only
			// attribute an event the game already marked admin-caused -- i.e. upgrade its native source, never stamp
			// an organic one. See eventIsAdminCaused.
			return event.type === 'PLAYER_LEFT_SQUAD' && event.player === match.playerId && eventIsAdminCaused(event)
		case 'PLAYER_CHANGED_TEAM':
			return event.type === 'PLAYER_CHANGED_TEAM' && event.player === match.playerId && eventIsAdminCaused(event)
		case 'SQUAD_DISBANDED': {
			if (event.type !== 'SQUAD_DISBANDED' || !eventIsAdminCaused(event)) return false
			// the emitted event only carries the unique squad id; resolve it back to the in-game (teamId, squadId).
			// applyExpectations runs before applyEventTeamMutations so the squad is still in currTeams here.
			const squad = state.currTeams?.squads.get(event.uniqueId)
			return !!squad && squad.teamId === match.teamId && squad.squadId === match.squadId
		}
		case 'SQUAD_RENAMED': {
			// renames only ever come from an admin command (no organic path, no native source), so no gate
			if (event.type !== 'SQUAD_RENAMED') return false
			const squad = state.currTeams?.squads.get(event.uniqueId)
			return !!squad && squad.teamId === match.teamId && squad.squadId === match.squadId
		}
		case 'ROUND_ENDED':
			// SLM's end-match reaches the game over rcon like any other tool's, so the log can only report it as
			// `rcon`; a round that ended on its own carries no action at all, and one an in-game admin ended names them
			return event.type === 'ROUND_ENDED' && event.action?.type === 'AdminEndMatch' && event.action.source.type === 'rcon'
		case 'ADMIN_BROADCAST':
			// same reasoning: SLM's broadcasts are indistinguishable from any other tool's in the log, and one an
			// in-game admin sent names them, so only an rcon-sourced broadcast is a candidate
			// the log drops a broadcast's trailing newline, which the vote announcements end with
			return event.type === 'ADMIN_BROADCAST' && event.source?.type === 'rcon' && event.message.trim() === match.message.trim()
	}
}

// true when the game attributed this event to an admin action (it already carries a source), as opposed to an
// organic change inferred from team polling (source undefined). Guards against a stale/racing expectation stamping
// an organic squad-leave / team-change / disband. See the source assignments in the ADMIN_* handlers + reconcileTeamsUpdate.
function eventIsAdminCaused(event: SE.NewEvent): boolean {
	return (event as { source?: ActionSource }).source !== undefined
}

// stamps an emitted event with a matching armed expectation's source (consume-once). mutates the event in place.
// runs before applyEventTeamMutations so SQUAD_DISBANDED can still resolve its squad in currTeams.
function applyExpectations(state: State, event: SE.NewEvent) {
	const idx = state.expectations.findIndex((exp) => expectationMatches(state, exp.match, event))
	if (idx === -1) return
	const source = state.expectations[idx].source
	// a round end's actor belongs to the action inside it, not to the round ending
	if (event.type === 'ROUND_ENDED' && event.action) event.action.source = source
	else (event as { source?: ActionSource }).source = source
	state.expectations.splice(idx, 1)
}

// Every event buffer is kept sorted by time, with ties in arrival order, so process() can merge them.
// Events almost always arrive in order, so the scan from the end stops at the first comparison.
function pushSorted<T extends { time: number }>(buf: T[], event: T) {
	let i = buf.length
	while (i > 0 && buf[i - 1].time > event.time) i--
	if (i === buf.length) buf.push(event)
	else buf.splice(i, 0, event)
}

export function onRconConnected(state: State, time: number, nextLayerId: L.LayerId | null, currentLayerId: L.LayerId) {
	pushSorted(state.eventBufs.lifecycleEvents, {
		type: 'RCON_CONNECTED',
		time,
		id: Gen.next(state.counters.pendingEventId),
		currentLayerId,
		nextLayerId,
	})
}

export function onLogEvent(state: State, event: SM.LogEvents.ParsedEvent) {
	const lastEvent = state.eventBufs.logEvents.at(-1)
	if (!!lastEvent && lastEvent.time > event.time) {
		throw new Error(`Log event with time ${event.time} is older than last event time ${lastEvent.time}`)
	}
	state.eventBufs.logEvents.push({ ...event, id: Gen.next(state.counters.pendingEventId) })
}

export function onRconDisconnected(state: State, time: number) {
	pushSorted(state.eventBufs.lifecycleEvents, { type: 'RCON_DISCONNECTED', time, id: Gen.next(state.counters.pendingEventId) })
}

export function onRconEvent(state: State, event: SM.RconEvents.Event) {
	pushSorted(state.eventBufs.rconEmittedEvents, { ...event, id: Gen.next(state.counters.pendingEventId) })
}

// `polledAt` (ListPlayers issue time) defaults to `time` (receive time) for callers that don't distinguish the
// two -- collapsing them just reverts to receive-time boundary gating, the pre-fix behavior. Production always
// passes a distinct polledAt so an in-flight-across-a-roll response is gated correctly; see TeamsUpdateEvent.
export function onTeamsPolled(
	state: State,
	teams: SM.Teams,
	time: number,
	polledAt: number = time,
	tickets: SM.Tickets | null = null,
	queue: SM.JoinQueue | null = null,
) {
	const lastEvent = state.eventBufs.teamsUpdates.at(-1)
	if (!!lastEvent && lastEvent.time > time) {
		throw new Error(`Teams polled with time ${time} is older than last event time ${lastEvent.time}`)
	}
	state.eventBufs.teamsUpdates.push({
		type: 'TEAMS_UPDATE',
		id: Gen.next(state.counters.pendingEventId),
		teams,
		tickets,
		queue,
		time,
		polledAt,
	})
}

// Builds an event: stamps expectation attribution, then persists it to get its id. Called at the point each
// event is constructed, so everything from there on already carries the real (db-allocated) id.
//
// The attribution stamp belongs here rather than in the caller: `source` is part of the persisted event (and of
// its appEventId column), so stamping after the insert would silently drop it. It also has to precede
// applyEventTeamMutations -- SQUAD_DISBANDED resolves its squad out of currTeams, so the squad has to still be in
// there.
//
// An event that conflicts with the roster the events persisted before it built (see rosterConflict) would be a NOOP in
// every replay, so it is refused here, and neither roster applies it. A kick, ban, chat message or squad creation
// whose player has not taken part in the match carries them as `seen`, taken from `ids`, the player as the event's
// log line names them. Returns the persisted event, or null when it was refused.
async function createEvent(state: State, event: SE.NewEvent, ids?: SM.PlayerIds.Schema): Promise<SE.Event | null> {
	const named = ids && SM.PlayerIds.getPlayerId(ids)
	if (named && named === seeablePlayer(event) && !state.persistedRecentPlayerIds.has(named) && !state.persistedTeams.players.has(named)) {
		event = { ...event, seen: { ids: ids!, isAdmin: state.admins.has(named), adminGroups: [], discordRoles: [] } } as SE.NewEvent
	}
	const conflict = rosterConflict(state.persistedTeams, state.persistedRecentPlayerIds, event)
	if (conflict) {
		state.log.warn('refused to persist %s: %s %s', event.type, conflict, JSON.stringify(event))
		return null
	}
	applyExpectations(state, event)
	const created = await state.hooks.createEvent(event)
	persistEvent(state, created)
	return created
}

// Folds a persisted event into the roster a replay of its match holds. A replay of a stored match starts at its
// NEW_GAME with the roster that carries, or with nothing on a legacy match, so whatever the last match left is dropped
// there too, and the server accepts no event a replay of the new match would not.
function persistEvent(state: State, event: SE.Event) {
	if (event.type === 'NEW_GAME') {
		const roster = SE.eventRoster(event)
		state.persistedTeams = roster ? SM.toLiveTeams(roster) : { players: new Map(), squads: new Map() }
	} else {
		applyEventTeamMutations(state.persistedLog, state.persistedTeams, event)
	}
	state.persistedMatchId = event.matchId
	recordRecentPlayers(state, event)
}

// Rebuilds the persisted roster from a match's stored events, so a restarted SLM that rejoins the same match confirms
// its roster against the one a replay of the match holds.
export function seedPersisted(state: State, events: SE.Event[]) {
	const matchId = events.at(-1)?.matchId
	if (matchId === undefined) return
	state.persistedTeams = { players: new Map(), squads: new Map() }
	state.persistedRecentPlayerIds = new Set()
	for (const event of events) {
		if (event.matchId === matchId) persistEvent(state, event)
	}
}

// the player a `seen` on `event` would record
function seeablePlayer(event: SE.NewEvent): SM.PlayerId | undefined {
	switch (event.type) {
		case 'PLAYER_KICKED':
		case 'PLAYER_BANNED':
		case 'CHAT_MESSAGE':
			return event.player
		case 'SQUAD_CREATED':
			return event.squad.creator
		default:
			return undefined
	}
}

// keeps persistedRecentPlayerIds what a replay's recentPlayers holds after `event`
function recordRecentPlayers(state: State, event: SE.Event) {
	const recent = state.persistedRecentPlayerIds
	switch (event.type) {
		case 'NEW_GAME':
			state.persistedRecentPlayerIds = new Set(state.persistedTeams.players.keys())
			break
		case 'RESET':
			for (const id of state.persistedTeams.players.keys()) recent.add(id)
			break
		case 'PLAYER_CONNECTED':
		case 'PLAYER_RECONCILED':
			recent.add(SM.PlayerIds.getPlayerId(event.player.ids))
			break
		case 'PLAYER_KICKED':
		case 'PLAYER_BANNED':
		case 'CHAT_MESSAGE':
			if (event.seen) recent.add(event.player)
			break
		case 'SQUAD_CREATED':
			if (event.seen) recent.add(event.squad.creator)
			break
		case 'MAP_SET':
		case 'INGAME_VOTE_STARTED':
		case 'RCON_CONNECTED':
		case 'RCON_DISCONNECTED':
		case 'ROSTER_SYNCED':
		case 'ROUND_ENDED':
		case 'PLAYER_DISCONNECTED':
		case 'ADMIN_BROADCAST':
		case 'POSSESSED_ADMIN_CAMERA':
		case 'UNPOSSESSED_ADMIN_CAMERA':
		case 'PLAYER_WARNED':
		case 'PLAYER_DIED':
		case 'PLAYER_WOUNDED':
		case 'PLAYER_REVIVED':
		case 'VEHICLE_DESTROYED':
		case 'VEHICLE_DAMAGED':
		case 'PLAYER_VEHICLE_CHANGED':
		case 'DEPLOYABLE_DESTROYED':
		case 'FOB_RADIO_DAMAGED':
		case 'PLAYER_DETAILS_CHANGED':
		case 'PLAYER_CHANGED_TEAM':
		case 'PLAYER_LEFT_SQUAD':
		case 'SQUAD_DISBANDED':
		case 'SQUAD_DETAILS_CHANGED':
		case 'SQUAD_RENAMED':
		case 'PLAYER_JOINED_SQUAD':
		case 'PLAYER_PROMOTED_TO_LEADER':
		case 'PLAYER_PROMOTED_TO_COMMANDER':
		case 'TEAMS_POLLED_UPDATE':
		case 'TICKETS_CHANGED':
		case 'QUEUE_CHANGED':
		case 'FLAG_CAPTURED':
		case 'FLAG_NEUTRALIZED':
		case 'FLAG_CAPTURE_INFERRED':
		case 'FOB_RADIO_LOST_INFERRED':
			break
		default:
			assertNever(event)
	}
}

/**
 * Why `event` cannot apply after the events before it, or null when it can. `teams` is the roster they built, and
 * `recent` holds every player who has taken part in the match. A player or squad the event acts on must be on the
 * roster, and the event must not contradict it, as a connect for a player already connected does. A player the event
 * only names, such as a kick's player or a death's attacker, must have taken part in the match, or be the event's
 * `seen`. The server refuses to persist such an event and the replay draws it as an inconsistent NOOP, so the two
 * hold one set of rules.
 *
 * A squad's creator and a broadcast's sender are not checked. Both are facts about something else, and either may
 * have left the server before it was seen.
 */
export function rosterConflict(teams: SM.LiveTeams, recent: { has(id: SM.PlayerId): boolean }, event: SE.NewEvent): string | null {
	const player = (role: string, id: SM.PlayerId | undefined) =>
		id === undefined || teams.players.has(id) ? null : `${role} ${id} is not on the roster`
	const named = (role: string, id: SM.PlayerId | undefined) =>
		id === undefined || teams.players.has(id) || recent.has(id) ? null : `${role} ${id} has not taken part in the match`
	const squad = (uniqueId: number) => (teams.squads.has(uniqueId) ? null : `squad ${uniqueId} is not on the roster`)
	switch (event.type) {
		case 'PLAYER_CONNECTED': {
			const id = SM.PlayerIds.getPlayerId(event.player.ids)
			return teams.players.has(id) ? `player ${id} is already on the roster` : null
		}
		case 'PLAYER_DISCONNECTED':
		case 'PLAYER_DETAILS_CHANGED':
		case 'PLAYER_CHANGED_TEAM':
		case 'POSSESSED_ADMIN_CAMERA':
		case 'UNPOSSESSED_ADMIN_CAMERA':
		case 'PLAYER_VEHICLE_CHANGED':
			return player('player', event.player)
		case 'PLAYER_WARNED':
			return named('player', event.player)
		case 'PLAYER_BANNED':
		case 'PLAYER_KICKED':
		case 'CHAT_MESSAGE':
			return event.seen && SM.PlayerIds.getPlayerId(event.seen.ids) === event.player ? null : named('player', event.player)
		case 'SQUAD_DETAILS_CHANGED':
		case 'SQUAD_RENAMED':
		case 'SQUAD_DISBANDED':
			return squad(event.uniqueId)
		case 'PLAYER_LEFT_SQUAD':
		case 'PLAYER_PROMOTED_TO_COMMANDER':
			return player('player', event.player) ?? squad(event.uniqueId)
		case 'PLAYER_JOINED_SQUAD': {
			const missing = player('player', event.player) ?? squad(event.uniqueId)
			if (missing) return missing
			return SM.Squads.idsEqual(teams.players.get(event.player)!, teams.squads.get(event.uniqueId)!)
				? `player ${event.player} is already in squad ${event.uniqueId}`
				: null
		}
		case 'PLAYER_PROMOTED_TO_LEADER': {
			const missing = player('player', event.player) ?? squad(event.uniqueId)
			if (missing) return missing
			return SM.Squads.idsEqual(teams.players.get(event.player)!, teams.squads.get(event.uniqueId)!)
				? null
				: `player ${event.player} is not in squad ${event.uniqueId}`
		}
		case 'SQUAD_CREATED':
			return teams.squads.has(event.squad.uniqueId) ? `squad ${event.squad.uniqueId} is already on the roster` : null
		case 'PLAYER_DIED':
		case 'PLAYER_WOUNDED':
			return player('victim', event.victim) ?? named('attacker', event.attacker)
		case 'PLAYER_REVIVED':
			return player('reviver', event.reviver) ?? player('revived', event.revived)
		case 'VEHICLE_DAMAGED':
		case 'VEHICLE_DESTROYED':
		case 'DEPLOYABLE_DESTROYED':
		case 'FOB_RADIO_DAMAGED':
			return named('attacker', event.attacker)
		case 'MAP_SET':
		case 'INGAME_VOTE_STARTED':
		case 'NEW_GAME':
		case 'RESET':
		case 'RCON_CONNECTED':
		case 'RCON_DISCONNECTED':
		case 'ROSTER_SYNCED':
		case 'ROUND_ENDED':
		case 'PLAYER_RECONCILED':
		case 'ADMIN_BROADCAST':
		case 'TEAMS_POLLED_UPDATE':
		case 'TICKETS_CHANGED':
		case 'QUEUE_CHANGED':
		case 'FLAG_CAPTURED':
		case 'FLAG_NEUTRALIZED':
		case 'FLAG_CAPTURE_INFERRED':
		case 'FOB_RADIO_LOST_INFERRED':
			return null
		default:
			assertNever(event)
	}
}

// the events one process() call emits
type Pass = { ctx: CS.Log; events: SE.Event[] }

// Persists an event and folds it into `state` before returning, so the code after an emit sees the roster it produced.
// Every roster change outside a poll's reconcile goes through here, so it is recorded in rosterChangesAwaitingPoll.
async function emit(state: State, pass: Pass, newEvent: SE.NewEvent, ids?: SM.PlayerIds.Schema) {
	const event = await createEvent(state, newEvent, ids)
	if (!event) return
	applyEventToState(state, pass.ctx, event, state.rosterChangesAwaitingPoll)
	pass.events.push(event)
}

// Persists an event without folding it into `state`; the caller applies `out` once it has produced all of it.
async function emitUnapplied(state: State, out: SE.Event[], newEvent: SE.NewEvent) {
	const event = await createEvent(state, newEvent)
	if (event) out.push(event)
}

// Fold an emitted event into `state`: seed an empty roster if a roster-bearing event needs one, then apply team
// mutations. Runs once the event is already on disk.
function applyEventToState(state: State, ctx: CS.Log, event: SE.Event, changes?: RosterChanges) {
	if (SE.eventRoster(event) && !state.currTeams) {
		state.currTeams = { players: new Map(), squads: new Map() }
	}
	if (state.currTeams) {
		applyEventTeamMutations(ctx, state.currTeams, event, changes)
	}
}

// Watchdog recovery: re-establish sync from RCON's current layer when the log-driven roll/sync got wedged. Mirrors
// the RCON_CONNECTED sync-begin (resolve the match, enter 'syncing', emit an empty NEW_GAME for a new match) so the
// next teams poll resyncs the roster.
async function forceResync(state: State, pass: Pass, time: number): Promise<void> {
	const layersStatus = await state.hooks.fetchLayersStatus()
	if (!layersStatus) {
		state.log.warn('sync watchdog fired but fetchLayersStatus returned null; cannot force resync')
		return
	}
	const currentLayerId = layersStatus.currentLayer.id
	const { match, isNewMatch } = await state.hooks.onNewGameDuringSync(currentLayerId, time)
	state.log.warn('sync watchdog: forcing resync (stuck non-synced); layer=%s isNewMatch=%s', currentLayerId, isNewMatch)
	state.currentMatch = { historyEntryId: match.historyEntryId, layerId: match.layerId }
	state.syncState = { type: 'syncing', isNewMatch, boundaryTime: time }
	if (isNewMatch) {
		await emit(state, pass, {
			type: 'NEW_GAME',
			layerId: state.currentMatch.layerId,
			matchId: state.currentMatch.historyEntryId,
			source: 'new-game-detected',
			time,
			state: { players: [], squads: [] },
		})
	}
}

// Processes every buffered event that is ready, in time order, and returns the events it emitted. On a tie, log
// events go first, then lifecycle, rcon and teams events.
export async function process(state: State, time: number): Promise<SE.Event[]> {
	const pass: Pass = { ctx: { log: state.log, ...CS.init() }, events: [] }
	// GC expectations whose event never landed (matched ones are consumed on match, so this only drops stale arms)
	state.expectations = state.expectations.filter((e) => e.expiresAt >= time)
	// same for attributions: a set-next whose MAP_SET never came back would otherwise sit here forever, and a later
	// set of that same layer would wrongly inherit it
	state.attributions = state.attributions.filter((a) => time - a.time <= ATTRIBUTION_TTL_MS)

	// Roll/sync watchdog. While non-synced every event but a MAP_SET is dropped (see the synced gate), so a roll whose real-layer
	// NEW_GAME log never arrived would wedge us in 'rolling' indefinitely. If we've been mid-sync past the timeout,
	// force a resync from RCON's current layer; the next poll then resyncs the roster.
	if (state.syncState.type === 'syncing' || state.syncState.type === 'rolling') {
		state.nonSyncedSince ??= time
		if (time - state.nonSyncedSince >= SYNC_WATCHDOG_TIMEOUT_MS) {
			state.nonSyncedSince = time // reset the clock so a failed resync retries after another full timeout, not every poll
			await forceResync(state, pass, time)
		}
	} else {
		state.nonSyncedSince = null
	}

	const bufs = state.eventBufs
	// rcon and teams events wait for a log line to order them against. Until the first one arrives they would pile up
	// without bound, and any older than the stale cutoff would be dropped on processing anyway.
	if (state.lastKnownLogEventTime === null) {
		bufs.rconEmittedEvents = bufs.rconEmittedEvents.filter((e) => !isStale(e, time))
		bufs.teamsUpdates = bufs.teamsUpdates.filter((e) => !isStale(e, time))
	}

	const logEvents = bufs.logEvents
	const lastLogEvent = logEvents.at(-1)
	if (lastLogEvent && (state.lastKnownLogEventTime === null || lastLogEvent.time > state.lastKnownLogEventTime)) {
		state.lastKnownLogEventTime = lastLogEvent.time
	}

	// An rcon or teams event is ready once a log line at or after it has arrived, or once it has waited the min safe
	// lead time, at which point we assume no older log line is still in flight.
	const rconEvents = bufs.rconEmittedEvents
	const teamsUpdates = bufs.teamsUpdates
	let rconReady = 0
	let teamsReady = 0
	if (state.lastKnownLogEventTime !== null) {
		const readyUntil = Math.max(state.lastKnownLogEventTime, time - state.minSafeLeadTimeForOtherEventsSinceLog)
		while (rconReady < rconEvents.length && rconEvents[rconReady].time <= readyUntil) rconReady++
		while (teamsReady < teamsUpdates.length && teamsUpdates[teamsReady].time <= readyUntil) teamsReady++
	}

	const sources: (readonly PendingEvent[])[] = [logEvents, bufs.lifecycleEvents, rconEvents, teamsUpdates]
	const ends = [logEvents.length, bufs.lifecycleEvents.length, rconReady, teamsReady]
	const cursors = [0, 0, 0, 0]
	// every event taken here is processed, so the buffers only keep what is not ready yet
	bufs.logEvents = []
	bufs.lifecycleEvents = []
	if (rconReady > 0) bufs.rconEmittedEvents = rconEvents.slice(rconReady)
	if (teamsReady > 0) bufs.teamsUpdates = teamsUpdates.slice(teamsReady)

	while (true) {
		let next = -1
		for (let i = 0; i < sources.length; i++) {
			if (cursors[i] === ends[i]) continue
			if (next === -1 || sources[i][cursors[i]].time < sources[next][cursors[next]].time) next = i
		}
		if (next === -1) break
		const pendingEvent = sources[next][cursors[next]++]
		try {
			await processPendingEvent(state, pass, time, pendingEvent)
		} catch (err) {
			state.log.error(err, 'Error while processing event %s (%s)', pendingEvent.type, pendingEvent.id)
		}
	}
	if (teamsReady > 0) state.teamsPolledThrough = Math.max(state.teamsPolledThrough ?? 0, teamsUpdates[teamsReady - 1].polledAt)
	// a tick's lines are written together, so its last line is in once a later one is, or once the lead time has passed
	if (state.lastKnownLogEventTime !== null) {
		const closedBefore = Math.max(state.lastKnownLogEventTime, time - state.minSafeLeadTimeForOtherEventsSinceLog)
		await emitVehicleChanges(state, pass, VS.flush(state.vehicleSeats, null, closedBefore))
	}
	return pass.events
}

// What a destroyed event cost its team, as the ticket ledger counts it. Null for one that costs nothing.
function destructionLoss(event: SE.NewEvent): TLG.Loss | null {
	if (event.type === 'VEHICLE_DESTROYED') {
		const info = VEH.classIndex(L.StaticFactionunitConfigs, L.StaticLayerComponents).get(event.vehicle.className)
		return { time: event.time, teamId: event.teamId, tickets: info?.ticketValue ?? null }
	}
	if (event.type === 'DEPLOYABLE_DESTROYED') {
		const type = event.deployable.targetType
		// what these cost, if anything, is not known
		if (type === 'HAB' || type === 'EMPLACEMENT' || type === 'RADIO') return { time: event.time, teamId: event.teamId, tickets: null }
	}
	return null
}

// The player id and squad uniqueId -> event time of each roster change made since the last poll was requested, with
// the squad as it stood, so a squad that is gone since can still be recognised in a poll. Pruned once a poll requested
// after a change has been reconciled.
export type RosterChanges = {
	players: Map<SM.PlayerId, number>
	squads: Map<number, { time: number; squad: SM.UniqueSquad }>
	// player id -> log time of their disconnect, until a poll stops listing them or DISCONNECTED_LISTING_GRACE_MS
	// passes. The server keeps listing a player for a moment after their disconnect line, so a poll requested after
	// the line can still list them.
	departed: Map<SM.PlayerId, number>
}

// prod's server has listed a player up to ~5.2s, about one poll interval, after their disconnect line
export const DISCONNECTED_LISTING_GRACE_MS = 10_000

// Makes `playerId` the team's only commander, or leaves the team without one.
function setCommander(
	teams: SM.LiveTeams,
	teamId: SM.TeamId,
	playerId: SM.PlayerId | null,
	changes: RosterChanges | undefined,
	time: number,
) {
	for (const [id, p] of teams.players) {
		if (p.teamId !== teamId) continue
		const isCommander = id === playerId
		if ((p.isCommander ?? false) === isCommander) continue
		teams.players.set(id, { ...p, isCommander })
		changes?.players.set(id, time)
	}
}

export function initRosterChanges(): RosterChanges {
	return { players: new Map(), squads: new Map(), departed: new Map() }
}

function recordSquadChange(changes: RosterChanges | undefined, squad: SM.UniqueSquad | undefined, time: number) {
	if (changes && squad) changes.squads.set(squad.uniqueId, { time, squad })
}

// `changes`, when given, records which players and squads the event changed
export function applyEventTeamMutations(ctx: CS.Log, teams: SM.LiveTeams, event: SE.Event, changes?: RosterChanges) {
	const log = ctx.log
	switch (event.type) {
		case 'NEW_GAME':
		case 'RESET': {
			// A NEW_GAME's starting roster, and a legacy RESET, replace the roster wholesale. A legacy roster-less
			// NEW_GAME leaves it untouched for the RESET that followed it.
			const roster = SE.eventRoster(event)
			if (!roster) break
			if (changes) {
				changes.players.clear()
				changes.squads.clear()
				changes.departed.clear()
			}
			teams.players.clear()
			for (const player of roster.players) teams.players.set(SM.PlayerIds.getPlayerId(player.ids), player)
			teams.squads.clear()
			for (const squad of roster.squads) teams.squads.set(squad.uniqueId, squad)
			break
		}

		case 'SQUAD_CREATED': {
			if (teams.squads.has(event.squad.uniqueId)) {
				log.warn(`Squad %s already exists`, event.squad.uniqueId)
				break
			}
			const squad: SM.UniqueSquad = event.squad
			teams.squads.set(squad.uniqueId, squad)
			recordSquadChange(changes, squad, event.time)
			// a synthesized or resync event carries no creation-time membership info; the join/promote events
			// reconciled from the same poll establish it instead
			if (event.synthesized || event.resync) break
			// the squad is tracked even when the creator can't be resolved (they may have already left) -- refusing to
			// track it would deadlock poll reconciliation on the unknown squad. We just can't establish membership.
			const creator = teams.players.get(event.squad.creator)
			if (!creator) {
				log.warn(
					`Squad ${SM.Squads.printKey(squad)} "${event.squad.squadName}" created by unknown player ${SM.PlayerIds.prettyPrint(
						squad.creator,
					)}`,
				)
				break
			}
			if (creator.teamId !== squad.teamId) {
				log.warn(
					`Creator ${SM.PlayerIds.prettyPrint(creator.ids)} is not in the same team as the squad they created ${SM.Squads.printKey(squad)}`,
				)
				break
			}
			teams.players.set(event.squad.creator, { ...creator, isLeader: true, squadId: squad.squadId })
			changes?.players.set(event.squad.creator, event.time)
			break
		}

		case 'PLAYER_CHANGED_TEAM': {
			const player = teams.players.get(event.player)
			if (!player) {
				log.warn('Player not found for team change: %s', event.player)
				break
			}
			teams.players.set(event.player, { ...player, teamId: event.newTeamId, isCommander: false })
			changes?.players.set(event.player, event.time)
			break
		}

		case 'PLAYER_JOINED_SQUAD': {
			const player = teams.players.get(event.player)
			if (!player) {
				log.warn('Player not found for squad join: %s', event.player)
				break
			}
			const squad = teams.squads.get(event.uniqueId)
			if (!squad) {
				log.warn('Squad not found for squad join: %s', event.uniqueId)
				break
			}
			teams.players.set(event.player, { ...player, squadId: squad.squadId, isLeader: false })
			changes?.players.set(event.player, event.time)
			break
		}

		case 'PLAYER_LEFT_SQUAD': {
			const player = teams.players.get(event.player)
			if (!player) {
				log.warn('Player not found for squad leave: %s', event.player)
				break
			}
			teams.players.set(event.player, { ...player, squadId: null, isLeader: false, isCommander: false })
			changes?.players.set(event.player, event.time)
			break
		}

		case 'PLAYER_PROMOTED_TO_COMMANDER': {
			const promoted = teams.players.get(event.player)
			if (!promoted || promoted.teamId === null) {
				log.warn('Player not found on a team for commander promotion: %s', event.player)
				break
			}
			setCommander(teams, promoted.teamId, event.player, changes, event.time)
			break
		}

		case 'PLAYER_PROMOTED_TO_LEADER': {
			const promotedPlayer = teams.players.get(event.player)
			if (!promotedPlayer) {
				log.warn('Player not found for promotion: %s', event.player)
				break
			}
			if (!promotedPlayer.squadId) {
				log.warn('Player has no squad for promotion: %s', event.player)
				break
			}
			for (const [id, p] of teams.players) {
				if (!SM.Squads.idsEqual(p, promotedPlayer)) continue
				const isNewLeader = id === event.player
				if (p.isLeader === isNewLeader) continue
				teams.players.set(id, { ...p, isLeader: isNewLeader })
				changes?.players.set(id, event.time)
			}
			break
		}

		case 'SQUAD_DISBANDED': {
			const squad = teams.squads.get(event.uniqueId)
			if (!squad) {
				log.warn('Squad not found for disband: %s', event.uniqueId)
				break
			}
			teams.squads.delete(event.uniqueId)
			recordSquadChange(changes, squad, event.time)
			if (SM.isCommandSquad(squad)) setCommander(teams, squad.teamId, null, changes, event.time)
			// Members are dropped from the squad. A poll missing every squad disbands them all without a leave for
			// each member, and a member left holding the squad id would read as being in the next squad to take it.
			for (const [id, player] of teams.players) {
				if (!SM.Squads.idsEqual(player, squad)) continue
				teams.players.set(id, { ...player, squadId: null, isLeader: false, isCommander: false })
				changes?.players.set(id, event.time)
			}
			break
		}

		case 'PLAYER_DETAILS_CHANGED': {
			const player = teams.players.get(event.player)
			if (!player) {
				log.warn('Player not found for details change: %s', event.player)
				break
			}
			teams.players.set(event.player, {
				...player,
				...event.details,
				ids: { ...player.ids, username: event.newUsername ?? player.ids.username },
			})
			changes?.players.set(event.player, event.time)
			break
		}

		case 'SQUAD_DETAILS_CHANGED': {
			const squad = teams.squads.get(event.uniqueId)
			if (!squad) {
				log.warn('Squad not found for details change: %s', event.uniqueId)
				break
			}
			teams.squads.set(event.uniqueId, { ...squad, ...event.details })
			recordSquadChange(changes, teams.squads.get(event.uniqueId), event.time)
			break
		}

		case 'SQUAD_RENAMED': {
			const squad = teams.squads.get(event.uniqueId)
			if (!squad) {
				log.warn('Squad not found for rename: %s', event.uniqueId)
				break
			}
			teams.squads.set(event.uniqueId, { ...squad, squadName: event.newSquadName })
			recordSquadChange(changes, teams.squads.get(event.uniqueId), event.time)
			if (SM.isCommandSquad({ squadName: event.oldSquadName }) && !SM.isCommandSquad({ squadName: event.newSquadName })) {
				setCommander(teams, squad.teamId, null, changes, event.time)
			}
			break
		}

		case 'PLAYER_CONNECTED':
		// PLAYER_RECONCILED is a roster backfill (from the teams poll) and mutates the roster identically to a connect.
		case 'PLAYER_RECONCILED': {
			const playerId = SM.PlayerIds.getPlayerId(event.player.ids)
			if (event.type === 'PLAYER_CONNECTED' && teams.players.has(playerId)) {
				log.warn(`Player ${SM.PlayerIds.prettyPrint(event.player.ids)} ${event.type} but was already in the player list`)
			}
			teams.players.set(playerId, event.player)
			changes?.players.set(playerId, event.time)
			changes?.departed.delete(playerId)
			break
		}

		case 'PLAYER_DISCONNECTED': {
			if (!teams.players.delete(event.player)) {
				log.warn(`Player ${SM.PlayerIds.prettyPrint(event.player)} disconnected but was not found in the player list`)
			}
			changes?.players.set(event.player, event.time)
			changes?.departed.set(event.player, event.time)
			break
		}
	}
}

const STALE_EVENT_MS = 45_000

// A role is named after its faction (`TLF_Rifleman_01`), so the joining player's first role places them on the side
// fielding that faction. Undefined for a mirror layer, and logged when the role belongs to someone else or names
// neither faction.
function teamFromDeployRole(
	state: State,
	join: SM.LogEvents.PlayerJoinSucceeded,
	restart: SM.LogEvents.PlayerRestarted | undefined,
): SM.TeamId | undefined {
	if (!restart || state.currentMatch === 'PENDING') return
	if (restart.playerController !== join.player.usernameNoTag) {
		state.log.warn(
			'Connect for %s has no team line, and its RestartPlayer names %s instead',
			join.player.usernameNoTag,
			restart.playerController,
		)
		return
	}
	const factionId = restart.deployRole.split('_', 1)[0]
	const layer = L.toLayer(state.currentMatch.layerId)
	if (layer.Faction_1 === layer.Faction_2) return
	if (layer.Faction_1 === factionId) return 1
	if (layer.Faction_2 === factionId) return 2
	state.log.warn(
		'Connect for %s has no team line, and its deploy role %s names neither faction of %s (%s, %s)',
		join.player.usernameNoTag,
		restart.deployRole,
		state.currentMatch.layerId,
		layer.Faction_1,
		layer.Faction_2,
	)
}

function isStale(event: { time: number }, time: number) {
	return event.time < time - STALE_EVENT_MS
}

// A MAP_SET needs no roster, so it is taken up as soon as the match it belongs to is known: once a roll has resolved
// the new match, and once a reconnect has. Waiting for the roster would drop a next layer set in that window. While
// desynced it is dropped, and the RCON_CONNECTED that ends the outage reports the server's next layer instead.
async function processMapSet(state: State, pass: Pass, pendingEvent: Extract<PendingEvent, { type: 'MAP_SET' }>, matchId: number) {
	let layer = L.parseRawLayerText(`${pendingEvent.nextLayer} ${pendingEvent.nextFactions ?? ''}`.trim())
	if (!layer || !L.isKnownLayer(layer)) {
		const layersStatus = await state.hooks.fetchLayersStatus()
		if (!layersStatus || !layersStatus.nextLayer) {
			state.log.error(`Unable to resolve layer on MAP_SET`)
			return
		}
		layer = layersStatus.nextLayer
	}
	let source: SE.MapSet['source'] = pendingEvent.source
	state.nextLayerId = layer.id
	// match on the layer, not on position: a set-next whose MAP_SET never landed (or landed before its own
	// attribution did) leaves an attribution behind, and taking that one here would consume it AND leave this
	// event unattributed -- which is what made a stale attribution poison the next map set
	const attributionIndex = state.attributions.findIndex(
		(a) => a.type === 'MAP_SET_ATTRIBUTION' && L.areLayersCompatible(a.layerId, layer.id),
	)
	if (attributionIndex !== -1) {
		const attribution = state.attributions[attributionIndex]
		source = attribution.appEventId ? { type: 'event', id: attribution.appEventId } : { type: 'layer-queue', itemId: attribution.itemId }
		state.attributions.splice(attributionIndex, 1)
	}
	await emit(state, pass, {
		type: 'MAP_SET',
		matchId,
		time: pendingEvent.time,
		layerId: layer.id,
		source,
	})
}

async function processPendingEvent(state: State, pass: Pass, time: number, pendingEvent: PendingEvent): Promise<void> {
	const log = state.log

	if (pendingEvent.type !== 'UNKNOWN') {
		log.debug('Attempting to process raw event %s (%s)', pendingEvent.type, pendingEvent.id)
	}

	if (isStale(pendingEvent, time)) {
		state.log.warn('Skipping event %s (%s) as it is stale (%s)', pendingEvent.type, pendingEvent.id, pendingEvent.time)
		return
	}

	if (pendingEvent.type === 'RCON_CONNECTED' && state.syncState.type !== 'rolling') {
		const { match, isNewMatch } = await state.hooks.onNewGameDuringSync(pendingEvent.currentLayerId, pendingEvent.time)
		state.syncState = { type: 'syncing', isNewMatch, boundaryTime: pendingEvent.time }
		state.currentMatch = {
			historyEntryId: match.historyEntryId,
			layerId: match.layerId,
		}

		state.isFirstConnection = state.isFirstConnection === null
		await emit(state, pass, {
			type: 'RCON_CONNECTED',
			matchId: state.currentMatch.historyEntryId,
			time: pendingEvent.time,
			reconnected: !state.isFirstConnection,
		})

		if (
			pendingEvent.nextLayerId !== null &&
			(state.nextLayerId === null || !L.layersEqual(state.nextLayerId, pendingEvent.nextLayerId))
		) {
			state.nextLayerId = pendingEvent.nextLayerId
			// nobody set this layer as far as SLM is concerned -- it is what the server already had when we connected
			await emit(state, pass, {
				type: 'MAP_SET',
				layerId: state.nextLayerId,
				matchId: state.currentMatch.historyEntryId,
				time: Date.now(),
				source: { type: 'observed' },
			})
		}

		// A genuinely new match starts from an empty roster, since SLM did not follow the server into it; the first
		// post-boundary poll connects everyone as resync events. A same-match reconnect emits no NEW_GAME, and its
		// first poll is confirmed against the roster persisted for the match.
		if (isNewMatch) {
			await emit(state, pass, {
				type: 'NEW_GAME',
				layerId: state.currentMatch.layerId,
				matchId: state.currentMatch.historyEntryId,
				source: state.isFirstConnection ? 'slm-started' : 'rcon-reconnected',
				time: pendingEvent.time,
				state: { players: [], squads: [] },
			})
		}
	}

	if (pendingEvent.type === 'RCON_DISCONNECTED') {
		if (state.syncState.type !== 'rolling') {
			state.syncState = { type: 'desynced' }
		}
		state.currTeams = null
		// team state is gone; any pending forced-team-change attribution can no longer be matched to a poll
		state.forcedTeamChanges.clear()
		state.lastWounds.clear()
		state.pollAbsenceStreaks.clear()
		state.squadAbsenceStreaks.clear()
		state.unknownSquadStreaks.clear()
		state.rosterChangesAwaitingPoll = initRosterChanges()
		state.unassignedPlayers.clear()
		state.tagHolds.clear()
		if (state.currentMatch !== 'PENDING') {
			await emit(state, pass, {
				type: 'RCON_DISCONNECTED',
				time: pendingEvent.time,
				matchId: state.currentMatch.historyEntryId,
			})
		}
	}

	outerIf: if (pendingEvent.type === 'TEAMS_UPDATE' && state.syncState.type === 'syncing') {
		if (state.currentMatch === 'PENDING') throw new Error('Unexpected missing current match')
		// Discard polls captured before the boundary (a previous match / pre-connect snapshot). Gated on receive
		// time, not polledAt: unlike a roll, a sync boundary isn't straddled by an in-flight poll on the same
		// connection -- initial sync has no prior roster (currTeams is null) and a reconnect drops the socket, so any
		// pre-disconnect response fails rather than arriving late. Using polledAt here would only risk discarding the
		// first genuine post-connect poll (its request can be issued a hair before boundaryTime) and stalling sync.
		if (pendingEvent.time < state.syncState.boundaryTime) break outerIf
		if (isTransitionalPoll(pendingEvent)) break outerIf
		if (!state.syncState.isNewMatch && state.persistedMatchId !== state.currentMatch.historyEntryId) {
			// the persisted roster belongs to another match, so a replay of this one would disagree with what follows
			log.error('resyncing match %d against a roster persisted for match %s', state.currentMatch.historyEntryId, state.persistedMatchId)
		}
		await resyncRoster(state, pass, pendingEvent, state.isFirstConnection ? 'slm-started' : 'rcon-reconnected')
	}

	outerIf: if (
		pendingEvent.type === 'TEAMS_UPDATE' &&
		state.syncState.type === 'rolling' &&
		!!state.syncState.newGameEvent &&
		// polledAt (issue time), not receive time: the roll completes only on a poll definitely issued after the
		// destination NEW_GAME, so a response that was in flight across the roll (pre-roll roster, received after the
		// boundary) can't complete it. It falls through to the non-synced drop below; the next poll finishes the roll.
		state.syncState.newGameEvent.time < pendingEvent.polledAt &&
		state.currentMatch !== 'PENDING'
	) {
		if (isTransitionalPoll(pendingEvent)) break outerIf
		await resyncRoster(state, pass, pendingEvent, 'server-roll')
	}

	if (pendingEvent.type === 'NEW_GAME') {
		if (pendingEvent.layerClassname === 'TransitionMap') {
			state.syncState = { type: 'rolling' }
			// Keep the prior roster as a stale fallback through the roll instead of nulling it. syncState==='rolling'
			// is the staleness marker, and the post-roll NEW_GAME snapshot replaces it wholesale once sync completes.
			// This preserves attribution lookups (getCurrTeams) across the loading screen and avoids a total blackout
			// if the roll never completes. The absence streaks and unassigned set belong to the outgoing roster, reset them.
			state.pollAbsenceStreaks.clear()
			state.squadAbsenceStreaks.clear()
			state.unknownSquadStreaks.clear()
			state.rosterChangesAwaitingPoll = initRosterChanges()
			state.unassignedPlayers.clear()
			state.expectedNewLayer = { layerId: state.nextLayerId }
			log.debug('Received TransitionMap NEW_GAME. syncState: rolling')
		} else {
			// Enter 'rolling' but do NOT commit `newGameEvent` yet. The rolling TEAMS_UPDATE branch keys off
			// `newGameEvent` (and only guards `currentMatch !== 'PENDING'`), so committing it before we've resolved
			// the new match would let the next poll complete the roll against the stale (previous) match.
			state.syncState = { type: 'rolling' }
			const expectedNewLayer = state.expectedNewLayer
			state.expectedNewLayer = null
			let newLayerId = expectedNewLayer?.layerId ?? null
			let replacedLayerId: L.LayerId | null = null
			if (!newLayerId || !L.layerMatchesIngameLayerClassname(newLayerId, pendingEvent.layerClassname)) {
				if (!expectedNewLayer) {
					log.info(
						`${pendingEvent.layerClassname} loaded without a TransitionMap, as on a server start. Resolving the layer over RCON`,
					)
				} else if (!newLayerId) {
					log.warn(`${pendingEvent.layerClassname} loaded while the next layer was unknown. Resolving the layer over RCON`)
				} else {
					log.error(`layerClassname mismatch: expected ${newLayerId}, got ${pendingEvent.layerClassname}`)
					replacedLayerId = newLayerId
				}
				const layersStatus = await state.hooks.fetchLayersStatus()
				if (!layersStatus) {
					// Couldn't resolve the new layer. Stay in plain 'rolling' (no newGameEvent) so the roll can't
					// complete against a stale match; the sync watchdog force-resyncs from RCON if this persists.
					log.warn('fetchLayersStatus returned null; staying in rolling for the watchdog to recover')
					return
				}
				log.debug({ layerId: layersStatus.currentLayer.id }, 'found new layer during roll')
				newLayerId = layersStatus.currentLayer.id
			}

			const { match, nextLayerId } = await state.hooks.onNewGameDuringRoll(newLayerId, pendingEvent.time, replacedLayerId)
			state.currentMatch = {
				historyEntryId: match.historyEntryId,
				layerId: match.layerId,
			}
			if (nextLayerId !== null) {
				// we don't emit a MAP_SET event here as we've assumd the caller has already handled this logic in onNewGameDuringRoll
				state.nextLayerId = nextLayerId
			}
			// Match resolved: now commit newGameEvent so the next post-boundary poll resyncs the roster.
			state.syncState = { type: 'rolling', newGameEvent: pendingEvent }

			// Emitted promptly at the real-layer log, with the players who stayed connected. The first teams poll
			// timestamped after this confirms the rest (see the rolling TEAMS_UPDATE branch).
			await emit(state, pass, {
				type: 'NEW_GAME',
				layerId: state.currentMatch.layerId,
				matchId: state.currentMatch.historyEntryId,
				source: 'server-roll',
				time: pendingEvent.time,
				state: rosterCarriedOver(state.persistedTeams),
			})
		}
	}

	if (pendingEvent.type === 'MAP_SET') {
		const matchKnown =
			state.syncState.type === 'synced' ||
			state.syncState.type === 'syncing' ||
			(state.syncState.type === 'rolling' && !!state.syncState.newGameEvent)
		if (matchKnown && state.currentMatch !== 'PENDING') {
			await processMapSet(state, pass, pendingEvent, state.currentMatch.historyEntryId)
		}
		return
	}

	if (state.syncState.type !== 'synced' || state.currentMatch === 'PENDING') {
		return
	}
	if (!state.currTeams) throw new Error('currTeams is null when synced')

	const base = {
		matchId: state.currentMatch.historyEntryId,
		time: pendingEvent.time,
	}

	VS.resetForMatch(state.vehicleSeats, base.matchId)
	if ('chainID' in pendingEvent && typeof pendingEvent.chainID === 'number') {
		await emitVehicleChanges(state, pass, VS.flush(state.vehicleSeats, pendingEvent))
	}
	DSTR.resetForMatch(state.destruction, base.matchId)
	resetTicketLedger(state, base.matchId)
	const bleedOuts = DSTR.radioBleedOuts(state.destruction, pendingEvent.time, L.StaticFobRadio)
	if (bleedOuts.length > 0) {
		const layer = L.toLayer(state.currentMatch.layerId)
		if (layer.Gamemode && TLG.GAMEMODES.includes(layer.Gamemode)) {
			for (const { time, ...destruction } of bleedOuts) {
				const teamId = DSTR.teamOfBlueprint(destruction.actor.className, [layer.Faction_1, layer.Faction_2])
				TLG.addCandidate(state.ticketLedger, { ...destruction, deadline: time, teamId })
			}
		}
	}

	switch (pendingEvent.type) {
		case 'INGAME_VOTE_CHAIN': {
			const started = pendingEvent.events.INGAME_VOTE_STARTED
			await emit(state, pass, {
				type: 'INGAME_VOTE_STARTED',
				...base,
				container: started.container,
				choices: pendingEvent.events.INGAME_VOTE_CHOICES?.choices ?? [],
			})
			break
		}

		case 'ROUND_ENDED_CHAIN': {
			DSTR.onRoundEnded(state.destruction)
			TLG.onRoundEnded(state.ticketLedger, base.time)
			let loser: SM.SquadOutcomeTeam | null
			let winner: SM.SquadOutcomeTeam | null

			if (state.debug__ticketOutcome) {
				let winnerId: SM.TeamId | null
				let loserId: SM.TeamId | null
				if (state.debug__ticketOutcome.team1 === state.debug__ticketOutcome.team2) {
					winnerId = null
					loserId = null
				} else {
					winnerId = state.debug__ticketOutcome.team1 - state.debug__ticketOutcome.team2 > 0 ? 1 : 2
					loserId = state.debug__ticketOutcome.team1 - state.debug__ticketOutcome.team2 < 0 ? 1 : 2
				}
				const partial = L.toLayer(state.currentMatch.layerId)
				const teams: SM.SquadOutcomeTeam[] = [
					{
						faction: partial.Faction_1!,
						unit: partial.Unit_1!,
						team: 1,
						tickets: state.debug__ticketOutcome.team1,
					},
					{
						faction: partial.Faction_2!,
						unit: partial.Unit_2!,
						team: 2,
						tickets: state.debug__ticketOutcome.team2,
					},
				]
				winner = teams.find((t) => t?.team && t.team === winnerId) ?? null
				loser = teams.find((t) => t?.team && t.team === loserId) ?? null
				delete state.debug__ticketOutcome
			} else if (!pendingEvent.events.ROUND_DECIDED_WINNER || pendingEvent.events.ROUND_DECIDED_WINNER.team === -1) {
				winner = null
				loser = null
			} else {
				winner = {
					faction: pendingEvent.events.ROUND_DECIDED_WINNER.faction,
					team: pendingEvent.events.ROUND_DECIDED_WINNER.team as SM.TeamId,
					tickets: pendingEvent.events.ROUND_DECIDED_WINNER.tickets,
					unit: pendingEvent.events.ROUND_DECIDED_WINNER.unit,
				}
				const loserEvent = pendingEvent.events.ROUND_DECIDED_LOSER
				loser = loserEvent
					? {
							faction: loserEvent.faction,
							team: loserEvent.team as SM.TeamId,
							tickets: loserEvent.tickets,
							unit: loserEvent.unit,
						}
					: null
			}
			let outcome: MH.MatchOutcome
			if (!winner) {
				outcome = {
					type: 'draw',
				}
			} else {
				const [team1, team2] = winner.team === 1 ? [winner, loser] : [loser, winner]
				outcome = {
					type: winner.team === 1 ? 'team1' : 'team2',
					team1Tickets: team1!.tickets,
					team2Tickets: team2!.tickets,
				}
			}

			log.info('got ROUND_ENDED_CHAIN %o', pendingEvent)
			let action: SE.RoundEnded['action']
			actionHandler: if (pendingEvent.events.LAYER_CHANGED) {
				const layerChanged = pendingEvent.events.LAYER_CHANGED
				let layer = L.parseRawLayerText(layerChanged.layer)
				if (!layer || !L.isKnownLayer(layer)) {
					const layersStatus = await state.hooks.fetchLayersStatus()
					if (!layersStatus || !layersStatus.nextLayer) {
						break actionHandler
					}
					layer = layersStatus.nextLayer
				}
				if (!layer) {
					log.error(`Failed to parse layer text: ${layerChanged.layer}`)
					break
				} else {
					action = {
						type: 'AdminChangeLayer',
						source: layerChanged.source,
						layerId: layer.id,
					}
					state.nextLayerId = layer.id
				}
			} else if (pendingEvent.events.ADMIN_ENDED_MATCH) {
				const endedMatch = pendingEvent.events.ADMIN_ENDED_MATCH
				action = {
					type: 'AdminEndMatch',
					source: endedMatch.source,
				}
			}

			const roundEnded: Types.DistributiveOmit<SE.RoundEnded, 'id'> = {
				type: 'ROUND_ENDED',
				outcome,
				action: action,
				...base,
			}

			await emit(state, pass, roundEnded)

			break
		}

		case 'PLAYER_KICKED_CHAIN': {
			const events = pendingEvent.events
			let player: SM.PlayerId
			let ids: SM.PlayerIds.Schema | undefined
			if (events.PLAYER_KICKED) {
				player = SM.PlayerIds.getPlayerId(events.PLAYER_KICKED.playerIds)
				ids = events.PLAYER_KICKED.playerIds
			} else {
				const held = SM.PlayerIds.findByDisplayName(
					[...state.currTeams.players.values()],
					(p) => p.ids,
					events.KICKING_PLAYER.playerIds.username,
				)
				if (!held) {
					// a player can be kicked mid-connect, before any roster holds them
					log.info('Kicked player not resolved in currTeams: "%s"', events.KICKING_PLAYER.playerIds.username)
					break
				}
				player = SM.PlayerIds.getPlayerId(held.ids)
			}
			await emit(
				state,
				pass,
				{
					...base,
					type: 'PLAYER_KICKED',
					player,
					reason: events.KICKING_PLAYER.reason,
				},
				ids,
			)
			break
		}

		// carryover from squadjs, no recent instances of this in current prod logs
		case 'PLAYER_BANNED': {
			await emit(
				state,
				pass,
				{
					...base,
					type: 'PLAYER_BANNED',
					player: SM.PlayerIds.getPlayerId(pendingEvent.playerIds),
					interval: pendingEvent.interval,
				},
				pendingEvent.playerIds,
			)
			break
		}

		case 'PLAYER_WARNED': {
			const player = SM.PlayerIds.findByDisplayName([...state.currTeams.players.values()], (p) => p.ids, pendingEvent.playerIds.username)
			if (!player) {
				// the server only acknowledges a warn to a connected player, so the roster is behind or holds two
				// players by that name
				log.warn('Warned player not resolved in currTeams: "%s"', pendingEvent.playerIds.username)
				break
			}
			await emit(state, pass, {
				...base,
				type: 'PLAYER_WARNED',
				reason: pendingEvent.reason,
				player: SM.PlayerIds.getPlayerId(player.ids),
				source: pendingEvent.source,
			})
			break
		}

		case 'POSSESSED_ADMIN_CAMERA': {
			await emit(state, pass, {
				...base,
				type: 'POSSESSED_ADMIN_CAMERA',
				player: SM.PlayerIds.getPlayerId(pendingEvent.playerIds),
			})
			break
		}

		case 'UNPOSSESSED_ADMIN_CAMERA': {
			await emit(state, pass, {
				...base,
				type: 'UNPOSSESSED_ADMIN_CAMERA',
				player: SM.PlayerIds.getPlayerId(pendingEvent.playerIds),
			})
			break
		}

		case 'PLAYER_CONNECTED_CHAIN': {
			const events = pendingEvent.events
			const player: SM.Player = {
				ids: {
					...events.PLAYER_CONNECTED.playerIds,
					...events.PLAYER_JOIN_SUCCEEDED.player,
					username: events.PLAYER_JOIN_SUCCEEDED.player.usernameNoTag,
				},
				teamId:
					events.PLAYER_ADDED_TO_TEAM?.teamId ?? teamFromDeployRole(state, events.PLAYER_JOIN_SUCCEEDED, events.PLAYER_RESTARTED) ?? 1,
				squadId: null,
				isLeader: false,
				isAdmin: state.admins.has(SM.PlayerIds.getPlayerId(events.PLAYER_CONNECTED.playerIds)),
				// the log stream carries no admin-list membership; the next RCON teams poll fills both this and isAdmin in
				adminGroups: [],
				role: 'unknown',
			}

			// A roster we already hold them in owns the join: this is the log catching up on something a snapshot
			// took in first, not a second arrival. Happens whenever the log stream is delayed past the poll that
			// carried them -- most visibly across a roll, where the resync connects everyone who connected during
			// the loading screen and the connect line can land after it.
			const held = state.currTeams.players.get(SM.PlayerIds.getPlayerId(player.ids))
			if (held) {
				log.debug('Dropping PLAYER_CONNECTED for %s: already in the roster', SM.PlayerIds.prettyPrint(player.ids))
				// the join log is the only source of usernameNoTag, so the held player may still lack it
				if (held.ids.usernameNoTag !== player.ids.usernameNoTag) {
					await emit(state, pass, {
						type: 'PLAYER_RECONCILED',
						...base,
						player: { ...held, ids: { ...held.ids, usernameNoTag: player.ids.usernameNoTag } },
					})
				}
				break
			}

			// The join log names the player without their tag, which loads later. The recorded name supplies it meanwhile,
			// and holdTags keeps the polls that still lack it from undoing that.
			const playerId = SM.PlayerIds.getPlayerId(player.ids)
			const recorded = (await fetchRecordedNames(state, [playerId])).get(playerId)
			if (recorded && SM.PlayerIds.lacksKnownTag(recorded, player.ids.username)) player.ids.username = recorded.username
			holdTags(state, [playerId], base.time)
			await emit(state, pass, {
				type: 'PLAYER_CONNECTED',
				...base,
				player: Obj.deepClone(player),
			})
			break
		}

		case 'SQUAD_CREATED': {
			const factionId = L.getFactionIdForFactionNameInexact(pendingEvent.teamName)
			if (!factionId) {
				log.error(
					`unable to resolve faction id for team name ${pendingEvent.teamName}; the squad will be synthesized from a teams poll`,
				)
				break
			}
			const layer = L.toLayer(state.currentMatch.layerId)

			let teamId: SM.TeamId
			if (layer.Faction_1 && layer.Faction_1 === factionId) {
				teamId = 1
			} else if (layer.Faction_2 && layer.Faction_2 === factionId) {
				teamId = 2
			} else {
				log.error(
					`unable to resolve team id for squad created with team name ${pendingEvent.teamName} (factionId=${factionId}); the squad will be synthesized from a teams poll`,
				)
				break
			}

			const squad: SM.UniqueSquad = {
				teamId,
				squadId: pendingEvent.squadId,
				creator: SM.PlayerIds.getPlayerId(pendingEvent.creatorIds),
				uniqueId: Gen.next(state.counters.squadId),
				squadName: pendingEvent.squadName,
				// will be updated later if incorrect
				locked: false,
			}

			const player = state.currTeams?.players.get(SM.PlayerIds.getPlayerId(pendingEvent.creatorIds))
			const existingSquad = SM.findSquadForPlayer(state.currTeams.squads, squad)
			if (existingSquad) {
				for (const player of state.currTeams.players.values()) {
					if (!SM.Squads.idsEqual(player, squad)) continue
					await emit(state, pass, {
						type: 'PLAYER_LEFT_SQUAD',
						player: SM.PlayerIds.getPlayerId(player.ids),
						uniqueId: existingSquad.uniqueId,
						matchId: state.currentMatch.historyEntryId,
						time: pendingEvent.time,
					})
				}

				await emit(state, pass, {
					type: 'SQUAD_DISBANDED',
					uniqueId: existingSquad.uniqueId,
					matchId: state.currentMatch.historyEntryId,
					time: pendingEvent.time,
				})
			}

			if (player) {
				if (player.squadId && (!existingSquad || !SM.Squads.idsEqual(player, existingSquad))) {
					const playerSquad = SM.findSquadForPlayer(state.currTeams.squads, player)
					if (playerSquad) {
						await emitLeaveSquadEvents(
							state as StateWithCurrentMatchAndPlayers,
							pass,
							pendingEvent.time,
							player,
							playerSquad.uniqueId,
						)
					} else {
						log.warn(
							`Player ${SM.PlayerIds.prettyPrint(
								player.ids,
							)} is in a squad (${player.squadId}) but no squad was found in the current teams`,
						)
					}
				}

				if (player.teamId !== teamId) {
					await emit(state, pass, {
						type: 'PLAYER_CHANGED_TEAM',
						player: SM.PlayerIds.getPlayerId(player.ids),
						newTeamId: teamId,
						time: pendingEvent.time,
						matchId: state.currentMatch.historyEntryId,
					})
				}
			} else {
				// the creator not being in currTeams yet (e.g. their connect was missed) is no reason to drop the
				// squad; emit without the membership side effects and let poll reconciliation establish them
				log.warn(
					'SQUAD_CREATED: creator %s not found in currTeams; emitting without membership side effects',
					SM.PlayerIds.prettyPrint(pendingEvent.creatorIds),
				)
			}

			await emit(
				state,
				pass,
				{
					type: 'SQUAD_CREATED',
					squad: squad,
					...base,
				},
				pendingEvent.creatorIds,
			)

			break
		}

		case 'PLAYER_DISCONNECTED': {
			VS.forget(state.vehicleSeats, SM.PlayerIds.getPlayerId(pendingEvent.playerIds))
			if (!state.currTeams) break
			const player = state.currTeams.players.get(SM.PlayerIds.getPlayerId(pendingEvent.playerIds))
			if (player) {
				if (player.squadId) {
					const squad = SM.findSquadForPlayer(state.currTeams.squads, player)
					if (squad) {
						await emitLeaveSquadEvents(state as StateWithCurrentMatchAndPlayers, pass, pendingEvent.time, player, squad.uniqueId)
					} else {
						log.warn(`Squad not found for disconnecting player: ${SM.PlayerIds.prettyPrint(player.ids)}`)
					}
				}
			} else {
				log.warn(`Player not found on disconnect: ${SM.PlayerIds.prettyPrint(pendingEvent.playerIds)}`)
				break
			}
			await emit(state, pass, {
				type: 'PLAYER_DISCONNECTED',
				player: SM.PlayerIds.getPlayerId(pendingEvent.playerIds),
				...base,
			})
			break
		}

		case 'SQUAD_RENAMED': {
			const squad = SM.findSquadForPlayer(state.currTeams.squads, { squadId: pendingEvent.squadId, teamId: pendingEvent.teamId })
			if (!squad) {
				log.error('SQUAD_RENAMED: squad not found for squadId=%d, teamId=%d', pendingEvent.squadId, pendingEvent.teamId)
				break
			}
			await emit(state, pass, {
				type: 'SQUAD_RENAMED',
				uniqueId: squad.uniqueId,
				oldSquadName: pendingEvent.oldSquadName,
				newSquadName: pendingEvent.newSquadName,
				...base,
			})
			// the leader of the squad as it becomes the command squad is the commander
			if (!SM.isCommandSquad({ squadName: pendingEvent.oldSquadName }) && SM.isCommandSquad({ squadName: pendingEvent.newSquadName })) {
				const leader = [...state.currTeams.players.values()].find((p) => SM.Squads.idsEqual(p, squad) && p.isLeader)
				if (leader) {
					await emit(state, pass, {
						type: 'PLAYER_PROMOTED_TO_COMMANDER',
						uniqueId: squad.uniqueId,
						player: SM.PlayerIds.getPlayerId(leader.ids),
						...base,
					})
				} else {
					log.warn('SQUAD_RENAMED: the new command squad %d has no leader on the roster', squad.uniqueId)
				}
			}
			break
		}

		case 'ADMIN_FORCED_TEAM_CHANGE': {
			// The log doesn't state the destination team, and firing early races the teams poll -- which is the real
			// source of truth for the new team and the implied squad-leave. So just record the admin attribution;
			// the next teams poll's PLAYER_CHANGED_TEAM picks it up. See reconcileTeamsUpdate / the TEAMS_UPDATE case.
			state.forcedTeamChanges.set(SM.PlayerIds.getPlayerId(pendingEvent.playerIds), {
				source: pendingEvent.source,
				time: pendingEvent.time,
			})
			break
		}

		case 'ADMIN_DISBANDED_SQUAD': {
			const squad = SM.findSquadForPlayer(state.currTeams.squads, { squadId: pendingEvent.squadId, teamId: pendingEvent.teamId })
			if (!squad) {
				log.warn('Disband for unknown squad: squadId=%d, teamId=%d', pendingEvent.squadId, pendingEvent.teamId)
				break
			}
			for (const player of state.currTeams.players.values()) {
				if (!SM.Squads.idsEqual(player, squad)) continue
				await emit(state, pass, {
					type: 'PLAYER_LEFT_SQUAD',
					player: SM.PlayerIds.getPlayerId(player.ids),
					uniqueId: squad.uniqueId,
					matchId: state.currentMatch.historyEntryId,
					time: pendingEvent.time,
					source: pendingEvent.source,
				})
			}
			await emit(state, pass, {
				type: 'SQUAD_DISBANDED',
				...base,
				uniqueId: squad.uniqueId,
				source: pendingEvent.source,
			})
			break
		}

		case 'ADMIN_REMOVED_FROM_SQUAD': {
			// the log only carries a display name, so resolution is by username; if it's ambiguous/unknown we skip and
			// let the teams poll reconcile the leave organically (without attribution)
			const player = SM.PlayerIds.find([...state.currTeams.players.values()], (p) => p.ids, pendingEvent.playerIds, { inexact: true })
			if (!player) {
				log.warn('Remove from squad for unknown player: %s', SM.PlayerIds.prettyPrint(pendingEvent.playerIds))
				break
			}
			if (!player.squadId) {
				log.warn('Remove from squad for player not in a squad: %s', SM.PlayerIds.prettyPrint(player.ids))
				break
			}
			const squad = SM.findSquadForPlayer(state.currTeams.squads, player)
			if (!squad) {
				log.warn("Remove from squad but player's squad not found in currTeams: %s", SM.PlayerIds.prettyPrint(player.ids))
				break
			}
			await emitLeaveSquadEvents(
				state as StateWithCurrentMatchAndPlayers,
				pass,
				pendingEvent.time,
				player,
				squad.uniqueId,
				pendingEvent.source,
			)
			break
		}

		case 'TEAMS_UPDATE': {
			// every event the reconciler produces is computed against the pre-mutation roster, so none is applied until
			// it has produced them all
			const events: SE.Event[] = []
			await reconcileTeamsUpdate(state, pendingEvent, events)
			for (const event of events) {
				applyEventToState(state, pass.ctx, event)
				pass.events.push(event)
			}
			for (const [playerId, forced] of state.forcedTeamChanges) {
				if (forced.time < pendingEvent.polledAt) state.forcedTeamChanges.delete(playerId)
			}
			break
		}

		case 'PLAYER_DIED':
		case 'PLAYER_WOUNDED': {
			// the log identifies the victim by display name only, which can carry a clan tag the RCON roster name
			// lacks, so a loose unique match is the only way to resolve them
			const victim = SM.PlayerIds.findByUsernameLoose(
				[...state.currTeams.players.values()],
				(p) => p.ids,
				pendingEvent.victimIds.username,
			)
			if (pendingEvent.type === 'PLAYER_DIED') {
				const teamId = victim?.teamId ?? null
				const tickets = TLG.deathTicketCost(victim ?? null)
				TLG.onLoss(state.ticketLedger, { time: base.time, teamId, tickets })
			}
			if (victim) {
				log.debug(
					'resolved %s victim "%s" -> %s',
					pendingEvent.type,
					pendingEvent.victimIds.username,
					SM.PlayerIds.prettyPrint(victim.ids),
				)
			}
			if (!victim) {
				log.warn(
					`Player died/wounded with missing victim: %s %s`,
					SM.PlayerIds.prettyPrint(pendingEvent.victimIds),
					JSON.stringify(pendingEvent),
				)
				break
			}
			const attacker = pendingEvent.attackerIds
				? state.currTeams.players.get(SM.PlayerIds.getPlayerId(pendingEvent.attackerIds))
				: undefined
			if (pendingEvent.attackerIds && !attacker) {
				log.debug('%s attacker %s is not in the roster', pendingEvent.type, SM.PlayerIds.prettyPrint(pendingEvent.attackerIds))
			}

			const victimId = SM.PlayerIds.getPlayerId(victim.ids)
			const wound = state.lastWounds.get(victimId)
			const fromWound =
				pendingEvent.type === 'PLAYER_DIED' && pendingEvent.deathVariant === 'diedOfWounds' && wound?.matchId === base.matchId
			// a victim who bleeds out after their attacker left is logged `from nullptr`, so the wound names the attacker
			const attackerId = attacker ? SM.PlayerIds.getPlayerId(attacker.ids) : fromWound ? wound.attacker : undefined
			let variant: SE.PlayerWoundedOrDiedVariant
			if (fromWound && wound.attacker === attackerId) {
				variant = wound.variant
			} else if (!attacker) {
				variant = 'normal'
			} else if (SM.PlayerIds.match(victim.ids, attacker.ids)) {
				variant = 'suicide'
			} else if (victim.teamId !== null && victim.teamId === attacker.teamId) {
				variant = 'teamkill'
			} else {
				variant = 'normal'
			}
			if (pendingEvent.type === 'PLAYER_WOUNDED' && attackerId) {
				state.lastWounds.set(victimId, { attacker: attackerId, variant, matchId: base.matchId })
			} else {
				state.lastWounds.delete(victimId)
			}

			const shared = {
				...base,
				damage: pendingEvent.damage,
				damageSource: pendingEvent.damageSource,
				variant,
				...(attackerId ? { attacker: attackerId } : {}),
				victim: victimId,
			}
			await emit(
				state,
				pass,
				pendingEvent.type === 'PLAYER_DIED'
					? { type: 'PLAYER_DIED', ...shared, deathVariant: pendingEvent.deathVariant }
					: { type: 'PLAYER_WOUNDED', ...shared },
			)

			break
		}

		case 'PLAYER_REVIVED': {
			const reviverId = SM.PlayerIds.getPlayerId(pendingEvent.reviverIds)
			const revivedId = SM.PlayerIds.getPlayerId(pendingEvent.revivedIds)
			if (!state.currTeams.players.has(reviverId) || !state.currTeams.players.has(revivedId)) {
				log.warn(
					'Revive with a player missing from currTeams: %s revived %s',
					SM.PlayerIds.prettyPrint(pendingEvent.reviverIds),
					SM.PlayerIds.prettyPrint(pendingEvent.revivedIds),
				)
				break
			}
			state.lastWounds.delete(revivedId)
			await emit(state, pass, { ...base, type: 'PLAYER_REVIVED', reviver: reviverId, revived: revivedId })
			break
		}

		case 'VEHICLE_ENTERED': {
			DSTR.resetForMatch(state.destruction, base.matchId)
			DSTR.onVehicleEntered(state.destruction, pendingEvent)
			const playerId = SM.PlayerIds.getPlayerId(pendingEvent.playerIds)
			const change = VS.onEntered(state.vehicleSeats, playerId, vehicleSeat(state, playerId, pendingEvent), pendingEvent)
			if (change) await emitVehicleChanges(state, pass, [change])
			break
		}

		case 'VEHICLE_EXITED': {
			DSTR.resetForMatch(state.destruction, base.matchId)
			DSTR.onVehicleExited(state.destruction, pendingEvent)
			VS.onExited(state.vehicleSeats, SM.PlayerIds.getPlayerId(pendingEvent.playerIds), pendingEvent)
			break
		}

		case 'DAMAGE_APPLIED':
		case 'VEHICLE_HEALTH_CHANGED':
		case 'DEPLOYABLE_HEALTH_CHANGED': {
			if (state.hooks.skipDestroyedOnTrainingLayers() && L.toLayer(state.currentMatch.layerId).Gamemode === 'Training') break
			const tracker = state.destruction
			DSTR.resetForMatch(tracker, state.currentMatch.historyEntryId)
			let destruction: DSTR.Destruction | null = null
			let source: 'vehicle' | 'deployable' = 'vehicle'
			switch (pendingEvent.type) {
				case 'DAMAGE_APPLIED':
					DSTR.onDamageApplied(tracker, pendingEvent)
					break
				case 'VEHICLE_HEALTH_CHANGED': {
					const outcome = DSTR.onVehicleHealthChanged(tracker, pendingEvent)
					if (outcome.hit) {
						const damaged = vehicleDamagedEvent(state as StateWithCurrentMatchAndPlayers, base, outcome.hit)
						if (damaged) await emit(state, pass, damaged)
					}
					destruction = outcome.destruction
					break
				}
				case 'DEPLOYABLE_HEALTH_CHANGED': {
					const outcome = DSTR.onDeployableHealthChanged(tracker, pendingEvent, L.StaticFobRadio)
					if (outcome?.kind === 'radio-damaged') {
						await emit(state, pass, radioDamagedEvent(state as StateWithCurrentMatchAndPlayers, base, outcome))
					} else if (outcome) {
						destruction = outcome
						source = 'deployable'
					}
					break
				}
				default:
					assertNever(pendingEvent)
			}
			if (destruction) {
				const destroyed = destroyedEvent(state as StateWithCurrentMatchAndPlayers, base, source, destruction)
				const loss = destructionLoss(destroyed)
				if (loss) TLG.onLoss(state.ticketLedger, loss)
				await emit(state, pass, destroyed)
			}
			break
		}

		case 'CHAT_MESSAGE': {
			let channel: SM.ChatChannel
			if (pendingEvent.channelType === 'ChatAdmin' || pendingEvent.channelType === 'ChatAll') {
				channel = { type: pendingEvent.channelType }
			} else if (pendingEvent.channelType === 'ChatTeam' || pendingEvent.channelType === 'ChatSquad') {
				const player = state.currTeams.players.get(SM.PlayerIds.getPlayerId(pendingEvent.playerIds))
				if (!player) {
					log.error(`player ${SM.PlayerIds.prettyPrint(pendingEvent.playerIds)} not found`)
					break
				}
				if (player.teamId === null) {
					log.error(`player ${SM.PlayerIds.prettyPrint(player.ids)} is not in a team`)
					break
				}

				if (player.squadId === null && pendingEvent.channelType === 'ChatSquad') {
					log.error(`player ${SM.PlayerIds.prettyPrint(player.ids)} is not in a squad`)
					break
				}

				if (pendingEvent.channelType === 'ChatTeam') {
					channel = { type: pendingEvent.channelType, teamId: player.teamId }
				} else {
					if (player.squadId === null) {
						log.error(`player ${SM.PlayerIds.prettyPrint(player.ids)} is not in a squad`)
						break
					}
					channel = { type: pendingEvent.channelType, teamId: player.teamId, squadId: player.squadId }
				}
			} else {
				assertNever(pendingEvent.channelType)
			}

			if (channel.type === 'ChatSquad') {
				const squadChannel = channel
				const squad = SM.findSquadForPlayer(state.currTeams.squads, squadChannel)
				if (squad) channel = { ...squadChannel, uniqueId: squad.uniqueId }
			}

			await emit(
				state,
				pass,
				{
					type: 'CHAT_MESSAGE',
					message: pendingEvent.message,
					player: SM.PlayerIds.getPlayerId(pendingEvent.playerIds),
					channel,
					...base,
				},
				pendingEvent.playerIds,
			)
			break
		}

		case 'ADMIN_BROADCAST': {
			await emit(state, pass, {
				type: 'ADMIN_BROADCAST',
				message: pendingEvent.message,
				source: pendingEvent.source,
				...base,
			})
			break
		}

		case 'FOB_RADIO_PLACED': {
			resetTicketLedger(state, base.matchId)
			TLG.onRadioPlaced(state.ticketLedger, pendingEvent.teamId)
			break
		}

		case 'FLAG_CAPTURED': {
			resetTicketLedger(state, base.matchId)
			TLG.onFlagCaptured(state.ticketLedger, { time: base.time, flagName: pendingEvent.flagName, teamId: pendingEvent.teamId })
			await emit(state, pass, { type: 'FLAG_CAPTURED', flagName: pendingEvent.flagName, teamId: pendingEvent.teamId, ...base })
			break
		}

		case 'FLAG_NEUTRALIZED': {
			resetTicketLedger(state, base.matchId)
			TLG.onFlagNeutralized(state.ticketLedger, {
				time: base.time,
				flagName: pendingEvent.flagName,
				teamId: pendingEvent.teamId,
				previousTeamId: pendingEvent.previousTeamId,
			})
			await emit(state, pass, {
				type: 'FLAG_NEUTRALIZED',
				flagName: pendingEvent.flagName,
				teamId: pendingEvent.teamId,
				previousTeamId: pendingEvent.previousTeamId,
				...base,
			})
			break
		}
	}
}

// A vehicle line can be about an emplacement (a mortar, a TOW), which is a deployable to anyone reading the feed.
// It stays a vehicle when the layer data knows its blueprint, or when nothing about the name says otherwise.
function destroyedEvent(
	state: StateWithCurrentMatchAndPlayers,
	base: { matchId: number; time: number },
	source: 'vehicle' | 'deployable',
	destruction: DSTR.Destruction,
): SE.NewEvent {
	const { className, instanceId } = destruction.actor
	const attacker = destruction.attacker ? state.currTeams.players.get(destruction.attacker) : undefined
	const crew = destruction.crew.filter((id) => state.currTeams.players.has(id))
	const vehicle = source === 'vehicle' ? asVehicle(state, className, crew) : null

	let teamId: SM.TeamId | null
	if (vehicle) {
		teamId = vehicle.teamId
	} else {
		const layer = L.toLayer(state.currentMatch.layerId)
		teamId = DSTR.teamOfBlueprint(className, [layer.Faction_1, layer.Faction_2])
	}

	const shared = {
		...base,
		teamId,
		cause: destruction.cause,
		damageType: destruction.damageType,
		weapon: destruction.weapon,
		variant: targetVariant(attacker, teamId, crew),
		...(attacker ? { attacker: SM.PlayerIds.getPlayerId(attacker.ids) } : {}),
	}
	if (vehicle) {
		return { type: 'VEHICLE_DESTROYED', ...shared, vehicle: { className, instanceId, targetType: vehicle.targetType }, crew }
	}
	return {
		type: 'DEPLOYABLE_DESTROYED',
		...shared,
		deployable: { className, instanceId, targetType: DSTR.deployableType(className) },
	}
}

// The vehicle's type and side, or null when the actor reads as an emplacement (see destroyedEvent).
function vehicleSeat(state: State, playerId: SM.PlayerId, event: SM.LogEvents.VehicleEntered): SE.VehicleSeat {
	const className = event.assetClass.replace(/_C$/, '')
	return {
		className,
		instanceId: DSTR.vehicleOfOccupant(state.destruction, playerId)?.instanceId ?? null,
		targetType: VEH.classIndex(L.StaticFactionunitConfigs, L.StaticLayerComponents).get(className)?.vehicleType ?? null,
		seat: event.seat,
		pawn: DSTR.parseActor(event.pawn)?.className ?? event.pawn,
	}
}

// for the players still on the roster: a change for someone who has left describes nobody the feed can name
async function emitVehicleChanges(state: State, pass: Pass, changes: VS.Change[]) {
	const matchId = state.vehicleSeats.matchId
	if (changes.length === 0 || matchId === null || state.syncState.type !== 'synced' || !state.currTeams) return
	for (const change of changes) {
		if (!state.currTeams.players.has(change.player)) continue
		await emit(state, pass, {
			type: 'PLAYER_VEHICLE_CHANGED',
			matchId,
			time: change.time,
			player: change.player,
			from: change.from,
			to: change.to,
		})
	}
}

function asVehicle(
	state: StateWithCurrentMatchAndPlayers,
	className: string,
	crew: SM.PlayerId[],
): { targetType: string | null; teamId: SM.TeamId | null } | null {
	const vehicleInfo = VEH.classIndex(L.StaticFactionunitConfigs, L.StaticLayerComponents).get(className)
	if (vehicleInfo === undefined && DSTR.deployableType(className) !== 'DEPLOYABLE') return null
	let teamId = vehicleTeam(L.toLayer(state.currentMatch.layerId), className)
	teamId ??= crew.map((id) => state.currTeams.players.get(id)!.teamId).find((t) => t !== null) ?? null
	return { targetType: vehicleInfo?.vehicleType ?? null, teamId }
}

// null for a hit on an emplacement, or by an attacker missing from the roster
function vehicleDamagedEvent(
	state: StateWithCurrentMatchAndPlayers,
	base: { matchId: number; time: number },
	hit: DSTR.VehicleHit,
): SE.NewEvent | null {
	const attacker = state.currTeams.players.get(hit.attacker)
	if (!attacker) return null
	const crew = hit.crew.filter((id) => state.currTeams.players.has(id))
	const vehicle = asVehicle(state, hit.actor.className, crew)
	if (!vehicle) return null
	return {
		type: 'VEHICLE_DAMAGED',
		...base,
		vehicle: { ...hit.actor, targetType: vehicle.targetType },
		teamId: vehicle.teamId,
		damage: hit.damage,
		damageType: hit.damageType,
		weapon: hit.weapon,
		variant: targetVariant(attacker, vehicle.teamId, crew),
		attacker: SM.PlayerIds.getPlayerId(attacker.ids),
	}
}

function resetTicketLedger(state: State, matchId: number) {
	if (state.ticketLedger.matchId === matchId || !state.currentMatch || state.currentMatch === 'PENDING') return
	const layer = L.toLayer(state.currentMatch.layerId)
	const objectives = L.isKnownLayer(layer) ? (L.getLayerConfig(layer.Layer)?.objectives ?? null) : null
	const infers = !!layer.Gamemode && TLG.GAMEMODES.includes(layer.Gamemode)
	TLG.resetForMatch(state.ticketLedger, matchId, objectives, infers)
}

// what the ticket ledger worked out of the flags, logged so its guesses can be checked against the tickets
function logInference(state: State, matchId: number, inferred: TLG.Inference) {
	for (const m of inferred.mercy) {
		state.log.info(
			{ matchId, teamId: m.teamId, at: new Date(m.time).toISOString() },
			m.started ? 'inferred mercy bleed started' : 'inferred mercy bleed stopped',
		)
	}
	if (inferred.flagClock) {
		const { lo, hi } = inferred.flagClock
		state.log.info({ matchId, lo: new Date(lo).toISOString(), hi: new Date(hi).toISOString() }, 'inferred flag bleed clock')
	}
	for (const f of inferred.flagBleed) state.log.info({ matchId, teamId: f.teamId, ticketsPerTick: f.rate }, 'inferred flag bleed rate')
}

// Ticket changes the log does not account for, to find what the ticket ledger misses. A gain is expected from a
// capture, so it is logged at info. A loss is logged at warn.
function logUnaccountedTickets(state: State, matchId: number, unaccounted: TLG.Unaccounted[]) {
	if (unaccounted.length === 0 || state.currentMatch === 'PENDING') return
	const gamemode = L.toLayer(state.currentMatch.layerId).Gamemode
	for (const u of unaccounted) {
		const fields = {
			matchId,
			gamemode,
			teamId: u.teamId,
			from: new Date(u.from).toISOString(),
			to: new Date(u.to).toISOString(),
			ticketsLost: u.change,
			ticketsExplained: u.explained,
		}
		if (u.explained === null) state.log.info(fields, 'ticket change in a window holding a loss of unknown cost')
		else if (u.change < u.explained) state.log.info(fields, 'unaccounted ticket gain')
		else state.log.warn(fields, 'unaccounted ticket loss')
	}
}

// A radio the ticket ledger confirmed destroyed, recorded at the poll that confirmed it.
function radioDestroyedEvent(
	state: StateWithCurrentMatchAndPlayers,
	base: { matchId: number; time: number },
	confirmed: TLG.Confirmation,
): SE.NewEvent {
	const attacker = confirmed.attacker ? state.currTeams.players.get(confirmed.attacker) : undefined
	return {
		type: 'DEPLOYABLE_DESTROYED',
		...base,
		teamId: confirmed.teamId,
		cause: confirmed.cause,
		damageType: confirmed.damageType,
		weapon: confirmed.weapon,
		variant: targetVariant(attacker, confirmed.teamId, []),
		deployable: { ...confirmed.actor, targetType: 'RADIO' },
		...(attacker ? { attacker: SM.PlayerIds.getPlayerId(attacker.ids) } : {}),
	}
}

function radioDamagedEvent(
	state: StateWithCurrentMatchAndPlayers,
	base: { matchId: number; time: number },
	damage: DSTR.RadioDamage,
): SE.NewEvent {
	const attacker = damage.attacker ? state.currTeams.players.get(damage.attacker) : undefined
	const layer = L.toLayer(state.currentMatch.layerId)
	const teamId = DSTR.teamOfBlueprint(damage.actor.className, [layer.Faction_1, layer.Faction_2])
	return {
		type: 'FOB_RADIO_DAMAGED',
		...base,
		radio: { ...damage.actor, targetType: 'RADIO' },
		teamId,
		damageType: damage.damageType,
		weapon: damage.weapon,
		variant: targetVariant(attacker, teamId, []),
		damage: damage.damage,
		health: damage.health,
		bottomedOut: damage.bottomedOut,
		...(attacker ? { attacker: SM.PlayerIds.getPlayerId(attacker.ids) } : {}),
	}
}

// how the attacker stands to what they hit: its own crew, its own side, or the other side. Null without an attacker,
// or without a side to measure them against.
function targetVariant(attacker: SM.Player | undefined, teamId: SM.TeamId | null, crew: SM.PlayerId[]): SE.DestroyedVariant {
	if (!attacker) return null
	if (crew.includes(SM.PlayerIds.getPlayerId(attacker.ids))) return 'suicide'
	if (teamId === null || attacker.teamId === null) return null
	return attacker.teamId === teamId ? 'teamkill' : 'normal'
}

// the side whose unit fields this blueprint, when exactly one of them does
function vehicleTeam(layer: L.UnvalidatedLayer, className: string): SM.TeamId | null {
	if (!L.isKnownLayer(layer)) return null
	const details = L.resolveLayerDetails(layer)
	if (!details) return null
	const inTeam1 = !!details.team1 && VEH.unitClasses(details.team1).has(className)
	const inTeam2 = !!details.team2 && VEH.unitClasses(details.team2).has(className)
	if (inTeam1 === inTeam2) return null
	return inTeam1 ? 1 : 2
}

// A poll is ordered by when its response arrived, so one requested before a log or rcon event can be reconciled after
// it, while still listing the roster from before. Such a poll is no evidence about a player or squad that event
// changed, so each one is replaced by its current version, or dropped if it is gone, and the diff finds nothing to
// undo. Prunes the changes a poll requested after them has now covered.
function withChangesSincePoll(changes: RosterChanges, currTeams: SM.LiveTeams, event: TeamsUpdateEvent): SM.Teams {
	let players: Set<SM.PlayerId> | undefined
	for (const [playerId, time] of changes.players) {
		if (time < event.polledAt) changes.players.delete(playerId)
		else (players ??= new Set()).add(playerId)
	}
	if (changes.departed.size > 0) {
		const listed = new Set(event.teams.players.map((p) => SM.PlayerIds.getPlayerId(p.ids)))
		for (const [playerId, time] of changes.departed) {
			if (!listed.has(playerId) || event.polledAt - time > DISCONNECTED_LISTING_GRACE_MS) changes.departed.delete(playerId)
			else (players ??= new Set()).add(playerId)
		}
	}
	let squads: SM.UniqueSquad[] | undefined
	for (const [uniqueId, change] of changes.squads) {
		if (change.time < event.polledAt) changes.squads.delete(uniqueId)
		else (squads ??= []).push(change.squad)
	}
	if (!players && !squads) return event.teams

	let nextPlayers = event.teams.players
	if (players) {
		nextPlayers = nextPlayers.filter((p) => !players.has(SM.PlayerIds.getPlayerId(p.ids)))
		for (const playerId of players) {
			const player = currTeams.players.get(playerId)
			if (player) nextPlayers.push(player)
		}
	}
	let nextSquads = event.teams.squads
	if (squads) {
		nextSquads = nextSquads.filter((s) => !squads.some((changed) => SM.Squads.idsEqual(changed, s) && changed.creator === s.creator))
		for (const changed of squads) {
			const squad = currTeams.squads.get(changed.uniqueId)
			if (squad) nextSquads.push(squad)
		}
	}
	return { players: nextPlayers, squads: nextSquads }
}

// A poll with players but none on a team yet is a snapshot of the loading screen, which would resync everyone as
// team-less. An empty server still resyncs.
function isTransitionalPoll(event: TeamsUpdateEvent) {
	return event.teams.players.length > 0 && event.teams.players.every((p) => p.teamId == null)
}

// The players who stay connected across a roll, as the next match starts with them: the server has yet to put them on
// a team, in a squad or in a vehicle. Their role stays as it was until a poll reports the new one.
function rosterCarriedOver(teams: SM.LiveTeams): SM.UniqueTeams {
	const players: SM.Player[] = []
	for (const player of teams.players.values()) {
		const carried: SM.Player = { ...player, teamId: null, squadId: null, isLeader: false }
		if (carried.isCommander) carried.isCommander = false
		if (carried.vehicle) carried.vehicle = null
		players.push(carried)
	}
	return { players, squads: [] }
}

// Confirms the roster against the first teams poll after a match boundary or an RCON reconnect. The roster a replay
// holds at this point is the starting point, and every difference the poll shows is emitted as a `resync` event, so
// the match's events stay replayable on their own. ROSTER_SYNCED closes them.
async function resyncRoster(state: State, pass: Pass, poll: TeamsUpdateEvent, source: SE.RosterSynced['source']) {
	if (state.currentMatch === 'PENDING') throw new Error('Unexpected missing current match')
	// roster values are replaced rather than mutated, so copying the maps is enough
	state.currTeams = { players: new Map(state.persistedTeams.players), squads: new Map(state.persistedTeams.squads) }
	state.rosterChangesAwaitingPoll = initRosterChanges()
	state.pollAbsenceStreaks.clear()
	state.squadAbsenceStreaks.clear()
	state.unknownSquadStreaks.clear()
	state.unassignedPlayers.clear()
	state.tagHolds.clear()
	holdTags(state, state.currTeams.players.keys(), poll.time)
	const events: SE.Event[] = []
	await reconcileTeamsUpdate(state, poll, events, { resync: true })
	for (const event of events) {
		applyEventToState(state, pass.ctx, event)
		pass.events.push(event)
	}
	await emit(state, pass, { type: 'ROSTER_SYNCED', source, matchId: state.currentMatch.historyEntryId, time: poll.time })
	state.syncState = { type: 'synced' }
}

// whether a member of `squad` in currTeams is either missing from the poll or still reported in the squad
function mayStillHaveMembers(currTeams: SM.LiveTeams, polled: Map<SM.PlayerId, SM.Player>, squad: SM.UniqueSquad): boolean {
	for (const [playerId, member] of currTeams.players) {
		if (!SM.Squads.idsEqual(member, squad)) continue
		const reported = polled.get(playerId)
		if (!reported || SM.Squads.idsEqual(reported, squad)) return true
	}
	return false
}

async function reconcileTeamsUpdate(
	state: State,
	event: TeamsUpdateEvent,
	out: SE.Event[],
	opts: { resync?: boolean } = {},
): Promise<void> {
	if (!state.currTeams || state.currentMatch === 'PENDING') return
	const nextTeams = withChangesSincePoll(state.rosterChangesAwaitingPoll, state.currTeams, event)
	const nextSquads: SM.UniqueSquad[] = []
	const base = { matchId: state.currentMatch.historyEntryId, time: event.time }
	// marks the roster changes of a resync (see resyncRoster)
	const resync = opts.resync ? ({ resync: true } as const) : {}
	const log = state.log

	const tickets = event.tickets
	const last = state.lastTickets?.matchId === base.matchId ? state.lastTickets.tickets : null
	if (tickets && (tickets[0] !== last?.[0] || tickets[1] !== last?.[1])) {
		state.lastTickets = { matchId: base.matchId, tickets }
		await emitUnapplied(state, out, { type: 'TICKETS_CHANGED', team1Tickets: tickets[0], team2Tickets: tickets[1], ...base })
	}
	if (tickets) {
		resetTicketLedger(state, base.matchId)
		const outcome = TLG.onPoll(state.ticketLedger, { polledAt: event.polledAt, time: event.time, tickets })
		for (const confirmed of outcome.confirmed) {
			await emitUnapplied(state, out, radioDestroyedEvent(state as StateWithCurrentMatchAndPlayers, base, confirmed))
		}
		for (const { teamId, fromOpponent } of outcome.inferred.captures) {
			await emitUnapplied(state, out, { type: 'FLAG_CAPTURE_INFERRED', teamId, fromOpponent, ...base })
		}
		for (const { teamId, count } of outcome.inferred.radios) {
			for (let i = 0; i < count; i++) await emitUnapplied(state, out, { type: 'FOB_RADIO_LOST_INFERRED', teamId, ...base })
		}
		logInference(state, base.matchId, outcome.inferred)
		logUnaccountedTickets(state, base.matchId, outcome.unaccounted)
	}

	const queue = event.queue
	const lastQueue = state.lastQueue?.matchId === base.matchId ? state.lastQueue.queue : null
	if (queue && (queue[0] !== lastQueue?.[0] || queue[1] !== lastQueue?.[1])) {
		state.lastQueue = { matchId: base.matchId, queue }
		await emitUnapplied(state, out, { type: 'QUEUE_CHANGED', publicQueue: queue[0], reservedQueue: queue[1], ...base })
	}

	let emittedEvent = false

	// RCON ListPlayers is authoritative on presence, so it drives both add and remove here. Log connect/disconnect
	// lines still handle the common case with precise timing; this reconcile is the backstop that keeps currTeams
	// converged with reality when a log line is missed, malformed, or dropped (e.g. a connect that landed during a
	// round roll while currTeams was null, or a disconnect whose log line never arrived). Both loops run before the
	// squad-match early-return so presence recovery is never blocked by a not-yet-created squad.

	// ADD: a polled player absent from currTeams is added here. currTeams stays teamed-only, so team-less players
	// aren't added yet -- they're tracked in `unassignedPlayers` (rebuilt below) and added on the poll where they
	// first appear teamed, which also avoids a spurious PLAYER_CHANGED_TEAM. A newly-teamed player we had already
	// seen team-less is a backfill of someone we were tracking -> PLAYER_RECONCILED (not surfaced as a fresh join);
	// one we had never seen genuinely connected while we weren't watching (e.g. their connect log dropped during a
	// roll) -> PLAYER_CONNECTED. Squad/leader state is then established by the reconciliation loops below.
	const prevUnassigned = state.unassignedPlayers
	const nextUnassigned = new Set<SM.PlayerId>()
	// the poll's roster by id, so the loops below are a lookup per player rather than a scan per player
	const polled = new Map<SM.PlayerId, SM.Player>()
	for (const player of nextTeams.players) polled.set(SM.PlayerIds.getPlayerId(player.ids), player)
	const recordedNames = await fetchRecordedNames(
		state,
		lackingNoTag(nextTeams.players.filter((p) => p.teamId != null && !state.currTeams!.players.has(SM.PlayerIds.getPlayerId(p.ids)))),
	)
	for (const nextPlayer of nextTeams.players) {
		const playerId = SM.PlayerIds.getPlayerId(nextPlayer.ids)
		const known = state.currTeams.players.get(playerId)
		const inCurrTeams = !!known
		if (nextPlayer.teamId == null) {
			if (!inCurrTeams) nextUnassigned.add(playerId)
			continue
		}
		if (known) {
			// The poll is the only thing that reports a player's role and their admin-list membership: the log stream
			// carries neither, so someone whose connect line arrived first is holding placeholders until this fires.
			// Only on a real difference, since every event is persisted -- once corrected, later polls agree.
			if (
				known.role === nextPlayer.role &&
				known.isAdmin === nextPlayer.isAdmin &&
				sameAdminGroups(known.adminGroups, nextPlayer.adminGroups)
			)
				continue
			emittedEvent = true
			await emitUnapplied(state, out, {
				type: 'PLAYER_RECONCILED',
				player: { ...known, isAdmin: nextPlayer.isAdmin, adminGroups: nextPlayer.adminGroups, role: nextPlayer.role },
				...resync,
				...base,
			})
			continue
		}
		emittedEvent = true
		holdTags(state, [playerId], base.time)
		await emitUnapplied(state, out, {
			type: prevUnassigned.has(playerId) ? 'PLAYER_RECONCILED' : 'PLAYER_CONNECTED',
			player: {
				ids: withRecordedName(nextPlayer, recordedNames.get(playerId)).ids,
				teamId: nextPlayer.teamId,
				squadId: null,
				isLeader: false,
				isAdmin: nextPlayer.isAdmin,
				adminGroups: nextPlayer.adminGroups,
				role: nextPlayer.role,
			},
			...resync,
			...base,
		})
	}
	state.unassignedPlayers = nextUnassigned

	// REMOVE: a player in currTeams absent from the poll has a missed disconnect. Debounce across polls
	// (POLL_ABSENCE_CULL_THRESHOLD) so a single dropped/partial poll never evicts a still-connected player.
	for (const player of state.currTeams.players.values()) {
		const playerId = SM.PlayerIds.getPlayerId(player.ids)
		if (polled.has(playerId)) {
			state.pollAbsenceStreaks.delete(playerId)
			continue
		}
		const streak = (state.pollAbsenceStreaks.get(playerId) ?? 0) + 1
		// a resync has no earlier poll of this roster to have been dropped
		if (!opts.resync && streak < POLL_ABSENCE_CULL_THRESHOLD) {
			state.pollAbsenceStreaks.set(playerId, streak)
			continue
		}
		state.pollAbsenceStreaks.delete(playerId)
		emittedEvent = true
		await emitUnapplied(state, out, {
			type: 'PLAYER_DISCONNECTED',
			player: playerId,
			...resync,
			...base,
		})
	}

	// we want the SQUAD_CREATED event to have always landed before attempting to process teams updates, so an unknown
	// squad skips the cycle for a few polls to give the log pipeline time to deliver it. If it still hasn't landed
	// (missed/unparseable/dropped log), the poll is authoritative at that point: synthesize the SQUAD_CREATED from
	// poll data rather than blocking all team updates until the next resync.
	const currentUnknownSquadKeys = new Set<string>()
	let awaitingSquadCreated = false
	for (const squad of nextTeams.squads) {
		let prevSquad: SM.UniqueSquad | undefined
		for (const candidate of state.currTeams.squads.values()) {
			if (SM.Squads.idsEqual(candidate, squad) && candidate.creator === squad.creator) {
				prevSquad = candidate
				break
			}
		}
		if (prevSquad) {
			nextSquads.push({
				...squad,
				uniqueId: prevSquad.uniqueId,
			})
			continue
		}
		if (opts.resync) {
			// a squad that formed while SLM was not watching has no creation log to wait for
			const uniqueSquad: SM.UniqueSquad = { ...Obj.deepClone(squad), uniqueId: Gen.next(state.counters.squadId) }
			emittedEvent = true
			await emitUnapplied(state, out, { type: 'SQUAD_CREATED', squad: uniqueSquad, ...resync, ...base })
			nextSquads.push(uniqueSquad)
			continue
		}
		const key = `${SM.Squads.printKey(squad)}:${squad.creator}`
		currentUnknownSquadKeys.add(key)
		const streak = (state.unknownSquadStreaks.get(key) ?? 0) + 1
		if (streak < UNKNOWN_SQUAD_SYNTHESIS_THRESHOLD) {
			state.unknownSquadStreaks.set(key, streak)
			log.debug('Squad not found for update: %s (streak %d), skipping update cycle', SM.Squads.printKey(squad), streak)
			awaitingSquadCreated = true
			continue
		}
		state.unknownSquadStreaks.delete(key)
		const uniqueSquad: SM.UniqueSquad = { ...Obj.deepClone(squad), uniqueId: Gen.next(state.counters.squadId) }
		log.warn(
			'No SQUAD_CREATED landed for squad %s after %d polls; synthesizing it from the teams poll',
			SM.Squads.printKey(squad),
			UNKNOWN_SQUAD_SYNTHESIS_THRESHOLD,
		)
		emittedEvent = true
		await emitUnapplied(state, out, {
			type: 'SQUAD_CREATED',
			squad: uniqueSquad,
			synthesized: true,
			...base,
		})
		nextSquads.push(uniqueSquad)
	}
	// entries for squads that matched or vanished this poll are stale
	for (const key of state.unknownSquadStreaks.keys()) {
		if (!currentUnknownSquadKeys.has(key)) state.unknownSquadStreaks.delete(key)
	}
	if (awaitingSquadCreated) return

	// A squad in currTeams that the poll lacks is held as it was until POLL_ABSENCE_CULL_THRESHOLD polls in a row
	// lack it, since a partial or empty ListSquads would otherwise disband every squad on the server. The poll is
	// trusted at once when it reports every member outside the squad, or reports the slot under another creator.
	for (const currSquad of state.currTeams.squads.values()) {
		if (nextSquads.some((s) => s.uniqueId === currSquad.uniqueId)) {
			state.squadAbsenceStreaks.delete(currSquad.uniqueId)
			continue
		}
		const streak = (state.squadAbsenceStreaks.get(currSquad.uniqueId) ?? 0) + 1
		const replaced = nextSquads.some((s) => SM.Squads.idsEqual(s, currSquad))
		if (!opts.resync && !replaced && streak < POLL_ABSENCE_CULL_THRESHOLD && mayStillHaveMembers(state.currTeams, polled, currSquad)) {
			state.squadAbsenceStreaks.set(currSquad.uniqueId, streak)
			nextSquads.push(currSquad)
			continue
		}
		state.squadAbsenceStreaks.delete(currSquad.uniqueId)
	}
	// a held squad that a log line disbanded since the last poll
	for (const uniqueId of state.squadAbsenceStreaks.keys()) {
		if (!state.currTeams.squads.has(uniqueId)) state.squadAbsenceStreaks.delete(uniqueId)
	}

	for (const nextPlayer of nextTeams.players) {
		const playerId = SM.PlayerIds.getPlayerId(nextPlayer.ids)
		const currPlayer = state.currTeams.players.get(playerId)
		const squad = nextPlayer.squadId && nextSquads.find((s) => SM.Squads.idsEqual(s, nextPlayer))
		const currSquad =
			currPlayer?.squadId && SM.findSquadForPlayer(state.currTeams.squads, { squadId: currPlayer.squadId, teamId: currPlayer.teamId })

		if (currSquad && (!squad || currSquad.uniqueId !== squad.uniqueId)) {
			// currPlayer.squadId = null
			emittedEvent = true
			await emitUnapplied(state, out, {
				type: 'PLAYER_LEFT_SQUAD',
				player: playerId,
				uniqueId: currSquad.uniqueId,
				...resync,
				...base,
			})
		}
	}

	const disbandedSquads = new Set<number>()
	for (const currSquad of state.currTeams.squads.values()) {
		const nextSquad = nextSquads.find((s) => s.uniqueId === currSquad.uniqueId)
		if (!nextSquad) {
			disbandedSquads.add(currSquad.uniqueId)
			emittedEvent = true
			await emitUnapplied(state, out, {
				type: 'SQUAD_DISBANDED',
				uniqueId: currSquad.uniqueId,
				...resync,
				...base,
			})
			continue
		}

		const details = Obj.selectProps(nextSquad, SM.SQUAD_DETAILS)
		const prevDetails = Obj.selectProps(currSquad, SM.SQUAD_DETAILS)
		if (!Obj.deepEqual(details, prevDetails)) {
			emittedEvent = true
			await emitUnapplied(state, out, {
				type: 'SQUAD_DETAILS_CHANGED',
				uniqueId: currSquad.uniqueId,
				details,
				...resync,
				...base,
			})
		}
	}

	for (const nextPlayer of nextTeams.players) {
		const playerId = SM.PlayerIds.getPlayerId(nextPlayer.ids)
		const currPlayer = state.currTeams.players.get(playerId)

		if (currPlayer && nextPlayer.teamId !== currPlayer.teamId) {
			emittedEvent = true
			await emitUnapplied(state, out, {
				type: 'PLAYER_CHANGED_TEAM',
				player: playerId,
				newTeamId: nextPlayer.teamId,
				// attributed if an admin forced this change (recorded from the log); undefined for organic switches
				source: state.forcedTeamChanges.get(playerId)?.source,
				...resync,
				...base,
			})
			state.forcedTeamChanges.delete(playerId)
		}
	}

	for (const player of nextTeams.players) {
		const playerId = SM.PlayerIds.getPlayerId(player.ids)
		const prevPlayer = state.currTeams.players.get(playerId)
		const squad = (player.squadId && nextSquads.find((s) => SM.Squads.idsEqual(s, player))) || undefined

		let prevSquad = (prevPlayer?.squadId && SM.findSquadForPlayer(state.currTeams.squads, prevPlayer)) || undefined

		if (squad) {
			const hasChangedSquad = squad.uniqueId !== prevSquad?.uniqueId

			if (hasChangedSquad) {
				emittedEvent = true
				await emitUnapplied(state, out, {
					type: 'PLAYER_JOINED_SQUAD',
					uniqueId: squad.uniqueId,
					player: playerId,
					...resync,
					...base,
				})
			}

			if (player.isLeader && !prevPlayer?.isLeader) {
				if (!player.squadId) {
					log.warn('Attempted to promote player leader but has no squad: %s', playerId)
					return
				}
				emittedEvent = true
				await emitUnapplied(state, out, {
					type: 'PLAYER_PROMOTED_TO_LEADER',
					uniqueId: squad.uniqueId,
					player: playerId,
					...resync,
					...base,
				})
			}
		}

		if (prevPlayer) {
			const details = playerDetails(player)
			const prevDetails = playerDetails(prevPlayer)
			const reported = player.ids.username
			const renamed =
				!!reported &&
				!SM.PlayerIds.sameName(prevPlayer.ids.username ?? '', reported) &&
				!(SM.PlayerIds.lacksKnownTag(prevPlayer.ids, reported) && tagHeld(state, playerId, base.time))
			const newUsername = renamed ? reported : undefined
			if (!Obj.deepEqual(details, prevDetails) || newUsername) {
				emittedEvent = true
				await emitUnapplied(state, out, {
					type: 'PLAYER_DETAILS_CHANGED',
					player: SM.PlayerIds.getPlayerId(player.ids),
					details,
					newUsername,
					...resync,
					...base,
				} satisfies Types.DistributiveOmit<SE.PlayerDetailsChanged, 'id'>)
			}
		}
	}
	// a resync is closed by its ROSTER_SYNCED instead
	if (emittedEvent && !opts.resync) {
		await emitUnapplied(state, out, {
			type: 'TEAMS_POLLED_UPDATE',
			matchId: state.currentMatch.historyEntryId,
			time: event.time,
		})
	}
}

// A roster persisted before partyId and vehicle existed holds neither, which compares the same as null so the first
// poll after an upgrade does not report every player's details as changed.
function playerDetails(player: SM.Player) {
	const details = Obj.selectProps(player, SM.PLAYER_DETAILS)
	return { ...details, partyId: details.partyId ?? null, vehicle: details.vehicle ?? null }
}

async function emitLeaveSquadEvents(
	state: StateWithCurrentMatchAndPlayers,
	pass: Pass,
	time: number,
	player: SM.Player,
	squadUniqueId: number,
	source?: SM.LogEvents.ActionSource,
): Promise<void> {
	if (player.squadId) {
		await emit(state, pass, {
			type: 'PLAYER_LEFT_SQUAD',
			player: SM.PlayerIds.getPlayerId(player.ids),
			uniqueId: squadUniqueId,
			time,
			matchId: state.currentMatch.historyEntryId,
			source,
		})
		const otherPlayers: SM.Player[] = []
		for (const otherPlayer of state.currTeams.players.values()) {
			if (SM.Squads.idsEqual(otherPlayer, player) && !SM.PlayerIds.match(player.ids, otherPlayer.ids)) {
				otherPlayers.push(otherPlayer)
			}
		}
		if (otherPlayers.length === 0) {
			await emit(state, pass, {
				type: 'SQUAD_DISBANDED',
				uniqueId: squadUniqueId,
				time,
				matchId: state.currentMatch.historyEntryId,
				source,
			})
		} else if (otherPlayers.length === 1) {
			const otherPlayer = otherPlayers[0]
			if (player.isLeader) {
				await emit(state, pass, {
					type: 'PLAYER_PROMOTED_TO_LEADER',
					player: SM.PlayerIds.getPlayerId(otherPlayer.ids),
					uniqueId: squadUniqueId,
					time,
					matchId: state.currentMatch.historyEntryId,
				})
			}
		}
	}
}

export type RecordedName = { username: string; usernameNoTag: string }

// Prod measured the tag loading 5-31s after a join or map load
const TAG_LOAD_WINDOW_MS = 60_000

function holdTags(state: State, players: Iterable<SM.PlayerId>, time: number) {
	for (const id of players) state.tagHolds.set(id, time + TAG_LOAD_WINDOW_MS)
}

function tagHeld(state: State, playerId: SM.PlayerId, time: number): boolean {
	const until = state.tagHolds.get(playerId)
	if (until === undefined) return false
	if (time < until) return true
	state.tagHolds.delete(playerId)
	return false
}

// A lookup failure only costs the tagless names, so it never blocks the roster.
async function fetchRecordedNames(state: State, players: SM.PlayerId[]): Promise<Map<SM.PlayerId, RecordedName>> {
	if (players.length === 0) return new Map()
	try {
		return await state.hooks.fetchRecordedNames(players)
	} catch (err) {
		state.log.warn({ err }, 'failed to fetch recorded player names')
		return new Map()
	}
}

function lackingNoTag(players: Iterable<SM.Player>): SM.PlayerId[] {
	const ids: SM.PlayerId[] = []
	for (const p of players) if (!p.ids.usernameNoTag) ids.push(SM.PlayerIds.getPlayerId(p.ids))
	return ids
}

function withRecordedName<P extends { ids: SM.Player['ids'] }>(player: P, recorded: RecordedName | undefined): P {
	const merged = recorded && player.ids.username ? SM.PlayerIds.mergeRecordedName(recorded, player.ids.username) : undefined
	return merged ? { ...player, ids: { ...player.ids, ...merged } } : player
}
