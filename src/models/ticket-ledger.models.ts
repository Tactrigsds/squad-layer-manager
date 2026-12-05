import type * as DSTR from '@/models/destruction.models'
import type * as GLD from '@/models/game-layer-data.models'
import type * as SM from '@/models/squad.models'

// Confirms FOB radio destructions against the ticket polls. A radio whose bleed runs out unrepaired is only a
// candidate, since a repair is not logged. It is recorded once its team's tickets show the RADIO_TICKET_COST the game
// takes when a radio bleeds out.
//
// Between the last poll before the radio's deadline and the first one after, the team's ticket change is reduced by
// what the log and the flags account for: deaths, vehicles by their ticketValue, capture gains and mercy bleed. What
// remains must be the radios' cost, within a tolerance that a radio's 20 tickets leave room for. The one loss left
// untracked is flag bleed, which ticks once a minute: 1 per lost flag in AAS, none in RAAS and Invasion, and 5 per lost
// flag in Skirmish. A window no wider than MAX_WINDOW_MS holds at most one tick, which cannot reach a radio's cost
// outside Skirmish. In Skirmish a tick with four flags lost can, if it lands in the window of a radio that was repaired.
// A friendly dismantling a radio costs nothing, and leaves nothing to confirm.
//
// Mercy bleed runs from the enemy's capture of one of a team's first flags (GLD.Objectives.firstFlags) until the team
// neutralizes it. Flags fall in lattice order, so that capture leaves the enemy holding every flag. Every bleed ticks at
// the end of each interval, counted from when it starts, and not at the instant it stops.
//
// onPoll also reports every ticket change between consecutive polls that falls outside the explained range.

export const RADIO_TICKET_COST = 20

// BP_KillDeathRuleset takes 1 per death and 2 per commander death
const DEATH_TICKET_COST = 1
const COMMANDER_DEATH_TICKET_COST = 2

// polls further apart than this leave a radio unconfirmed, as an RCON gap could hide anything
const MAX_WINDOW_MS = 10_000

// for losses logged near the window's edge that the poll counted on the other side, and the death of a commander
// named before SLM was watching
const RADIO_TOLERANCE = 3

// the most a window may lose beyond its radios: bleed (see the module header) and RADIO_TOLERANCE
const MAX_UNTRACKED_LOSS = MAX_WINDOW_MS / 1000 + 5 + RADIO_TOLERANCE

// how long a candidate waits for a poll to settle it, through RCON outages and polls without tickets
const CANDIDATE_TTL_MS = 30_000

export const GAMEMODES = ['RAAS', 'FRAAS', 'AAS', 'Invasion', 'Skirmish']

type Poll = { polledAt: number; time: number; tickets: SM.Tickets }

// tickets null for a loss whose cost is unknown (a HAB, an emplacement, a vehicle missing from the layer data),
// which leaves its team's window unsettleable. teamId null for a loss whose team is unknown, which leaves both.
export type Loss = { time: number; teamId: SM.TeamId | null; tickets: number | null }

type Candidate = DSTR.Destruction & { deadline: number; teamId: SM.TeamId | null }

export type Confirmation = DSTR.Destruction & { teamId: SM.TeamId }

// end null while the team still bleeds
type MercySpan = { start: number; end: number | null }

export type State = {
	matchId: number | null
	objectives: GLD.Objectives | null
	polls: Poll[]
	losses: Loss[]
	candidates: Candidate[]
	// by flag name, the team a neutral flag was last neutralized from. A precapped flag is neutralized before its first
	// capture too, so this covers flags that start owned.
	neutralizedFrom: Map<string, SM.TeamId>
	mercy: [MercySpan[], MercySpan[]]
}

export function init(): State {
	return { matchId: null, objectives: null, polls: [], losses: [], candidates: [], neutralizedFrom: new Map(), mercy: [[], []] }
}

export function resetForMatch(state: State, matchId: number, objectives: GLD.Objectives | null) {
	state.matchId = matchId
	state.objectives = objectives
	state.polls = []
	state.losses = []
	state.candidates = []
	state.neutralizedFrom = new Map()
	state.mercy = [[], []]
}

