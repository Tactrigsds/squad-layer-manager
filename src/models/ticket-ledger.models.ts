import type * as DSTR from '@/models/destruction.models'
import type * as GLD from '@/models/game-layer-data.models'
import type * as SM from '@/models/squad.models'

// Confirms FOB radio destructions against the ticket polls. A radio whose bleed runs out unrepaired is only a
// candidate, since a repair is not logged. It is recorded once its team's tickets show the RADIO_TICKET_COST the game
// takes when a radio bleeds out.
//
// Between the last poll before the radio's deadline and the first one after, the team's ticket change is reduced by
// what the log and the flags account for: deaths, vehicles by their ticketValue, capture gains, mercy bleed and the flag
// bleed learned so far. What remains must be the radios' cost, within a tolerance that a radio's 20 tickets leave room
// for. A window no wider than MAX_WINDOW_MS holds at most one flag bleed tick, which cannot reach a radio's cost outside
// Skirmish. In Skirmish a tick with four flags lost can, if it lands in the window of a radio that was repaired before
// the ledger learned the bleed. A friendly dismantling a radio costs nothing, and leaves nothing to confirm.
//
// Mercy bleed runs from the enemy's capture of one of a team's first flags (GLD.Objectives.firstFlags) until the team
// neutralizes it. Flags fall in lattice order, so that capture leaves the enemy holding every flag. Mercy bleed ticks
// at the end of each interval, counted from when it starts, and not at the instant it stops.
//
// Flag bleed ticks on one clock for the whole match, whatever the captures: 1 per lost flag a minute in AAS, none in
// RAAS and Invasion, and 5 per lost flag in Skirmish. Its clock and each team's rate are learned from the polls, as
// below.
//
// onPoll also reports every ticket change between consecutive polls that falls outside the explained range.
//
// Inference. A server whose log has no capture lines still moves the tickets, and in a scored gamemode the polls are
// enough to infer the flags. Nothing else raises a team's tickets, so a gain the log does not explain is
// captures, as many of each captureTickets variant as add up to it. The window after an enemy capture that shows a
// team losing a tick each interval is mercy bleed starting, and a window short of the ticks the open bleed predicts is
// it stopping. Flag bleed is found from two ticks of the same size a clock interval apart, each in a window after one
// that lost nothing unexplained, which fix the clock to the overlap of their windows. Each later window that may hold
// a tick narrows the clock further. A team's rate changes at a tick when a capture happened since the last tick, or
// when two ticks in a row disagree with it by the same amount. Inferred captures and mercy bleed stop once the server
// is seen to send capture lines.
//
// A radio dug down with shovels logs no damage, so it never becomes a candidate. A window that leaves a team a radio's
// cost unexplained, while the team has a radio placed and no candidate pending, is read as that many radios lost.
// Layers whose flag bleed tick can reach a radio's cost (Skirmish) are left out.

export const RADIO_TICKET_COST = 20

// BP_KillDeathRuleset takes 1 per death and 2 per commander death
const DEATH_TICKET_COST = 1
const COMMANDER_DEATH_TICKET_COST = 2

// polls further apart than this leave a radio unconfirmed, as an RCON gap could hide anything. Bleed is not learned
// from them either.
const MAX_WINDOW_MS = 10_000

// for losses logged near the window's edge that the poll counted on the other side, and the death of a commander
// named before SLM was watching
const RADIO_TOLERANCE = 3

// the most a window may lose beyond its radios: bleed (see the module header) and RADIO_TOLERANCE
const MAX_UNTRACKED_LOSS = MAX_WINDOW_MS / 1000 + 5 + RADIO_TOLERANCE

// how long a candidate waits for a poll to settle it, through RCON outages and polls without tickets
const CANDIDATE_TTL_MS = 30_000

// the most flags one team can have lost at a flag bleed tick, for the largest tick a layer's bleed can take
const MAX_FLAGS_LOST = 10

// how far a gain may be from a sum of capture gains, for the deaths the log places on the other side of a poll
const CAPTURE_TOLERANCE = 3

// the most captures one window is read as holding
const MAX_CAPTURES_PER_WINDOW = 3

export const GAMEMODES = ['RAAS', 'FRAAS', 'AAS', 'Invasion', 'Skirmish']

type Poll = { polledAt: number; time: number; tickets: SM.Tickets }

