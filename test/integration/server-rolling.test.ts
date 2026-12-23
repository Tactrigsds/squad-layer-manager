import zlib from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { makePlayer } from '@/emulator'
import * as CHAT from '@/models/chat.models'
import type * as HQ from '@/models/history.models'
import * as L from '@/models/layer.models'
import type * as SE from '@/models/server-events.models'
import * as SM from '@/models/squad.models'
import * as VEH from '@/models/vehicles.models'

import { LAYERS } from '../harness/arrange'
import { latestTickets, matchCombatStats, matchOrdinal, matchPopulation } from '../harness/inspect'
import { createOrpcClient, type TestOrpcClient } from '../harness/orpc-client'
import { createRollingFixture, type RollingFixture } from '../harness/rolling'

// What the roster does across the roll window: who is carried over, who is folded in, who is dropped, and
// which of those are reported by the post-roll resync rather than when they happened. See
// test/harness/rolling.ts for how the window works and why RCON is taken offline around the mid-roll cases.

let app: RollingFixture
let client: TestOrpcClient

beforeAll(async () => {
	app = await createRollingFixture()
	client = await createOrpcClient(app)
}, 120_000)

afterAll(async () => {
	await app?.dispose()
})

describe('server rolling: the roster across the roll', () => {
	it('a plain roll advances match history, tags the boundary, and carries the existing roster over untouched', async () => {
		const steady = app.emu.world.connectPlayer(makePlayer({ name: ' steady_player', teamId: 1 }))
		await app.waitForRosterSync()
		const oldMatch = app.latestMatch()

		// the fixture starts the server on the queue's steady state (its next layer is the queue head), so
		// rolling with no override lands on the seeded gorodokRaas without any tug-of-war over the next layer
		app.roll()
		await app.waitForRosterSync()

		const newMatch = await app.waitForNewMatch(oldMatch.id)
		expect(newMatch.layerId).toBe(LAYERS.gorodokRaas)

		await app.waitFor(() => app.inNewGameRoster(newMatch.id, steady.eos) || undefined, {
			label: 'the pre-existing player carried into the new match roster',
		})
	})

	it('a player who connects during the map-load window is connected by the post-roll resync', async () => {
		const oldMatch = app.latestMatch()
		const lateJoiner = await app.withRconOffline(() => {
			app.roll()
			// lands in the log right behind the destination Bringing World line
			return app.emu.world.connectPlayer(makePlayer({ name: ' load_screen_joiner', teamId: 1 }))
		})
		await app.waitForRosterSync()

		const newMatch = await app.waitForNewMatch(oldMatch.id)
		await app.waitFor(() => app.countEventsFor('PLAYER_CONNECTED', lateJoiner.eos, newMatch.id, { resync: true }) === 1 || undefined, {
			label: 'the late joiner connected by the post-roll resync',
		})
		expect(app.countEventsFor('PLAYER_CONNECTED', lateJoiner.eos, undefined, { resync: null })).toBe(0)
	})

	it('a player who disconnects during the map-load window is disconnected by the post-roll resync', async () => {
		const leaver = app.emu.world.connectPlayer(makePlayer({ name: ' load_screen_leaver', teamId: 2 }))
		await app.waitForRosterSync()
		const oldMatch = app.latestMatch()

		await app.withRconOffline(() => {
			app.roll()
			app.emu.world.disconnectPlayer(leaver)
		})
		await app.waitForRosterSync()

		const newMatch = await app.waitForNewMatch(oldMatch.id)
		// the NEW_GAME carries them over, since their disconnect lands after the destination's Bringing World line
		await app.waitFor(() => app.countEventsFor('PLAYER_DISCONNECTED', leaver.eos, newMatch.id, { resync: true }) === 1 || undefined, {
			label: 'the leaver disconnected by the post-roll resync',
		})
		expect(app.countEventsFor('PLAYER_DISCONNECTED', leaver.eos, newMatch.id, { resync: null })).toBe(0)
	})

	// Attributing a kill to a team needs the roster the match was replayed against, so a match's scoreline is
	// tallied once on the server and stored on its row. It happens after the roll rather than at round end,
	// because a match is still the current one until the next begins and the dashboard counts the live feed
	// for that one.
	it('tallies the finished match’s scoreline onto its row once the roll has moved past it', async () => {
		const shooter = app.emu.world.connectPlayer(makePlayer({ name: ' kd_shooter', teamId: 1 }))
		const target = app.emu.world.connectPlayer(makePlayer({ name: ' kd_target', teamId: 2 }))
		await app.waitForRosterSync()
		const oldMatch = app.latestMatch()

		app.emu.world.killPlayer(target, shooter)
		app.emu.world.killPlayer(target, shooter)
		app.emu.world.woundPlayer(target, shooter)
		app.emu.world.killPlayer(shooter, target)
		await app.waitForRosterSync()
		// the roster was already in place before the kills, so the sync can return before the poll carrying the lost
		// tickets is reconciled. Rolling first would land that poll on the new match.
		await app.waitFor(() => latestTickets(app, oldMatch.id)?.join() === '299,298' || undefined, {
			label: 'the lost tickets recorded on the finished match',
		})

		app.roll()
		await app.waitForRosterSync()
		await app.waitForNewMatch(oldMatch.id)

		const stats = await app.waitFor(() => matchCombatStats(app, oldMatch.id), {
			label: 'the finished match’s scoreline reaching its row',
		})
		expect(stats.team1).toEqual({ kills: 2, wounds: 1, deaths: 1 })
		expect(stats.team2).toEqual({ kills: 1, wounds: 0, deaths: 2 })

		// each death cost its team a ticket, which the teams poll read from ListSquads and the chart replays
		const replay = await client.matchHistory.getMatchEvents({ serverId: app.serverId, ordinal: matchOrdinal(app, oldMatch.id) })
		if (replay.code !== 'ok') throw new Error(`expected the match feed, got ${JSON.stringify(replay)}`)
		const tickets = CHAT.Wire.decode(replay.events).filter((e) => e.type === 'TICKETS_CHANGED')
		expect(tickets).toContainEqual(expect.objectContaining({ team1Tickets: 299, team2Tickets: 298 }))

		// the same replay stores the match's population, which the chart's day and week ranges read back
		const samples = await app.waitFor(() => matchPopulation(app, oldMatch.id), {
			label: 'the finished match’s population samples reaching their table',
		})
		const totals = samples.flatMap((run) => run.total)
		expect(Math.max(...totals)).toBeGreaterThanOrEqual(2)
		for (const run of samples) {
			for (let i = 0; i < run.total.length; i++) expect(run.team1[i] + run.team2[i]).toBeLessThanOrEqual(run.total[i])
		}

		const ordinal = matchOrdinal(app, oldMatch.id)
		const range = await app.waitFor(
			async () => {
				const res = await client.matchHistory.getPopulation({ serverId: app.serverId, range: '6h' })
				return 'buckets' in res && res.pending === 0 ? res : undefined
			},
			{ label: 'every finished match in the range counted' },
		)
		expect(range.bands.map((band) => band.ordinal)).toContain(ordinal)
		// the peak rather than the mean: a 6h bucket is a minute of wall clock, so it can also hold the samples of this
		// file's earlier, smaller matches, depending on where the minute boundary falls
		expect(Math.max(...range.buckets.max)).toBeGreaterThanOrEqual(2)

		// on the players result, a player's own kills pick rows where the match's kills cannot: both played the
		// match with three kills, but only the shooter made two of them
		const listed = async (bounds: { killsMin?: number; playerKillsMin?: number; playerKillsMax?: number }) => {
			const res = await client.history.query({ query: { type: 'players', players: [shooter.eos, target.eos], ...bounds } })
			if (res.code !== 'ok' || res.type !== 'players') throw new Error(`expected a players page, got ${res.code}`)
			return [shooter, target].filter((p) => res.rowsHtml.some((html) => html.includes(`player:${p.eos}`))).map((p) => p.eos)
		}
		expect(await listed({ killsMin: 3 })).toEqual([shooter.eos, target.eos])
		expect(await listed({ playerKillsMin: 2 })).toEqual([shooter.eos])
		expect(await listed({ playerKillsMax: 1 })).toEqual([target.eos])
	})

	it('records no tickets from the placeholder ListSquads reports while the map loads', async () => {
		const oldMatch = app.latestMatch()
		await app.withRconOffline(() => {
			app.roll()
			app.emu.world.tickets = [SM.LOADING_TICKETS, SM.LOADING_TICKETS]
		})
		await app.waitForRosterSync()
		const newMatch = await app.waitForNewMatch(oldMatch.id)

		app.emu.world.tickets = [300, 300]
		await app.waitFor(() => latestTickets(app, newMatch.id)?.join() === '300,300' || undefined, {
			label: 'the starting tickets recorded on the new match',
		})
		const replay = await client.matchHistory.getMatchEvents({
			serverId: app.serverId,
			ordinal: matchOrdinal(app, newMatch.id),
			types: ['TICKETS_CHANGED'],
		})
		if (replay.code !== 'ok') throw new Error(`expected the match feed, got ${JSON.stringify(replay)}`)
		const tickets = CHAT.Wire.decode(replay.events).flatMap((e) =>
			e.type === 'TICKETS_CHANGED' ? [[e.team1Tickets, e.team2Tickets]] : [],
		)
		expect(tickets).toEqual([[300, 300]])
	})
})

