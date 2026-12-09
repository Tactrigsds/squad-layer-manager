import { describe, expect, it } from 'vitest'

import type * as GLD from '@/models/game-layer-data.models'
import type * as SM from '@/models/squad.models'
import * as TLG from '@/models/ticket-ledger.models'

const CAPTURE_TICKETS = { gain: 50, loss: 0, initialNeutralGain: 20, initialNeutralLoss: 0 }
const MERCY = { tickets: -1, intervalSeconds: 1 }
const RAAS: GLD.Objectives = { captureTickets: CAPTURE_TICKETS, mercyBleed: MERCY }
const AAS: GLD.Objectives = {
	captureTickets: CAPTURE_TICKETS,
	mercyBleed: MERCY,
	flagBleed: { tickets: -1, intervalSeconds: 60, countNeutralizedAsLost: false, overUnevenFlag: false },
}

// What the game takes from each team by time t. Bleeds tick at the end of each interval from their start, and not
// at the instant they stop.
type Truth = {
	captures?: { time: number; teamId: SM.TeamId; gain: number }[]
	mercy?: { teamId: SM.TeamId; start: number; end: number }[]
	// a flag bleed clock ticking at phase + k minutes, taking rate(teamId, tickTime) per tick
	flagBleed?: { phase: number; rate: (teamId: SM.TeamId, tick: number) => number }
	// radios lost with nothing logged
	radios?: { time: number; teamId: SM.TeamId }[]
}

function lostBy(truth: Truth, teamId: SM.TeamId, t: number): number {
	let lost = 0
	for (const c of truth.captures ?? []) if (c.teamId === teamId && c.time <= t) lost -= c.gain
	for (const r of truth.radios ?? []) if (r.teamId === teamId && r.time <= t) lost += TLG.RADIO_TICKET_COST
	for (const m of truth.mercy ?? []) {
		if (m.teamId !== teamId || t <= m.start) continue
		lost += Math.min(Math.floor((t - m.start) / 1000), Math.ceil((m.end - m.start) / 1000) - 1)
	}
	if (truth.flagBleed) {
		for (let tick = truth.flagBleed.phase; tick <= t; tick += 60_000) lost += truth.flagBleed.rate(teamId, tick)
	}
	return lost
}

// polls every `period` from `from` until `until`, each snapshot 50ms before the reply
function run(ledger: TLG.State, truth: Truth, opts: { from: number; until: number; period: number }) {
	const outcomes: TLG.PollOutcome[] = []
	for (let time = opts.from; time <= opts.until; time += opts.period) {
		const mid = time - 50
		const tickets: SM.Tickets = [300 - lostBy(truth, 1, mid), 300 - lostBy(truth, 2, mid)]
		outcomes.push(TLG.onPoll(ledger, { polledAt: time - 100, time, tickets }))
	}
	return {
		captures: outcomes.flatMap((o) =>
			o.inferred.captures.map(({ teamId, fromOpponent, window }) => ({ teamId, fromOpponent, at: window.end })),
		),
		radios: outcomes.flatMap((o) => o.inferred.radios.map(({ teamId, count, window }) => ({ teamId, count, at: window.end }))),
		mercy: outcomes.flatMap((o) => o.inferred.mercy),
		flagBleed: outcomes.flatMap((o) => o.inferred.flagBleed),
		unaccounted: outcomes.flatMap((o) => o.unaccounted),
	}
}

function newLedger(objectives: GLD.Objectives) {
	const ledger = TLG.init()
	TLG.resetForMatch(ledger, 1, objectives, true)
	return ledger
}