// the half-open span (start, end] between two polls' snapshots
type Window = { start: number; end: number }

// tickets null for a loss whose cost is unknown (a HAB, an emplacement, a vehicle missing from the layer data),
// which leaves its team's window unsettleable. teamId null for a loss whose team is unknown, which leaves both.
export type Loss = { time: number; teamId: SM.TeamId | null; tickets: number | null }

type Candidate = DSTR.Destruction & { deadline: number; teamId: SM.TeamId | null }

export type Confirmation = DSTR.Destruction & { teamId: SM.TeamId }

// end null while the team still bleeds. inferred for a span the polls opened rather than a capture line.
type MercySpan = { start: number; end: number | null; inferred: boolean }

// A tick of the flag bleed clock falls in (lo, hi], or that span moved by any number of intervals.
type FlagClock = { lo: number; hi: number }

type FlagBleed = {
	clock: FlagClock | null
	// whether a tick has fallen where the clock put it, which keeps the clock when both rates drop to 0
	clockConfirmed: boolean
	// tickets per tick, by team
	rates: [number, number]
	// by team, the change to its rate the last tick showed without a capture to account for it
	pending: [number | null, number | null]
	// by team, windows that lost a whole number of ticks nothing explains, before the clock is known
	candidates: [(Window & { tickets: number })[], (Window & { tickets: number })[]]
	lastTickAt: number | null
}

// by team, what the last window left unexplained, for a bleed that started before the window it shows in
type Residual = Window & { loss: number }

export type State = {
	matchId: number | null
	objectives: GLD.Objectives | null
	// a scored gamemode, whose tickets the ledger infers flags from
	infers: boolean
	roundEnded: boolean
	// whether this server has sent a capture line since SLM started. Never reset, since it is about the server.
	serverSendsFlagEvents: boolean
	polls: Poll[]
	losses: Loss[]
	candidates: Candidate[]
	// by flag name, the team a neutral flag was last neutralized from. A precapped flag is neutralized before its first
	// capture too, so this covers flags that start owned.
	neutralizedFrom: Map<string, SM.TeamId>
	mercy: [MercySpan[], MercySpan[]]
	flagBleed: FlagBleed
	// by capturing team, the window of its latest inferred capture
	lastInferredCapture: [Window | null, Window | null]
	lastCaptureAt: number | null
	lastResidual: [Residual | null, Residual | null]
	// by team, radios placed this match and not yet confirmed or inferred lost
	liveRadios: [number, number]
}

function initFlagBleed(): FlagBleed {
	return { clock: null, clockConfirmed: false, rates: [0, 0], pending: [null, null], candidates: [[], []], lastTickAt: null }
}

export function init(): State {
	return {
		matchId: null,
		objectives: null,
		infers: false,
		roundEnded: false,
		serverSendsFlagEvents: false,
		polls: [],
		losses: [],
		candidates: [],
		neutralizedFrom: new Map(),
		mercy: [[], []],
		flagBleed: initFlagBleed(),
		lastInferredCapture: [null, null],
		lastCaptureAt: null,
		lastResidual: [null, null],
		liveRadios: [0, 0],
	}
}

export function resetForMatch(state: State, matchId: number, objectives: GLD.Objectives | null, infers: boolean) {
	state.matchId = matchId
	state.objectives = objectives
	state.infers = infers
	state.roundEnded = false
	state.polls = []
	state.losses = []
	state.candidates = []
	state.neutralizedFrom = new Map()
	state.mercy = [[], []]
	state.flagBleed = initFlagBleed()
	state.lastInferredCapture = [null, null]
	state.lastCaptureAt = null
	state.lastResidual = [null, null]
	state.liveRadios = [0, 0]
}

function enemyOf(teamId: SM.TeamId): SM.TeamId {
	return teamId === 1 ? 2 : 1
}

function isFirstFlagOf(state: State, teamId: SM.TeamId, flagName: string) {
	return state.objectives?.firstFlags?.[`team${teamId}`].includes(flagName) ?? false
}