function enemyOf(teamId: SM.TeamId): SM.TeamId {
	return teamId === 1 ? 2 : 1
}

function isFirstFlagOf(state: State, teamId: SM.TeamId, flagName: string) {
	return state.objectives?.firstFlags?.[`team${teamId}`].includes(flagName) ?? false
}

export function onFlagCaptured(state: State, event: { time: number; flagName: string; teamId: SM.TeamId }) {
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
		spans.push({ start: event.time, end: null })
	}
}

export function onFlagNeutralized(state: State, event: { time: number; flagName: string; teamId: SM.TeamId; previousTeamId: SM.TeamId }) {
	state.neutralizedFrom.set(event.flagName, event.previousTeamId)
	const open = state.mercy[event.teamId - 1].at(-1)
	if (open && open.end === null && isFirstFlagOf(state, event.teamId, event.flagName)) open.end = event.time
}

// the bleeding stops with the round
export function onRoundEnded(state: State, time: number) {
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
	const start = snapshotMid(from)
	const end = snapshotMid(to)
	const change = from.tickets[teamId - 1] - to.tickets[teamId - 1]
	let logged = 0
	for (const loss of state.losses) {
		if (loss.time <= start || loss.time > end) continue
		if (loss.teamId !== null && loss.teamId !== teamId) continue
		if (loss.teamId === null || loss.tickets === null) return { change, explained: null }
		logged += loss.tickets
	}
	return { change, explained: logged + mercyBleed(state, teamId, start, end) }
}

function mercyBleed(state: State, teamId: SM.TeamId, start: number, end: number): number {
	const rule = state.objectives?.mercyBleed
	if (!rule || rule.tickets === 0) return 0
	const interval = rule.intervalSeconds * 1000
	let bleed = 0
	for (const span of state.mercy[teamId - 1]) {
		bleed += ticksBetween(span, interval, start, end) * -rule.tickets
	}
	return bleed
}

// the ticks of a bleed span that fall in the window (start, end]
function ticksBetween(span: MercySpan, interval: number, start: number, end: number): number {
	// the last tick at or before the window's end, and before the span's end
	const lastByWindow = Math.floor((end - span.start) / interval)
	const last = span.end === null ? lastByWindow : Math.min(lastByWindow, Math.ceil((span.end - span.start) / interval) - 1)
	// the first tick after the window's start, never the span's start itself
	const first = Math.max(1, Math.floor((start - span.start) / interval) + 1)
	return Math.max(0, last - first + 1)
}

// the team's loss across the window that the log does not account for, or null when it cannot be worked out
function unexplainedLoss(state: State, teamId: SM.TeamId, from: Poll, to: Poll): number | null {
	const { change, explained } = accountFor(state, teamId, from, to)
	return explained === null ? null : change - explained
}

function coversRadios(loss: number | null, radios: number): boolean {
	if (loss === null) return false
	const cost = radios * RADIO_TICKET_COST
	return loss >= cost - RADIO_TOLERANCE && loss <= cost + MAX_UNTRACKED_LOSS
}

// A team's ticket change between consecutive polls that the log and the flags do not account for, or that falls in a
// window holding a loss of unknown cost. Flag bleed lands here, and so does anything the ledger misses.
export type Unaccounted = {
	teamId: SM.TeamId
	from: number
	to: number
	// tickets lost, negative for a gain
	change: number
	explained: number | null
}

export type PollOutcome = { confirmed: Confirmation[]; unaccounted: Unaccounted[] }

// Records a poll. Returns the candidates it confirms, and what the log does not account for since the previous poll.
// A candidate is settled, confirmed or not, by the first poll whose snapshot is certainly after its deadline.
export function onPoll(state: State, poll: Poll): PollOutcome {
	const previous = state.polls.at(-1)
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
	return { confirmed, unaccounted }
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

	const losses = [unexplainedLoss(state, 1, baseline, poll), unexplainedLoss(state, 2, baseline, poll)]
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
	}
	return confirmed
}

function pruneMercy(state: State, horizon: number) {
	for (const spans of state.mercy) {
		while (spans.length > 0 && spans[0].end !== null && spans[0].end < horizon) spans.shift()
	}
}