describe('ticket ledger inference', () => {
	it('infers a radio lost with nothing logged, for as many radios as the team has placed', () => {
		const ledger = newLedger(AAS)
		TLG.onRadioPlaced(ledger, 2)
		const result = run(
			ledger,
			{
				radios: [
					{ time: 42_000, teamId: 2 },
					{ time: 92_000, teamId: 2 },
				],
				flagBleed: { phase: 30_000, rate: (teamId) => (teamId === 1 ? 2 : 0) },
			},
			{ from: 0, until: 150_000, period: 5000 },
		)
		expect(result.radios).toEqual([{ teamId: 2, count: 1, at: 44_950 }])
		expect(result.unaccounted.filter((u) => u.teamId === 2)).toMatchObject([{ change: 20, explained: 0, to: 94_950 }])
		expect(result.flagBleed).toEqual([{ teamId: 1, rate: 2 }])
	})

	it('infers no radio on a layer whose flag bleed tick can cost as much', () => {
		const skirmish: GLD.Objectives = {
			captureTickets: CAPTURE_TICKETS,
			flagBleed: { tickets: -5, intervalSeconds: 60, countNeutralizedAsLost: true, overUnevenFlag: false },
		}
		const ledger = newLedger(skirmish)
		TLG.onRadioPlaced(ledger, 1)
		const result = run(ledger, { radios: [{ time: 42_000, teamId: 1 }] }, { from: 0, until: 60_000, period: 5000 })
		expect(result.radios).toEqual([])
		expect(result.unaccounted).toMatchObject([{ teamId: 1, change: 20 }])
	})

	it('infers each capture from its gain, and mercy bleed from the enemy capture that starts it until it stops', () => {
		const ledger = newLedger(RAAS)
		const result = run(
			ledger,
			{
				captures: [
					{ time: 12_000, teamId: 2, gain: 20 },
					{ time: 31_000, teamId: 1, gain: 20 },
					{ time: 102_000, teamId: 2, gain: 50 },
					// two in one window
					{ time: 171_000, teamId: 1, gain: 50 },
					{ time: 173_000, teamId: 1, gain: 20 },
				],
				mercy: [{ teamId: 1, start: 102_000, end: 140_500 }],
			},
			{ from: 0, until: 200_000, period: 5000 },
		)
		expect(result.captures).toEqual([
			{ teamId: 2, fromOpponent: false, at: 14_950 },
			{ teamId: 1, fromOpponent: false, at: 34_950 },
			{ teamId: 2, fromOpponent: true, at: 104_950 },
			{ teamId: 1, fromOpponent: true, at: 174_950 },
			{ teamId: 1, fromOpponent: false, at: 174_950 },
		])
		expect(result.mercy.map(({ teamId, started }) => ({ teamId, started }))).toEqual([
			{ teamId: 1, started: true },
			{ teamId: 1, started: false },
		])
		expect(result.unaccounted).toEqual([])
	})

	it('reads deaths counted that cost nothing as no capture, and reopens a mercy bleed they cut short', () => {
		const ledger = newLedger(RAAS)
		const truth: Truth = { captures: [{ time: 2000, teamId: 2, gain: 50 }], mercy: [{ teamId: 1, start: 2000, end: 60_000 }] }
		run(ledger, truth, { from: 0, until: 20_000, period: 5000 })
		// four deaths in the log that the tickets never showed
		for (const time of [21_000, 22_000, 23_000, 24_000]) TLG.onLoss(ledger, { time, teamId: 1, tickets: 1 })
		TLG.onLoss(ledger, { time: 21_000, teamId: 2, tickets: 3 })
		const result = run(ledger, truth, { from: 25_000, until: 40_000, period: 5000 })
		expect(result.captures).toEqual([])
		expect(result.mercy.map(({ started }) => started)).toEqual([false, true])
		expect(result.unaccounted).toEqual([{ teamId: 2, from: 19_950, to: 24_950, change: 0, explained: 3 }])
	})

	it('stops inferring flags once the server sends a capture line', () => {
		const ledger = newLedger(RAAS)
		run(ledger, {}, { from: 0, until: 5000, period: 5000 })
		TLG.onFlagCaptured(ledger, { time: 6000, flagName: 'Fruit Farm', teamId: 1 })
		const result = run(
			ledger,
			{
				captures: [
					{ time: 6000, teamId: 1, gain: 20 },
					{ time: 12_000, teamId: 2, gain: 20 },
				],
			},
			{
				from: 10_000,
				until: 15_000,
				period: 5000,
			},
		)
		expect(result.captures).toEqual([])
		expect(result.unaccounted).toEqual([{ teamId: 2, from: 9950, to: 14_950, change: -20, explained: 0 }])
	})

	it('learns the flag bleed clock from two ticks a minute apart, and follows the rate up with each capture', () => {
		const ledger = newLedger(AAS)
		const truth: Truth = {
			captures: [
				{ time: 30_000, teamId: 2, gain: 50 },
				{ time: 250_000, teamId: 2, gain: 50 },
			],
			// a tick the windows cut across at a different place each minute
			flagBleed: { phase: 7300, rate: (teamId, tick) => (teamId === 1 ? (tick > 250_000 ? 2 : tick > 30_000 ? 1 : 0) : 0) },
		}
		const result = run(ledger, truth, { from: 0, until: 900_000, period: 5200 })
		expect(result.captures.map(({ teamId, fromOpponent }) => ({ teamId, fromOpponent }))).toEqual([
			{ teamId: 2, fromOpponent: true },
			{ teamId: 2, fromOpponent: true },
		])
		expect(result.flagBleed).toEqual([
			{ teamId: 1, rate: 1 },
			{ teamId: 1, rate: 2 },
		])
		// only the first tick, before there is a clock to explain it
		expect(result.unaccounted).toHaveLength(1)
		expect(result.unaccounted[0]).toMatchObject({ teamId: 1, change: 1, explained: 0 })
		expect(ledger.flagBleed.clock!.hi - ledger.flagBleed.clock!.lo).toBeLessThan(1000)
	})

	it('does not take a lasting rate change from a death the log missed at a tick', () => {
		const ledger = newLedger(AAS)
		const truth: Truth = {
			captures: [{ time: 30_000, teamId: 2, gain: 50 }],
			flagBleed: { phase: 7300, rate: (t, tick) => (t === 1 && tick > 30_000 ? 1 : 0) },
		}
		run(ledger, truth, { from: 0, until: 200_000, period: 5000 })
		// a death at the next tick that the log never recorded
		const missed: Truth = { ...truth, captures: [...truth.captures!, { time: 247_000, teamId: 1, gain: -1 }] }
		const result = run(ledger, missed, { from: 205_000, until: 500_000, period: 5000 })
		expect(result.flagBleed).toEqual([])
		expect(result.unaccounted).toHaveLength(1)
	})
})