export function onFlagCaptured(state: State, event: { time: number; flagName: string; teamId: SM.TeamId }) {
	state.serverSendsFlagEvents = true
	state.lastCaptureAt = event.time
	const tickets = state.objectives?.captureTickets
	if (tickets) {
		const fromOpponent = state.neutralizedFrom.get(event.flagName) === enemyOf(event.teamId)
		const gain = fromOpponent ? tickets.gain : tickets.initialNeutralGain
		const loss = fromOpponent ? tickets.loss : (tickets.initialNeutralLoss ?? 0)
		if (gain !== 0) state.losses.push({ time: event.time, teamId: event.teamId, tickets: -gain })
		if (loss !== 0) state.losses.push({ time: event.time, teamId: enemyOf(event.teamId), tickets: loss })
	}
	state.neutralizedFrom.delete(event.flagName)
	const loser = enemyOf(event.teamId)
	const spans = state.mercy[loser - 1]
	if (isFirstFlagOf(state, loser, event.flagName) && spans.at(-1)?.end !== null) {
		spans.push({ start: event.time, end: null, inferred: false })
	}
}

export function onFlagNeutralized(state: State, event: { time: number; flagName: string; teamId: SM.TeamId; previousTeamId: SM.TeamId }) {
	state.serverSendsFlagEvents = true
	state.neutralizedFrom.set(event.flagName, event.previousTeamId)
	const open = state.mercy[event.teamId - 1].at(-1)
	if (open && open.end === null && isFirstFlagOf(state, event.teamId, event.flagName)) open.end = event.time
}

// the bleeding stops with the round
export function onRoundEnded(state: State, time: number) {
	state.roundEnded = true
	for (const spans of state.mercy) {
		const open = spans.at(-1)
		if (open && open.end === null) open.end = time
	}
}

// a victim the roster cannot place is charged as any player
export function deathTicketCost(victim: Pick<SM.Player, 'isCommander'> | null): number {
	return victim?.isCommander ? COMMANDER_DEATH_TICKET_COST : DEATH_TICKET_COST
}

export function onLoss(state: State, loss: Loss) {
	state.losses.push(loss)
}

export function onRadioPlaced(state: State, teamId: SM.TeamId) {
	state.liveRadios[teamId - 1]++
}

function onRadiosLost(state: State, teamId: SM.TeamId, count: number) {
	state.liveRadios[teamId - 1] = Math.max(0, state.liveRadios[teamId - 1] - count)
}

export function addCandidate(state: State, candidate: Candidate) {
	state.candidates.push(candidate)
}

// a poll's snapshot is taken somewhere between its request and its reply
function snapshotMid(poll: Poll) {
	return (poll.polledAt + poll.time) / 2
}

// What the log and the bleed account for of the team's ticket change between two polls, a gain counting as a negative
// loss. `explained` is null when the window holds a loss of unknown cost or team.
function accountFor(state: State, teamId: SM.TeamId, from: Poll, to: Poll): { change: number; explained: number | null } {
	const change = from.tickets[teamId - 1] - to.tickets[teamId - 1]
	return { change, explained: explainedIn(state, teamId, { start: snapshotMid(from), end: snapshotMid(to) }) }
}

function explainedIn(state: State, teamId: SM.TeamId, w: Window): number | null {
	let logged = 0
	for (const loss of state.losses) {
		if (loss.time <= w.start || loss.time > w.end) continue
		if (loss.teamId !== null && loss.teamId !== teamId) continue
		if (loss.teamId === null || loss.tickets === null) return null
		logged += loss.tickets
	}
	return logged + mercyBleed(state, teamId, w) + flagBleed(state, teamId, w)
}

// the team's loss across the window that nothing accounts for, or null when it cannot be worked out
function residualIn(state: State, teamId: SM.TeamId, from: Poll, to: Poll): number | null {
	const { change, explained } = accountFor(state, teamId, from, to)
	return explained === null ? null : change - explained
}

function mercyInterval(state: State): number | null {
	const rule = state.objectives?.mercyBleed
	return rule && rule.tickets !== 0 ? rule.intervalSeconds * 1000 : null
}

function mercyBleed(state: State, teamId: SM.TeamId, w: Window): number {
	const interval = mercyInterval(state)
	if (interval === null) return 0
	const perTick = -state.objectives!.mercyBleed!.tickets
	let bleed = 0
	for (const span of state.mercy[teamId - 1]) bleed += ticksBetween(span, interval, w) * perTick
	return bleed
}