// Last, and deliberately so: compaction deletes the event rows of every finished match on this server, which
// the roster assertions above read. Nothing after it may depend on those rows.
describe('the event archive', () => {
	function hotEventCount(matchId: number): number {
		const db = app.readDb()
		try {
			return (db.prepare(`SELECT count(*) AS n FROM serverEvents WHERE matchId = ?`).get(matchId) as { n: number }).n
		} finally {
			db.close()
		}
	}

	function archiveRow(matchId: number): { eventCount: number; events: Buffer } | undefined {
		const db = app.readDb()
		try {
			return db.prepare(`SELECT eventCount, events FROM archivedMatches WHERE matchId = ?`).get(matchId) as
				| { eventCount: number; events: Buffer }
				| undefined
		} finally {
			db.close()
		}
	}

	// Every read path is written on the assumption that it cannot tell a compacted match from a hot one, so
	// that is what is asserted: the same match, read the same way, either side of a compaction pass.
	it('a compacted match reads back exactly as it did before, and its hot rows are gone', async () => {
		const talker = app.emu.world.connectPlayer(makePlayer({ name: ' archive_subject', teamId: 1 }))
		await app.waitForRosterSync()
		const played = app.latestMatch()
		app.emu.world.chat(talker, 'ChatAll', 'archive me please! -now (or "never") NOT later')
		await app.waitForRosterSync()

		// roll, so the match under test is finished and no longer the newest on the server
		app.roll()
		await app.waitForRosterSync()
		await app.waitForNewMatch(played.id)

		const ordinal = matchOrdinal(app, played.id)
		const before = await client.matchHistory.getMatchEvents({ serverId: app.serverId, ordinal })
		if (before.code !== 'ok') throw new Error(`expected the match feed, got ${JSON.stringify(before)}`)
		expect(CHAT.Wire.decode(before.events).length).toBeGreaterThan(0)

		const hotBefore = hotEventCount(played.id)
		expect(hotBefore).toBeGreaterThan(0)

		const res = await app.control('compact-events')
		expect(res.code).toBe('ok')
		expect(res.matches).toBeGreaterThan(0)

		const archived = archiveRow(played.id)
		if (!archived) throw new Error('the finished match was not compacted')
		expect(hotEventCount(played.id)).toBe(0)
		expect(archived.eventCount).toBe(hotBefore)
		// the whole point of packing them: a match costs a fraction of what its rows did. Measured against the blob's own
		// contents, since a per-event figure depends on how many events the match happened to collect
		expect(archived.events.length).toBeLessThan(zlib.zstdDecompressSync(archived.events).length)

		const after = await client.matchHistory.getMatchEvents({ serverId: app.serverId, ordinal })
		expect(after).toEqual(before)
	})

	// The layer parts are what a layer-filtered search over history reads; the migration cannot fill them in
	// (the engine is not loaded there), so this pass is what makes the whole layer dimension non-empty.
	it('resolves the layer parts of recorded matches, so a layer-filtered search can see them', async () => {
		const res = await app.control('reconcile-layers')
		expect(res.code).toBe('ok')

		const db = app.readDb()
		try {
			const row = db.prepare(`SELECT count(*) AS n FROM matchHistory WHERE layerMap IS NOT NULL`).get() as { n: number }
			expect(row.n).toBeGreaterThan(0)
			const parts = db.prepare(`SELECT layerMap, layerGamemode FROM matchHistory WHERE layerId = ? LIMIT 1`).get(LAYERS.gorodokRaas) as
				| { layerMap: string; layerGamemode: string }
				| undefined
			expect(parts?.layerMap).toBe('Gorodok')
			expect(parts?.layerGamemode).toBe('RAAS')
		} finally {
			db.close()
		}
	})

	// combat detail is projected out of the payload at insert time, because after compaction the payload is a
	// blob and no SQL -- dashboard or otherwise -- can reach into it
	it('projects the damage source and variant, interned, so combat survives compaction as queryable columns', async () => {
		const attacker = app.emu.world.connectPlayer(makePlayer({ name: ' shooter', teamId: 1 }))
		const victim = app.emu.world.connectPlayer(makePlayer({ name: ' target', teamId: 2 }))
		await app.waitForRosterSync()
		app.emu.world.killPlayer(victim, attacker, 'BP_M4_M68')

		await app.waitFor(
			() => {
				const db = app.readDb()
				try {
					const row = db
						.prepare(`SELECT count(*) AS n FROM playerEventIndex WHERE type = 'PLAYER_DIED' AND damageSourceId IS NOT NULL`)
						.get() as { n: number }
					return row.n > 0 || undefined
				} finally {
					db.close()
				}
			},
			{ label: 'the kill reaching the player event index with an interned damage source' },
		)

		const db = app.readDb()
		try {
			const rows = db
				.prepare(
					`SELECT ds.name AS source, pei.variant, count(*) AS n
					 FROM playerEventIndex pei JOIN damageSources ds ON ds.id = pei.damageSourceId
					 WHERE pei.type IN ('PLAYER_DIED', 'PLAYER_WOUNDED') GROUP BY ds.name, pei.variant`,
				)
				.all() as { source: string; variant: string; n: number }[]
			expect(rows.length).toBeGreaterThan(0)
			for (const row of rows) {
				expect(row.source).toBeTruthy()
				expect(['normal', 'suicide', 'teamkill']).toContain(row.variant)
			}
			// interned, not repeated inline: one row per distinct name however many events used it
			const names = db.prepare(`SELECT count(*) AS n, count(DISTINCT name) AS d FROM damageSources`).get() as { n: number; d: number }
			expect(names.n).toBe(names.d)
		} finally {
			db.close()
		}
	})

	// the log writes `from nullptr` with INVALID ids for a bot's kill, and for a bleed-out after the attacker left
	it('records deaths the log names no attacker for, crediting a bleed-out to whoever wounded the victim', async () => {
		const wounder = app.emu.world.connectPlayer(makePlayer({ name: ' wounder', teamId: 1 }))
		const botVictim = app.emu.world.connectPlayer(makePlayer({ name: ' bot victim', teamId: 2 }))
		const bledOut = app.emu.world.connectPlayer(makePlayer({ name: ' bled out', teamId: 2 }))
		await app.waitForRosterSync()
		app.emu.world.killPlayer(botVictim, null)
		app.emu.world.bleedOutPlayer(bledOut, wounder, undefined, true)

		const deathsOf = (eos: string) => {
			const db = app.readDb()
			try {
				return db
					.prepare(
						`SELECT (SELECT a.playerId FROM playerEventIndex a WHERE a.serverEventId = v.serverEventId AND a.assocType = 'attacker') AS attacker
						 FROM playerEventIndex v WHERE v.type = 'PLAYER_DIED' AND v.assocType = 'victim' AND v.playerId = ?`,
					)
					.all(eos) as { attacker: string | null }[]
			} finally {
				db.close()
			}
		}
		await app.waitFor(() => (deathsOf(botVictim.eos).length > 0 && deathsOf(bledOut.eos).length > 0) || undefined, {
			label: 'both unnamed deaths reaching the player event index',
		})
		expect(deathsOf(botVictim.eos)).toEqual([{ attacker: null }])
		expect(deathsOf(bledOut.eos)).toEqual([{ attacker: wounder.eos }])
	})

	it('keeps chat text searchable after the events it came from have been packed away', async () => {
		const res = await client.history.query({ query: { chat: 'archive' } })
		expect(res.code).toBe('ok')
		if (res.code !== 'ok' || res.type !== 'events') return
		expect(res.rowsHtml.length).toBeGreaterThan(0)
		// server-rendered, and interactivity rides on attributes rather than anything element-attached
		expect(res.rowsHtml[0]).toContain('data-dom-')
	})

	it('reads chat search text literally, including what fts5 would parse as query syntax', async () => {
		for (const chat of ['please!', 'me please! -now', '(or "never")', 'NOT later', 'NOT', '-now']) {
			const events = await client.history.query({ query: { chat } })
			expect(events.code, chat).toBe('ok')
			if (events.code !== 'ok' || events.type !== 'events') return
			expect(events.total, chat).toBeGreaterThan(0)

			const matches = await client.history.query({ query: { type: 'matches', chat } })
			expect(matches.code, chat).toBe('ok')
			if (matches.code !== 'ok' || matches.type !== 'matches') return
			expect(matches.total, chat).toBeGreaterThan(0)
		}
		for (const chat of ['!!!', '"', 'later please', '*']) {
			const events = await client.history.query({ query: { chat } })
			expect(events.code, chat).toBe('ok')
			if (events.code !== 'ok' || events.type !== 'events') return
			expect(events.total, chat).toBe(0)
		}
	})

	it('finds players by name substring, and a name works as a player ref', async () => {
		// three or more characters, so this goes through the trigram index rather than the LIKE fallback
		const players = await client.history.query({ query: { type: 'players', name: 'archive_subj' } })
		expect(players.code).toBe('ok')
		if (players.code !== 'ok' || players.type !== 'players') return
		expect(players.rowsHtml.some((html) => html.includes('archive_subject'))).toBe(true)

		const events = await client.history.query({ query: { player: 'archive_subject' } })
		expect(events.code).toBe('ok')
		if (events.code !== 'ok' || events.type !== 'events') return
		expect(events.total).toBeGreaterThan(0)
	})

	// The layer parts come out of the layer id via L.toLayer, not out of matchHistory's denormalized columns:
	// the id spells them out, so the engine needs no join and no layer engine artifact to filter on them.
	it('filters by the parts of the layer played, on both the matches and the events anchors', async () => {
		const all = await client.history.query({ query: { type: 'matches' } })
		const gorodok = await client.history.query({ query: { type: 'matches', map: 'Gorodok' } })
		expect(all.code).toBe('ok')
		expect(gorodok.code).toBe('ok')
		if (all.code !== 'ok' || all.type !== 'matches') return
		if (gorodok.code !== 'ok' || gorodok.type !== 'matches') return
		expect(gorodok.total).toBeGreaterThan(0)
		expect(gorodok.matches.every((m) => L.toLayer(m.layerId).Map === 'Gorodok')).toBe(true)

		// negation has to keep the rows a positive filter drops rather than propagating a null through the
		// compare, so the two halves partition the whole
		const notGorodok = await client.history.query({
			query: {
				type: 'matches',
				mode: 'advanced',
				q: {
					type: 'eq',
					neg: true,
					args: [
						{ type: 'column', column: 'layer.map' },
						{ type: 'value', value: 'Gorodok' },
					],
				},
			},
		})
		expect(notGorodok.code).toBe('ok')
		if (notGorodok.code !== 'ok' || notGorodok.type !== 'matches') return
		expect(gorodok.total + notGorodok.total).toBe(all.total)
		expect(notGorodok.matches.every((m) => L.toLayer(m.layerId).Map !== 'Gorodok')).toBe(true)

		// a faction matches whichever side played it, since the slot a side occupies flips between matches
		const rgf = await client.history.query({ query: { type: 'matches', faction: 'RGF' } })
		expect(rgf.code).toBe('ok')
		if (rgf.code !== 'ok' || rgf.type !== 'matches') return
		expect(rgf.total).toBeGreaterThan(0)

		// The same predicate on the events anchor, which reaches matchHistory through the event's match. The
		// map is read out of the db rather than assumed: which match holds the events depends on where the
		// queue had rolled to by the time the earlier tests ran.
		const db = app.readDb()
		let indexedMap: string
		try {
			const row = db
				.prepare(
					`SELECT m.layerMap AS map FROM playerEventIndex i JOIN matchHistory m ON m.id = i.matchId
					 WHERE m.layerMap IS NOT NULL LIMIT 1`,
				)
				.get() as { map: string } | undefined
			if (!row) throw new Error('no indexed event belongs to a match with resolved layer parts')
			indexedMap = row.map
		} finally {
			db.close()
		}

		// The three counts must cover the same events, but the app keeps recording events (queue reminders warn the
		// admins on a timer). Every query is bounded at one cutoff, and an event from before it can still be landing
		// while they run, so all three are taken again until they agree: a real gap between the halves never closes.
		const to = Date.now()
		const offMapQuery = {
			mode: 'advanced' as const,
			to,
			q: {
				type: 'eq' as const,
				neg: true,
				args: [
					{ type: 'column' as const, column: 'layer.map' },
					{ type: 'value' as const, value: indexedMap },
				],
			},
		}
		const counts = await app.waitFor(
			async () => {
				const allEvents = await client.history.query({ query: { to } })
				const onMap = await client.history.query({ query: { map: indexedMap, to } })
				const offMap = await client.history.query({ query: offMapQuery })
				if (allEvents.code !== 'ok' || allEvents.type !== 'events') return null
				if (onMap.code !== 'ok' || onMap.type !== 'events') return null
				if (offMap.code !== 'ok' || offMap.type !== 'events') return null
				return (onMap.total ?? 0) + (offMap.total ?? 0) === allEvents.total ? { onMap: onMap.total ?? 0 } : null
			},
			{ label: 'the events on and off the map to add up to all of them' },
		)
		expect(counts.onMap).toBeGreaterThan(0)
	})

	// The player details window interleaves a player's history with the live match's events and punctuates it
	// by match, so it asks the engine for the events themselves rather than for rendered rows.
	it('returns wire-encoded events, with match boundaries, for callers that interleave them', async () => {
		const res = await client.history.query({ query: { player: 'archive_subject' }, format: 'wire', includeMatchBoundaries: true })
		expect(res.code).toBe('ok')
		if (res.code !== 'ok' || res.type !== 'events') return
		// the html path is what the results feed uses; a wire caller gets events instead of rows, not both
		expect(res.rowsHtml).toEqual([])
		expect(res.events).not.toBeNull()
		const events = CHAT.Wire.decode(res.events!)
		expect(events.length).toBeGreaterThan(0)
		expect(events.some((e) => e.type === 'CHAT_MESSAGE')).toBe(true)
		// no player filter selects a NEW_GAME, so its presence is the boundary option doing its job
		expect(events.some((e) => e.type === 'NEW_GAME')).toBe(true)

		const without = await client.history.query({ query: { player: 'archive_subject' }, format: 'wire' })
		if (without.code !== 'ok' || without.type !== 'events') return
		expect(CHAT.Wire.decode(without.events!).some((e) => e.type === 'NEW_GAME')).toBe(false)
	})

	it('finds the events that name no player', async () => {
		const db = app.readDb()
		let recorded: number
		try {
			const unindexed = db
				.prepare(`SELECT count(*) AS n FROM serverEvents WHERE id NOT IN (SELECT serverEventId FROM serverEventIndex)`)
				.get() as { n: number }
			expect(unindexed.n).toBe(0)
			recorded = (db.prepare(`SELECT count(*) AS n FROM serverEventIndex WHERE type = 'NEW_GAME'`).get() as { n: number }).n
		} finally {
			db.close()
		}
		expect(recorded).toBeGreaterThan(0)

		const events = await client.history.query({ query: { types: ['NEW_GAME'] }, format: 'wire' })
		expect(events.code).toBe('ok')
		if (events.code !== 'ok' || events.type !== 'events') return
		expect(events.total).toBe(recorded)
		const decoded = CHAT.Wire.decode(events.events!)
		expect(decoded.length).toBeGreaterThan(0)
		expect(decoded.every((e) => e.type === 'NEW_GAME')).toBe(true)

		const matches = await client.history.query({ query: { type: 'matches', types: ['NEW_GAME'] } })
		expect(matches.code).toBe('ok')
		if (matches.code !== 'ok' || matches.type !== 'matches') return
		expect(matches.total).toBeGreaterThan(0)
		expect(matches.rowsHtml.length).toBe(matches.matches.length)
		for (const match of matches.matches)
			expect(matches.rowsHtml.join('')).toContain(`data-dom-row-events="match:${match.historyEntryId}"`)
	})

	// App events are SLM's own actions, indexed in appEvents plus its association sidecar rather than in
	// playerEventIndex, and merged into the same result page. The two families overlap on a handful of type
	// names, and a search for one deliberately gets both.
	it('returns app events alongside server events, and filters them by the same vocabulary', async () => {
		const db = app.readDb()
		let indexed: { total: number; type: string }
		try {
			// the backfill is what fills feedVisible, so a null here means it never ran
			const unbackfilled = db.prepare(`SELECT count(*) AS n FROM appEvents WHERE feedVisible IS NULL`).get() as { n: number }
			expect(unbackfilled.n).toBe(0)
			const row = db
				.prepare(
					`SELECT count(*) AS total, type FROM appEvents
					 WHERE feedVisible = 1 AND serverId IS NOT NULL AND matchId IS NOT NULL
					 GROUP BY type ORDER BY total DESC LIMIT 1`,
				)
				.get() as { total: number; type: string } | undefined
			if (!row) throw new Error('no feed-visible app event was recorded')
			indexed = row
		} finally {
			db.close()
		}

		const byType = await client.history.query({ query: { type: 'events', types: [indexed.type as never] } })
		expect(byType.code).toBe('ok')
		if (byType.code !== 'ok' || byType.type !== 'events') return
		expect(byType.total).toBeGreaterThan(0)
		expect(byType.rowsHtml.length).toBeGreaterThan(0)

		// a server-event-only dimension excludes them rather than erroring: an app event has no kill variant
		const withVariant = await client.history.query({
			query: {
				mode: 'advanced',
				q: {
					type: 'and',
					children: [
						{
							type: 'eq',
							neg: false,
							args: [
								{ type: 'column', column: 'event.type' },
								{ type: 'value', value: indexed.type },
							],
						},
						{
							type: 'eq',
							neg: false,
							args: [
								{ type: 'column', column: 'event.variant' },
								{ type: 'value', value: 'teamkill' },
							],
						},
					],
				},
			},
		})
		expect(withVariant.code).toBe('ok')
		if (withVariant.code !== 'ok' || withVariant.type !== 'events') return
		expect(withVariant.total).toBe(0)
	})

	// The `user` dimension: the SLM user an app event is attributable to, indexed in the same generic sidecar
	// as the player dimension. Nothing else covers it, and the rows only exist because migration 0110 clears
	// feedVisible to make the backfill replay the extractors over rows that predate them.
	it('searches app events by the SLM user they are attributable to', async () => {
		// an app event with an slm-user actor: everything the emulator drives on its own is system-actored, so
		// the dimension has nothing to index until a signed-in user does something
		const toggled = await client.squadServer.toggleFogOfWar({ serverId: app.serverId, disabled: true })
		expect(toggled.code).toBe('ok')

		const db = app.readDb()
		let subject: { value: string; total: number }
		try {
			const row = db
				.prepare(
					`SELECT value, count(*) AS total FROM appEventAssociations
					 WHERE dimension = 'user' GROUP BY value ORDER BY total DESC LIMIT 1`,
				)
				.get() as { value: string; total: number } | undefined
			if (!row) throw new Error('the backfill recorded no user associations')
			subject = row
		} finally {
			db.close()
		}

		const byUser = await client.history.query({ query: { type: 'events', users: [subject.value] } })
		expect(byUser.code).toBe('ok')
		if (byUser.code !== 'ok' || byUser.type !== 'events') return
		expect(byUser.total).toBeGreaterThan(0)

		// a user nobody is: the dimension filters rather than being ignored
		const nobody = await client.history.query({ query: { type: 'events', users: ['00000000000000000'] } })
		expect(nobody.code).toBe('ok')
		if (nobody.code !== 'ok' || nobody.type !== 'events') return
		expect(nobody.total).toBe(0)

		// every result type compiles it, matches included, where it reads as "matches containing such an event"
		for (const type of ['matches', 'players'] as const) {
			const res = await client.history.query({ query: { type, users: [subject.value] } })
			expect(res.code, `${type} filtered by user`).toBe('ok')
		}
	})

	// The user field lists the whole table and filters it client-side, so what the server owes it is a name
	// per user. Names also work as query values, which is the only cover for resolveNamedUserIds.
	it('lists users with names, and accepts a name as a user ref', async () => {
		const db = app.readDb()
		let name: string
		try {
			const row = db
				.prepare(
					`SELECT coalesce(u.nickname, d.username) AS name FROM users u JOIN discordAccounts d ON d.discordId = u.discordId LIMIT 1`,
				)
				.get() as { name: string } | undefined
			if (!row) throw new Error('no user to list')
			name = row.name
		} finally {
			db.close()
		}

		const listed = await client.history.listUsers()
		expect(listed.code).toBe('ok')
		if (listed.code !== 'ok') return
		expect(listed.users.some((u) => u.name === name)).toBe(true)

		// a ref that is not a discord id resolves as a name substring, so the combo-box's typed needle runs
		const byName = await client.history.query({ query: { type: 'events', users: [name] } })
		expect(byName.code).toBe('ok')

		const nobody = await client.history.query({ query: { type: 'events', users: ['zzz-no-such-user-zzz'] } })
		if (nobody.code !== 'ok' || nobody.type !== 'events') throw new Error('expected an events page')
		expect(nobody.total).toBe(0)
	})

	// Oldest-first is the exact reverse of newest-first, so every cursor comparison is mirrored rather than
	// reused. Paging past a page boundary in both directions is what exercises the seam.
	//
	// Asserted on the times and on id uniqueness rather than on the two id sequences being reverses of each
	// other: events fold together (a burst absorbs several, a collapsed event folds under the app event that
	// caused it), so which entry stands for a hit depends on what else landed on the page.
	it('pages events from either end of the range, in exactly reversed order', async () => {
		const pageEvents = async (order: 'newest' | 'oldest') => {
			const out: { id: string; time: number }[] = []
			let cursor: { time: number; serverEventId?: number; appEventId?: string } | undefined
			// two pages is enough to cross a boundary, and bounds the test on a busy database
			for (let page = 0; page < 2; page++) {
				const res = await client.history.query({ query: { type: 'events', order }, cursor, format: 'wire' })
				if (res.code !== 'ok' || res.type !== 'events') throw new Error(`expected an events page, got ${res.code}`)
				for (const event of CHAT.Wire.decode(res.events!)) out.push({ id: String(event.id), time: event.time })
				if (!res.nextCursor) break
				cursor = res.nextCursor
			}
			return out
		}

		const newest = await pageEvents('newest')
		const oldest = await pageEvents('oldest')
		expect(newest.length).toBeGreaterThan(0)
		expect(oldest.length).toBeGreaterThan(0)

		// a cursor that overlaps or skips at the seam shows up as a repeat or a gap in the run
		expect(new Set(newest.map((e) => e.id)).size).toBe(newest.length)
		expect(new Set(oldest.map((e) => e.id)).size).toBe(oldest.length)

		const times = (run: { time: number }[]) => run.map((e) => e.time)
		expect(times(newest)).toEqual([...times(newest)].sort((a, b) => b - a))
		expect(times(oldest)).toEqual([...times(oldest)].sort((a, b) => a - b))

		// and they run from opposite ends: the oldest-first run starts no later than the newest-first run ends
		expect(oldest[0].time).toBeLessThanOrEqual(newest[newest.length - 1].time)
	})

	// A match-layer node is rewritten to a match-ids node before it reaches the engine (see history-resolve),
	// and every compiler has to know that kind. Nothing else covers the advanced editor's layer node.
	it('runs an advanced query whose layer node resolved to match ids', async () => {
		// an empty `and` matches every layer, so what is under test is the node kind rather than the filter
		const layerNode = { type: 'match-layer' as const, neg: false, filter: { type: 'and' as const, children: [] } }
		for (const type of ['events', 'matches', 'players'] as const) {
			const res = await client.history.query({ query: { type, mode: 'advanced', q: layerNode } })
			expect(res.code, `${type} with a layer node`).toBe('ok')
		}
	})

	// match.ticketDiff is computed rather than stored, and it compiles differently for each of the three
	// result types (a correlated subquery for the two event families, the bare expression for matches).
	it('filters by ticket difference, and reads the same bound from every result type', async () => {
		const db = app.readDb()
		let diffs: number[]
		try {
			const rows = db
				.prepare(
					`SELECT abs(team1Tickets - team2Tickets) AS d FROM matchHistory WHERE team1Tickets IS NOT NULL AND team2Tickets IS NOT NULL`,
				)
				.all() as { d: number }[]
			diffs = rows.map((r) => r.d)
		} finally {
			db.close()
		}
		if (diffs.length === 0) throw new Error('no finished match recorded a ticket count')
		const max = Math.max(...diffs)

		// a bound at the largest recorded difference keeps every match; one above it keeps none
		const kept = await client.history.query({ query: { type: 'matches', ticketDiffMax: max } })
		expect(kept.code).toBe('ok')
		if (kept.code !== 'ok' || kept.type !== 'matches') return
		expect(kept.total).toBe(diffs.length)

		const none = await client.history.query({ query: { type: 'matches', ticketDiffMin: max + 1 } })
		expect(none.code).toBe('ok')
		if (none.code !== 'ok' || none.type !== 'matches') return
		expect(none.total).toBe(0)

		// the events and players compilers reach the same column through matchId, so they must at least run
		for (const type of ['events', 'players'] as const) {
			const res = await client.history.query({ query: { type, ticketDiffMin: 0, ticketDiffMax: max } })
			expect(res.code, `${type} with a ticket bound`).toBe('ok')
		}
	})

	// the scoreline columns are the point of storing the tally as columns rather than a blob: a match query
	// filters and orders on them without unpacking anything
	it('filters and sorts matches by their scoreline', async () => {
		const scored = await client.history.query({ query: { type: 'matches', killsMin: 1 } })
		expect(scored.code).toBe('ok')
		if (scored.code !== 'ok' || scored.type !== 'matches') return
		expect(scored.total).toBeGreaterThan(0)
		for (const match of scored.matches) {
			expect(match.combatStats).toBeDefined()
			expect(match.combatStats!.team1.kills + match.combatStats!.team2.kills).toBeGreaterThan(0)
		}

		// a match with no tally has no scoreline to compare against, so it can never satisfy a bound
		const all = await client.history.query({ query: { type: 'matches' } })
		if (all.code !== 'ok' || all.type !== 'matches') return
		expect(scored.total).toBeLessThan(all.total)

		const sorted = await client.history.query({ query: { type: 'matches', sort: { column: 'kills', dir: 'desc' } } })
		expect(sorted.code).toBe('ok')
		if (sorted.code !== 'ok' || sorted.type !== 'matches') return
		const killsOf = (m: (typeof sorted.matches)[number]) => (m.combatStats ? m.combatStats.team1.kills + m.combatStats.team2.kills : -1)
		expect(sorted.matches.map(killsOf)).toEqual([...sorted.matches.map(killsOf)].sort((a, b) => b - a))

		// the events and players compilers reach the same columns through matchId, so they must at least run
		for (const type of ['events', 'players'] as const) {
			const res = await client.history.query({ query: { type, killsMin: 0, killDiffMax: 1000 } })
			expect(res.code, `${type} with a scoreline bound`).toBe('ok')
		}

		// The NOTABLE feed is a `nor` over event types, kills among them. A match passes it by holding one event
		// that is none of those, not by holding no kills at all, so a match with a scoreline still passes.
		const feed = await client.history.query({ query: { type: 'matches', feed: 'NOTABLE', killsMin: 1 } })
		expect(feed.code).toBe('ok')
		if (feed.code !== 'ok' || feed.type !== 'matches') return
		expect(feed.total).toBeGreaterThan(0)
		for (const match of feed.matches) expect(feed.rowsHtml.join('')).toContain(`data-dom-row-events="match:${match.historyEntryId}"`)
	})

	// the player field accepts a name, so the picker's list has to resolve to the same ids the filter does
	it('searches players by name substring', async () => {
		const res = await client.history.searchPlayers({ needle: 'archive_subject'.slice(0, 8) })
		expect(res.code).toBe('ok')
		if (res.code !== 'ok') return
		expect(res.players.some((p) => p.username?.includes('archive_subject'))).toBe(true)
	})

	// Vehicles neither side of the current layer fields, so their side has to come from their crew. Which layer that
	// is depends on the queue the fixture generated, so they are picked against it rather than named.
	function unfieldedVehicles(layerId: string, count: number): string[] {
		const layer = L.toLayer(L.readStoredLayerId(layerId))
		const details = L.isKnownLayer(layer) ? L.resolveLayerDetails(layer) : null
		const fielded = new Set([details?.team1, details?.team2].flatMap((unit) => (unit ? [...VEH.unitClasses(unit)] : [])))
		const picks: string[] = []
		const vehicles = new Set<string>()
		const index = VEH.classIndex(L.StaticFactionunitConfigs, L.StaticLayerComponents)
		for (const [className, info] of [...index].sort(([a], [b]) => a.localeCompare(b))) {
			if (!/^BP_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/.test(className) || className.includes('_C_')) continue
			if (!info.vehicle || !info.vehicleType || fielded.has(className) || vehicles.has(info.vehicle)) continue
			picks.push(className)
			vehicles.add(info.vehicle)
			if (picks.length === count) break
		}
		return picks
	}

	it('records a destroyed vehicle with its crew, and finds it by vehicle, class and blueprint', async () => {
		const hunter = app.emu.world.connectPlayer(makePlayer({ name: ' tank_hunter', teamId: 1 }))
		const driver = app.emu.world.connectPlayer(makePlayer({ name: ' tank_driver', teamId: 2 }))
		const gunner = app.emu.world.connectPlayer(makePlayer({ name: ' tank_gunner', teamId: 2 }))
		await app.waitForRosterSync()
		const layerId = app.latestMatch().layerId
		const [tank, teamkilled] = unfieldedVehicles(layerId, 2)
		app.emu.world.destroyVehicle(hunter, tank, [driver, gunner])
		app.emu.world.destroyDeployable(hunter, 'BP_Ammocrate_RGF')
		// A radio's side comes from the faction its blueprint names, so these name the current layer's: the hunter, on
		// team 1, attacks their own side's radio and then the other side's.
		const layer = L.toLayer(L.readStoredLayerId(layerId))
		app.emu.world.damageRadio(hunter, `BP_FOBRadio_${layer.Faction_1}`)
		app.emu.world.damageRadio(hunter, `BP_FOBRadio_${layer.Faction_2}`)

		const recorded = await app.waitFor(
			() => {
				const db = app.readDb()
				try {
					const row = db
						.prepare(
							`SELECT se.data AS data, sei.targetType AS targetType, ds.name AS target
							 FROM serverEvents se JOIN serverEventIndex sei ON sei.serverEventId = se.id
							 JOIN damageSources ds ON ds.id = sei.targetId
							 WHERE se.type = 'VEHICLE_DESTROYED' ORDER BY se.id DESC LIMIT 1`,
						)
						.get() as { data: string; targetType: string | null; target: string } | undefined
					const deployable = db.prepare(`SELECT 1 FROM serverEventIndex WHERE type = 'DEPLOYABLE_DESTROYED'`).get()
					const radio = db.prepare(`SELECT count(*) AS n FROM serverEventIndex WHERE type = 'FOB_RADIO_DAMAGED'`).get() as {
						n: number
					}
					return deployable && radio.n === 4 ? row : undefined
				} finally {
					db.close()
				}
			},
			{ label: `the destroyed vehicle, deployable and radio attacks reaching the event index, on ${layerId}` },
		)
		const info = VEH.classIndex(L.StaticFactionunitConfigs, L.StaticLayerComponents).get(tank)!
		expect(recorded.target).toBe(tank)
		expect(recorded.targetType).toBe(info.vehicleType)
		const event = (JSON.parse(recorded.data) as { json: SE.VehicleDestroyed }).json
		expect(event).toMatchObject({ teamId: 2, variant: 'normal', attacker: hunter.eos, cause: 'weapon' })
		expect([...event.crew].sort()).toEqual([driver.eos, gunner.eos].sort())

		const total = async (query: Partial<HQ.Query>) => {
			const res = await client.history.query({ query: query as HQ.Query })
			if (res.code !== 'ok' || res.type !== 'events') throw new Error(res.code)
			return res
		}
		const byVehicle = await total({ feed: 'KILLFEED', vehicle: info.vehicle, types: ['VEHICLE_DESTROYED'] })
		expect(byVehicle.total).toBe(1)
		expect(byVehicle.rowsHtml[0]).toContain('destroyed by')
		expect((await total({ feed: 'ALL', targetType: info.vehicleType })).total).toBeGreaterThan(0)
		expect((await total({ feed: 'ALL', target: tank, types: ['VEHICLE_DESTROYED'] })).total).toBe(1)
		// the killing shot is also a hit, recorded just before the destruction
		const hits = await total({ feed: 'KILLFEED', target: tank, types: ['VEHICLE_DAMAGED'] })
		expect(hits.total).toBe(1)
		expect((await total({ feed: 'NOTABLE', target: tank, types: ['VEHICLE_DAMAGED'] })).total).toBe(0)
		expect((await total({ feed: 'ALL', targetType: 'AMMO' })).total).toBe(1)
		// the crew are the vehicle's victims
		expect((await total({ feed: 'ALL', players: [gunner.eos], playerRole: 'victim', types: ['VEHICLE_DESTROYED'] })).total).toBe(1)
		// the notable feed leaves the enemy's work to the killfeed: of the radio hits, only the friendly ones show,
		// the first and the one that bottoms the radio out
		expect((await total({ feed: 'NOTABLE', vehicle: info.vehicle })).total).toBe(0)
		const radio = await total({ feed: 'NOTABLE', types: ['FOB_RADIO_DAMAGED'] })
		expect(radio.total).toBe(2)
		expect(radio.rowsHtml.join('')).toContain('minimum health')
		expect(radio.rowsHtml.every((row) => row.includes('teammate'))).toBe(true)
		expect((await total({ feed: 'KILLFEED', types: ['FOB_RADIO_DAMAGED'] })).total).toBe(4)

		// A teamkill of a vehicle shows in the notable feed, as a teamkill of a player does. Another unfielded vehicle,
		// so its side again comes from its crew, whom the attacker shares a side with.
		app.emu.world.destroyVehicle(gunner, teamkilled, [driver])
		const teamkill = await app.waitFor(
			async () => {
				const res = await total({ feed: 'NOTABLE', target: teamkilled })
				return (res.total ?? 0) > 0 ? res : undefined
			},
			{ label: 'the vehicle teamkill reaching the notable feed' },
		)
		expect(teamkill.total).toBe(1)
		expect(teamkill.rowsHtml[0]).toContain('teammate')

		// the vehicles filter: the three destroyed, the killing hit on each vehicle, and two reports of each radio attack
		const targeted = ['VEHICLE_DESTROYED', 'VEHICLE_DAMAGED', 'DEPLOYABLE_DESTROYED', 'FOB_RADIO_DAMAGED'] as const
		expect((await total({ feed: 'VEHICLES', types: [...targeted] })).total).toBe(9)
		// and each crew member getting in and bailing out: three of each. The last exit is held until its tick is
		// over, so it lands after the destruction it follows.
		await app.waitFor(
			async () => ((await total({ feed: 'VEHICLES', types: ['PLAYER_VEHICLE_CHANGED'] })).total === 6 ? true : undefined),
			{ label: 'every crew enter and exit reaching the vehicles filter' },
		)
	})

	it('records previous usernames and finds a player by one', async () => {
		const first = makePlayer({ name: ' rename_first', teamId: 1 })
		app.emu.world.connectPlayer(first)
		const usernamesOf = async () => {
			const info = await client.history.playerInfo({ playerId: first.eos })
			return info.code === 'ok' ? info.usernames.map((u) => u.username.trim()) : []
		}
		await app.waitFor(async () => ((await usernamesOf()).includes('rename_first') ? true : undefined), {
			label: 'the joined player reaching the players table',
		})

		// renamed mid-session: the teams poll reports the new name
		first.name = ' rename_second'
		await app.waitFor(async () => ((await usernamesOf())[0] === 'rename_second' ? true : undefined), {
			label: 'the in-session rename being recorded',
		})

		// rejoins under a third name
		app.emu.world.disconnectPlayer(first)
		app.emu.world.connectPlayer(makePlayer({ name: ' rename_third', teamId: 1, eos: first.eos, steam: first.steam }))
		await app.waitFor(async () => ((await usernamesOf())[0] === 'rename_third' ? true : undefined), {
			label: 'the rejoin under a new name being recorded',
		})
		const info = await client.history.playerInfo({ playerId: first.eos })
		if (info.code !== 'ok') throw new Error(info.code)
		expect(info.username.trim()).toBe('rename_third')
		expect(info.usernames.map((u) => u.username.trim())).toEqual(['rename_third', 'rename_second', 'rename_first'])
		expect(info.usernames[0].to).toBeNull()
		expect(info.usernames[1].to).toBe(info.usernames[0].from)

		for (const needle of ['rename_first', 'ren']) {
			const res = await client.history.searchPlayers({ needle })
			if (res.code !== 'ok') throw new Error(res.code)
			expect(
				res.players.map((p) => p.eosId),
				needle,
			).toContain(first.eos)
		}
	})

	it('searches players by steam and eos id', async () => {
		const byName = await client.history.searchPlayers({ needle: 'archive_subject' })
		if (byName.code !== 'ok') throw new Error(byName.code)
		const subject = byName.players.find((p) => p.username?.includes('archive_subject'))!
		const info = await client.history.playerInfo({ playerId: subject.eosId })
		if (info.code !== 'ok') throw new Error(info.code)

		for (const needle of [info.steamId!, subject.eosId, subject.eosId.toUpperCase()]) {
			const res = await client.history.searchPlayers({ needle })
			expect(res.code).toBe('ok')
			if (res.code !== 'ok') return
			expect(
				res.players.map((p) => p.eosId),
				needle,
			).toEqual([subject.eosId])
		}
	})
})