// the ticks of a bleed span that fall in the window
function ticksBetween(span: MercySpan, interval: number, w: Window): number {
	// the last tick at or before the window's end, and before the span's end
	const lastByWindow = Math.floor((w.end - span.start) / interval)
	const last = span.end === null ? lastByWindow : Math.min(lastByWindow, Math.ceil((span.end - span.start) / interval) - 1)
	// the first tick after the window's start, never the span's start itself
	const first = Math.max(1, Math.floor((w.start - span.start) / interval) + 1)
	return Math.max(0, last - first + 1)
}

function flagInterval(state: State): number | null {
	const rule = state.objectives?.flagBleed
	return rule && rule.tickets !== 0 ? rule.intervalSeconds * 1000 : null
}

function flagBleed(state: State, teamId: SM.TeamId, w: Window): number {
	const { clock, rates } = state.flagBleed
	const interval = flagInterval(state)
	if (!clock || interval === null || rates[teamId - 1] === 0) return 0
	return clockTicks(clock, interval, w) * rates[teamId - 1]
}

// the clock's ticks in the window, taking each at the middle of where it may fall
function clockTicks(clock: FlagClock, interval: number, w: Window): number {
	const mid = (clock.lo + clock.hi) / 2
	return Math.floor((w.end - mid) / interval) - Math.floor((w.start - mid) / interval)
}

// Where the clock's tick nearest the window's end may fall, (lo, hi], against the window: wholly inside it, wholly
// outside it, or across its edge. A window wider than an interval is not compared.
function clockRelation(clock: FlagClock, interval: number, w: Window): { relation: 'in' | 'out' | 'maybe'; lo: number; hi: number } {
	const k = Math.floor((w.end - clock.lo) / interval)
	const lo = clock.lo + k * interval
	const hi = clock.hi + k * interval
	if (hi <= w.start || lo >= w.end) return { relation: 'out', lo, hi }
	if (lo >= w.start && hi <= w.end) return { relation: 'in', lo, hi }
	return { relation: 'maybe', lo, hi }
}

function coversRadios(loss: number | null, radios: number): boolean {
	if (loss === null) return false
	const cost = radios * RADIO_TICKET_COST
	return loss >= cost - RADIO_TOLERANCE && loss <= cost + MAX_UNTRACKED_LOSS
}

// A team's ticket change between consecutive polls that the log and the flags do not account for, or that falls in a
// window holding a loss of unknown cost. Anything the ledger misses lands here.
export type Unaccounted = {
	teamId: SM.TeamId
	from: number
	to: number
	// tickets lost, negative for a gain
	change: number
	explained: number | null
}

// a capture worked out from a gain, at the end of the window it fell in
export type InferredCapture = { teamId: SM.TeamId; fromOpponent: boolean; window: Window }

// radios lost with no damage logged, at the end of the window they fell in
export type InferredRadioLoss = { teamId: SM.TeamId; count: number; window: Window }

export type Inference = {
	captures: InferredCapture[]
	radios: InferredRadioLoss[]
	// time is the estimated tick the bleed started on or stopped after
	mercy: { teamId: SM.TeamId; started: boolean; time: number }[]
	flagBleed: { teamId: SM.TeamId; rate: number }[]
	flagClock: FlagClock | null
}

export type PollOutcome = { confirmed: Confirmation[]; unaccounted: Unaccounted[]; inferred: Inference }

// Records a poll. Returns the candidates it confirms, what it infers of the flags, and what the log does not account
// for since the previous poll. A candidate is settled, confirmed or not, by the first poll whose snapshot is certainly
// after its deadline.
export function onPoll(state: State, poll: Poll): PollOutcome {
	const previous = state.polls.at(-1)
	const inferred: Inference = { captures: [], radios: [], mercy: [], flagBleed: [], flagClock: null }
	if (previous && state.infers && !state.roundEnded) infer(state, previous, poll, inferred)
	const confirmed = settleCandidates(state, poll)
	const unaccounted: Unaccounted[] = []
	if (previous) {
		for (const teamId of [1, 2] as const) {
			const { change, explained } = accountFor(state, teamId, previous, poll)
			if (explained !== null && change === explained) continue
			if (explained === null && change === 0) continue
			unaccounted.push({ teamId, from: snapshotMid(previous), to: snapshotMid(poll), change, explained })
		}
	}
	return { confirmed, unaccounted, inferred }
}

function infer(state: State, from: Poll, to: Poll, out: Inference) {
	const w = { start: snapshotMid(from), end: snapshotMid(to) }
	// before flag bleed, which would read a radio's cost as its rate changing
	inferRadioLosses(state, from, to, w, out)
	if (!state.serverSendsFlagEvents) {
		inferCaptures(state, from, to, w, out)
		for (const teamId of [1, 2] as const) inferMercy(state, teamId, residualIn(state, teamId, from, to), w, out)
	}
	if (w.end - w.start <= MAX_WINDOW_MS) inferFlagBleed(state, from, to, w, out)
	for (const teamId of [1, 2] as const) {
		const loss = residualIn(state, teamId, from, to)
		state.lastResidual[teamId - 1] = loss === null ? null : { ...w, loss }
	}
}

function inferCaptures(state: State, from: Poll, to: Poll, w: Window, out: Inference) {
	const tickets = state.objectives?.captureTickets
	if (!tickets) return
	for (const teamId of [1, 2] as const) {
		const { change, explained } = accountFor(state, teamId, from, to)
		// over-counted deaths leave a small negative remainder, but never raise the tickets
		if (explained === null || change >= 0) continue
		const split = splitGain(explained - change, tickets.gain, tickets.initialNeutralGain)
		if (!split) continue
		const enemy = enemyOf(teamId)
		for (const fromOpponent of [...Array<boolean>(split.fromOpponent).fill(true), ...Array<boolean>(split.neutral).fill(false)]) {
			const gain = fromOpponent ? tickets.gain : tickets.initialNeutralGain
			const loss = fromOpponent ? tickets.loss : (tickets.initialNeutralLoss ?? 0)
			state.losses.push({ time: w.end, teamId, tickets: -gain })
			if (loss !== 0) state.losses.push({ time: w.end, teamId: enemy, tickets: loss })
			out.captures.push({ teamId, fromOpponent, window: w })
		}
		state.lastInferredCapture[teamId - 1] = w
		state.lastCaptureAt = w.end
	}
}

function inferRadioLosses(state: State, from: Poll, to: Poll, w: Window, out: Inference) {
	if (w.end - w.start > MAX_WINDOW_MS) return
	const perFlag = -(state.objectives?.flagBleed?.tickets ?? 0)
	if (perFlag * MAX_FLAGS_LOST >= RADIO_TICKET_COST - RADIO_TOLERANCE) return
	for (const teamId of [1, 2] as const) {
		const live = state.liveRadios[teamId - 1]
		if (live === 0) continue
		// a pending candidate's own poll settles this loss
		if (state.candidates.some((c) => c.teamId === teamId || c.teamId === null)) continue
		const loss = residualIn(state, teamId, from, to)
		if (loss === null) continue
		const count = Math.min(live, Math.floor((loss + RADIO_TOLERANCE) / RADIO_TICKET_COST))
		if (count === 0 || !coversRadios(loss, count)) continue
		state.losses.push({ time: w.end, teamId, tickets: count * RADIO_TICKET_COST })
		onRadiosLost(state, teamId, count)
		out.radios.push({ teamId, count, window: w })
	}
}

// the fewest captures of each variant whose gains add up to `gain`, within CAPTURE_TOLERANCE
function splitGain(gain: number, fullGain: number, neutralGain: number): { fromOpponent: number; neutral: number } | null {
	let best: { fromOpponent: number; neutral: number; count: number; error: number } | null = null
	for (let fromOpponent = 0; fromOpponent <= (fullGain > 0 ? MAX_CAPTURES_PER_WINDOW : 0); fromOpponent++) {
		for (let neutral = 0; neutral <= (neutralGain > 0 ? MAX_CAPTURES_PER_WINDOW - fromOpponent : 0); neutral++) {
			const count = fromOpponent + neutral
			if (count === 0) continue
			const error = Math.abs(fromOpponent * fullGain + neutral * neutralGain - gain)
			if (error > CAPTURE_TOLERANCE) continue
			if (!best || count < best.count || (count === best.count && error < best.error)) best = { fromOpponent, neutral, count, error }
		}
	}
	return best && { fromOpponent: best.fromOpponent, neutral: best.neutral }
}

// `loss` is what the window leaves unexplained for the team, with any open span's ticks already counted
function inferMercy(state: State, teamId: SM.TeamId, loss: number | null, w: Window, out: Inference) {
	const interval = mercyInterval(state)
	if (interval === null || loss === null) return
	const ticks = Math.round(loss / -state.objectives!.mercyBleed!.tickets)
	const spans = state.mercy[teamId - 1]
	const last = spans.at(-1)

	if (last && last.end === null) {
		// a real span is the capture lines' to close. A shortfall of one tick is as likely an over-counted death.
		if (!last.inferred || ticks > -2) return
		const kept = Math.max(0, ticksBetween(last, interval, w) + ticks)
		const first = Math.max(1, Math.floor((w.start - last.start) / interval) + 1)
		last.end = last.start + (first + kept - 1) * interval + interval / 2
		out.mercy.push({ teamId, started: false, time: last.end })
		return
	}

	const windowTicks = Math.floor((w.end - w.start) / interval)
	// a span closed by over-counted deaths shows as the bleed going on in the window after
	if (last?.inferred && last.end !== null && last.end > w.start - 2 * MAX_WINDOW_MS && ticks >= Math.max(2, windowTicks - 1)) {
		last.end = null
		out.mercy.push({ teamId, started: true, time: last.start })
		return
	}

	if (ticks < 2) return
	const capture = state.lastInferredCapture[enemyOf(teamId) - 1]
	if (!capture) return
	// a bleed that began in the window before shows in both
	const previous = state.lastResidual[teamId - 1]
	const earlier = previous && previous.end === w.start && previous.loss > 0 ? previous.loss / -state.objectives!.mercyBleed!.tickets : 0
	const start = w.end - (ticks + Math.round(earlier) + 0.5) * interval
	if (start < capture.start - interval || start > capture.end + interval) return
	spans.push({ start, end: null, inferred: true })
	out.mercy.push({ teamId, started: true, time: start })
}

function inferFlagBleed(state: State, from: Poll, to: Poll, w: Window, out: Inference) {
	const interval = flagInterval(state)
	if (interval === null) return
	const perTick = -state.objectives!.flagBleed!.tickets
	const fb = state.flagBleed

	if (!fb.clock) {
		for (const teamId of [1, 2] as const) {
			const loss = residualIn(state, teamId, from, to)
			if (loss === null || loss <= 0 || loss % perTick !== 0) continue
			// a tick stands alone, where mercy bleed and a stream of missed deaths run on
			const before = state.lastResidual[teamId - 1]
			if (!before || before.end !== w.start || before.loss !== 0) continue
			const candidates = fb.candidates[teamId - 1].filter((c) => c.end > w.end - 2 * interval)
			fb.candidates[teamId - 1] = candidates
			const pair = candidates.find((c) => c.tickets === loss && c.start + interval < w.end && c.end + interval > w.start)
			if (!pair) {
				candidates.push({ ...w, tickets: loss })
				continue
			}
			fb.clock = { lo: Math.max(pair.start + interval, w.start), hi: Math.min(pair.end + interval, w.end) }
			fb.clockConfirmed = false
			fb.rates[teamId - 1] = loss
			fb.candidates = [[], []]
			fb.lastTickAt = w.end
			out.flagClock = fb.clock
			out.flagBleed.push({ teamId, rate: loss })
			return
		}
		return
	}

	const at = clockRelation(fb.clock, interval, w)
	if (at.relation === 'out') return

	// what each team's loss would be off by if the tick fell in the window, and if it did not
	const withTick = clockTicks(fb.clock, interval, w) === 1
	const offBy = ([1, 2] as const).map((teamId) => {
		const loss = residualIn(state, teamId, from, to)
		if (loss === null) return null
		const rate = fb.rates[teamId - 1]
		return withTick ? { ifTick: loss, ifNone: loss + rate } : { ifTick: loss - rate, ifNone: loss }
	})

	let ticked = at.relation === 'in'
	if (at.relation === 'maybe') {
		const known = offBy.filter((o, i) => o !== null && fb.rates[i] > 0) as { ifTick: number; ifNone: number }[]
		if (known.length === 0) return
		const errTick = known.reduce((sum, o) => sum + Math.abs(o.ifTick), 0)
		const errNone = known.reduce((sum, o) => sum + Math.abs(o.ifNone), 0)
		if (errTick === errNone) return
		ticked = errTick < errNone
		const shift = fb.clock.lo - at.lo
		if (ticked) fb.clock = { lo: Math.max(at.lo, w.start) + shift, hi: Math.min(at.hi, w.end) + shift }
		// the tick missed the window, so it fell on whichever side of it the clock still reaches, if only one
		else if (at.lo < w.start && at.hi <= w.end) fb.clock = { lo: at.lo + shift, hi: w.start + shift }
		else if (at.hi > w.end && at.lo >= w.start) fb.clock = { lo: w.end + shift, hi: at.hi + shift }
		out.flagClock = fb.clock
		// the maybe window only fixed the clock; a rate change waits for a window certain to hold a tick
		if (ticked) fb.lastTickAt = w.end
		return
	}
	if (!ticked) return

	const captured = state.lastCaptureAt !== null && fb.lastTickAt !== null && state.lastCaptureAt > fb.lastTickAt - MAX_WINDOW_MS
	fb.lastTickAt = w.end
	for (const teamId of [1, 2] as const) {
		const o = offBy[teamId - 1]
		if (!o) continue
		const delta = o.ifTick
		if (delta === 0) {
			fb.pending[teamId - 1] = null
			if (fb.rates[teamId - 1] > 0) fb.clockConfirmed = true
			continue
		}
		if (delta % perTick !== 0) continue
		if (!captured && fb.pending[teamId - 1] !== delta) {
			fb.pending[teamId - 1] = delta
			continue
		}
		fb.pending[teamId - 1] = null
		fb.rates[teamId - 1] = Math.max(0, fb.rates[teamId - 1] + delta)
		out.flagBleed.push({ teamId, rate: fb.rates[teamId - 1] })
	}
	// a clock no tick has borne out was locked from two unexplained losses that only looked a minute apart
	if (!fb.clockConfirmed && fb.rates[0] === 0 && fb.rates[1] === 0) {
		fb.clock = null
		fb.lastTickAt = null
		fb.pending = [null, null]
	}
}

function settleCandidates(state: State, poll: Poll): Confirmation[] {
	const settling = state.candidates.filter((c) => poll.polledAt > c.deadline)
	state.candidates = state.candidates.filter((c) => poll.polledAt <= c.deadline && poll.time - c.deadline < CANDIDATE_TTL_MS)

	// the newest poll whose snapshot is certainly before every settling deadline
	const firstDeadline = Math.min(...settling.map((c) => c.deadline))
	const baseline = state.polls.findLast((p) => p.time <= firstDeadline)

	state.polls.push(poll)
	const horizon = poll.time - CANDIDATE_TTL_MS - MAX_WINDOW_MS
	state.polls = state.polls.filter((p) => p.time >= horizon)
	state.losses = state.losses.filter((l) => l.time >= horizon)
	pruneMercy(state, horizon)

	if (settling.length === 0 || !baseline || poll.time - baseline.polledAt > MAX_WINDOW_MS) return []

	const losses = [residualIn(state, 1, baseline, poll), residualIn(state, 2, baseline, poll)]
	const confirmed: Confirmation[] = []
	const remaining = [...losses]
	for (const teamId of [1, 2] as const) {
		const radios = settling.filter((c) => c.teamId === teamId)
		if (radios.length === 0) continue
		if (!coversRadios(losses[teamId - 1], radios.length)) {
			remaining[teamId - 1] = null
			continue
		}
		remaining[teamId - 1]! -= radios.length * RADIO_TICKET_COST
		for (const { deadline: _, teamId: __, ...destruction } of radios) confirmed.push({ ...destruction, teamId })
	}

	// a radio whose blueprint names no faction is the one team's whose remaining loss covers it, when only one's does
	const unowned = settling.filter((c) => c.teamId === null)
	if (unowned.length === 1) {
		const teams = ([1, 2] as const).filter((t) => coversRadios(remaining[t - 1], 1))
		if (teams.length === 1) {
			const { deadline: _, teamId: __, ...destruction } = unowned[0]
			confirmed.push({ ...destruction, teamId: teams[0] })
		}
	}
	// a later window that reaches back over a confirmed radio's deadline must not count its cost again
	for (const { actor, teamId } of confirmed) {
		const { deadline } = settling.find((c) => c.actor === actor)!
		state.losses.push({ time: deadline, teamId, tickets: RADIO_TICKET_COST })
		onRadiosLost(state, teamId, 1)
	}
	return confirmed
}

function pruneMercy(state: State, horizon: number) {
	for (const spans of state.mercy) {
		// the last span stays, so an inferred one closed too early can reopen
		while (spans.length > 1 && spans[0].end !== null && spans[0].end < horizon) spans.shift()
	}
}
