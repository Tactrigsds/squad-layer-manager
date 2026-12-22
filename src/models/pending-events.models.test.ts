import { afterEach, describe, expect, it, vi } from 'vitest'

import * as Gen from '@/lib/generator-utils'
import * as CHAT from '@/models/chat.models'
import type * as CS from '@/models/context-shared.models'
import * as GLD from '@/models/game-layer-data.models'
import * as L from '@/models/layer.models'
import type * as MH from '@/models/match-history.models'
import * as PendingEvents from '@/models/pending-events.models'
import type * as SE from '@/models/server-events.models'
import * as SM from '@/models/squad.models'
import * as TLG from '@/models/ticket-ledger.models'

// --- Layer IDs (from layer.test.ts) ---
// Gorodok_RAAS_v1, Faction_1=RGF ('Russian Ground Forces'), Faction_2=ADF ('Australian Defence Force')
const LAYER_A = L.fromStoredLayerText('RAW:Gorodok_RAAS_v1 RGF+CombinedArms ADF+Mechanized')!
const LAYER_A_CLASSNAME = 'Gorodok_RAAS_v1'
// Narva_RAAS_v1, Faction_1=CAF, Faction_2=RGF
const LAYER_B = L.fromStoredLayerText('RAW:Narva_RAAS_v1 CAF+CombinedArms RGF+CombinedArms')!

// --- Helpers ---

// Every event the server emits must apply cleanly to the roster the events before it built, since that replay is
// how the feed and every past match are read. A test fails when the server refuses an event as conflicting with
// that roster, or when the replay of what it persisted draws an inconsistent NOOP. A test that seeds currTeams
// directly calls reseedRosters after it.
const replays: { state: PendingEvents.State; noops: CHAT.NoopEvent[] }[] = []
const replayOf = new WeakMap<PendingEvents.State, CHAT.InterpolableState>()
afterEach(() => {
	const failures = replays.flatMap(({ state, noops }) => [
		...noops.map((n) => `replay: ${n.originalEvent.type}: ${n.reason}`),
		...vi
			.mocked(state.log.warn)
			.mock.calls.filter(([msg]) => typeof msg === 'string' && msg.startsWith('refused to persist'))
			.map((args) => `server: ${args.slice(1, 3).join(': ')}`),
	])
	replays.length = 0
	expect(failures).toEqual([])
})

function makeLog(): CS.Logger {
	return {
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
		debug: vi.fn(),
		trace: vi.fn(),
		child: vi.fn(),
	} as unknown as CS.Logger
}

function makeMatchDetails(historyEntryId: number, layerId: L.LayerId): MH.MatchDetails {
	return {
		historyEntryId,
		layerId,
		status: 'in-progress',
		ordinal: 1,
		serverId: 'test',
		isCurrentMatch: true,
		createdAt: null,
	} as unknown as MH.MatchDetails
}

function makeState(
	opts: {
		currentMatch?: PendingEvents.State['currentMatch']
		matchId?: number
		layerId?: L.LayerId
		isNewMatch?: boolean
	} = {},
): { state: PendingEvents.State; hooks: PendingEvents.State['hooks'] } {
	const eventIdCounter = Gen.counter()
	const replay = CHAT.getInitialInterpolatedState()
	const noops: CHAT.NoopEvent[] = []

	const hooks: PendingEvents.State['hooks'] = {
		onNewGameDuringSync: vi.fn().mockResolvedValue({
			match: makeMatchDetails(opts.matchId ?? 1, opts.layerId ?? LAYER_A),
			isNewMatch: opts.isNewMatch ?? true,
		}),
		onNewGameDuringRoll: vi.fn().mockResolvedValue({
			match: makeMatchDetails(opts.matchId ?? 2, opts.layerId ?? LAYER_A),
			nextLayerId: opts.layerId ?? LAYER_A,
		}),
		fetchLayersStatus: () => Promise.resolve(null),
		fetchRecordedNames: () => Promise.resolve(new Map()),
		skipDestroyedOnTrainingLayers: () => true,
		// stands in for the db insert: hands out ids in emission order, exactly as the autoincrement column does
		createEvent: (event) => {
			const id = Gen.next(eventIdCounter)
			const created = { ...event, id } as SE.Event
			const enriched = CHAT.interpolateEvent(replay, created)
			if (enriched.type === 'NOOP' && enriched.cause === 'inconsistent') noops.push(enriched)
			return Promise.resolve(created)
		},
	}
	const state = PendingEvents.init({
		currentMatch: opts.currentMatch ?? 'PENDING',
		counters: { squadId: Gen.counter() },
		log: makeLog(),
		hooks,
	})
	replayOf.set(state, replay)
	replays.push({ state, noops })
	return { state, hooks }
}

async function collect(state: PendingEvents.State): Promise<SE.Event[]> {
	return collectAt(state, 0)
}

// collect while driving process() at a specific wall-clock `time` (for the sync watchdog, which is time-based)
function collectAt(state: PendingEvents.State, time: number): Promise<SE.Event[]> {
	return PendingEvents.process(state, time)
}

function makePlayer(eos: string, teamId: SM.TeamId, opts: Partial<SM.Player> = {}): SM.Player {
	return {
		ids: { eos, playerController: `ctrl_${eos}`, username: eos },
		teamId,
		squadId: null,
		isLeader: false,
		isAdmin: false,
		adminGroups: [],
		role: 'Rifleman_01',
		...opts,
	}
}

function makeSquad(squadId: number, teamId: SM.TeamId, creatorEos: string, uniqueId: number): SM.UniqueSquad {
	return { squadId, teamId, creator: creatorEos, uniqueId, squadName: `Squad ${squadId}`, locked: false }
}

// restates currTeams as the roster persisted so far, for a test that wrote it directly rather than through events
function reseedRosters(state: PendingEvents.State) {
	const teams = state.currTeams ? SM.fromLiveTeams(state.currTeams) : { players: [], squads: [] }
	state.persistedTeams = SM.toLiveTeams(teams)
	for (const player of teams.players) state.persistedRecentPlayerIds.add(SM.PlayerIds.getPlayerId(player.ids))
	const matchId = state.currentMatch === 'PENDING' ? 0 : state.currentMatch.historyEntryId
	state.persistedMatchId = matchId
	CHAT.interpolateEvent(replayOf.get(state)!, { type: 'RESET', id: -1, time: 0, matchId, source: 'slm-started', state: teams })
}

// syncUp assigns squad uniqueIds off a counter, so a test that wants to assert on the one it seeded re-keys it.
function pinSquadUniqueId(state: PendingEvents.State, uniqueId: number) {
	const squads = state.currTeams!.squads
	const [[key, squad]] = squads.entries()
	squads.delete(key)
	squads.set(uniqueId, { ...squad, uniqueId })
	reseedRosters(state)
}

function makeTeams(players: SM.Player[] = [], squads: SM.Squad[] = []): SM.Teams {
	return { players, squads }
}

function makeUnknownLogEvent(time: number): SM.LogEvents.NonChainEvent {
	return { type: 'UNKNOWN', time, chainID: 0, raw: '' }
}

function makeRoundEndedChain(
	time: number,
	winner: { team: SM.TeamId; tickets: number; faction: string; unit: string },
	loser: { team: SM.TeamId; tickets: number; faction: string; unit: string },
): SM.LogEvents.AnyChainEvent {
	return {
		type: 'ROUND_ENDED_CHAIN',
		time,
		events: {
			ROUND_ENDED: { type: 'ROUND_ENDED', time, chainID: 0, raw: '' },
			ROUND_DECIDED_WINNER: {
				type: 'ROUND_DECIDED_WINNER',
				time,
				chainID: 0,
				raw: '',
				...winner,
				layer: 'Gorodok_RAAS_v1',
				map: 'Gorodok',
			},
			ROUND_DECIDED_LOSER: {
				type: 'ROUND_DECIDED_LOSER',
				time,
				chainID: 0,
				raw: '',
				...loser,
				layer: 'Gorodok_RAAS_v1',
				map: 'Gorodok',
			},
		},
	}
}

function makePlayerConnectedChain(time: number, eos: string, controller: string, teamId: SM.TeamId): SM.LogEvents.AnyChainEvent {
	return {
		type: 'PLAYER_CONNECTED_CHAIN',
		time,
		events: {
			PLAYER_CONNECTED: {
				type: 'PLAYER_CONNECTED',
				time,
				chainID: 549,
				raw: '',
				playerIds: { eos, playerController: controller },
				ip: '1.2.3.4',
			},
			PLAYER_JOIN_SUCCEEDED: { type: 'PLAYER_JOIN_SUCCEEDED', time, chainID: 549, raw: '', player: { usernameNoTag: 'Test Player' } },
			PLAYER_ADDED_TO_TEAM: {
				type: 'PLAYER_ADDED_TO_TEAM',
				time,
				chainID: 549,
				raw: '',
				playerIds: { username: 'Test Player' },
				teamId,
			},
		},
	}
}

// Advances state to synced via RCON_CONNECTED + TEAMS_UPDATE, returns the yielded events
async function syncUp(state: PendingEvents.State, opts: { layerId?: L.LayerId; teams?: SM.Teams } = {}): Promise<SE.Event[]> {
	const layerId = opts.layerId ?? LAYER_A
	const teams = opts.teams ?? makeTeams()
	PendingEvents.onRconConnected(state, 100, layerId, layerId)
	PendingEvents.onLogEvent(state, makeUnknownLogEvent(101))
	PendingEvents.onTeamsPolled(state, teams, 100)
	const firstBatch = await collect(state) // RCON_CONNECTED + MAP_SET fire; TEAMS_UPDATE held (no log yet)
	return [...firstBatch]
}

// --- Tests ---

describe('PendingEvents', () => {
	describe('sync flow', () => {
		it('first connection: yields RCON_CONNECTED, MAP_SET, an empty NEW_GAME, then ROSTER_SYNCED with source=slm-started', async () => {
			const { state } = makeState()
			const events = await syncUp(state)
			expect(events).toHaveLength(4)
			expect(events[0]).toMatchObject({ type: 'RCON_CONNECTED' })
			expect(events[1]).toMatchObject({ type: 'MAP_SET' })
			expect(events[2]).toMatchObject({ type: 'NEW_GAME', source: 'slm-started', state: { players: [], squads: [] } })
			expect(events[3]).toMatchObject({ type: 'ROSTER_SYNCED', source: 'slm-started' })
			expect(state.syncState.type).toBe('synced')
		})

		it('second connection: NEW_GAME has source=rcon-reconnected', async () => {
			const { state } = makeState()
			await syncUp(state) // first connection: isFirstConnection becomes true
			PendingEvents.onRconDisconnected(state, 200)
			await collect(state)
			const events = await syncUp(state) // second: isFirstConnection becomes false
			expect(events.find((e) => e.type === 'NEW_GAME')).toMatchObject({ source: 'rcon-reconnected' })
		})

		it('startup into a stored match: confirms the stored roster, emitting only the differences', async () => {
			const { state } = makeState({ isNewMatch: false })
			const p1 = makePlayer('eos-001', 1)
			const p2 = makePlayer('eos-002', 2)
			const stored: SE.Event[] = [
				{ type: 'NEW_GAME', id: 1, time: 0, matchId: 1, source: 'server-roll', layerId: LAYER_A, state: { players: [], squads: [] } },
				{ type: 'PLAYER_CONNECTED', id: 2, time: 1, matchId: 1, player: p1 },
				{ type: 'PLAYER_CONNECTED', id: 3, time: 2, matchId: 1, player: makePlayer('eos-003', 1) },
			]
			PendingEvents.seedPersisted(state, stored)
			for (const event of stored) CHAT.interpolateEvent(replayOf.get(state)!, event)

			const events = await syncUp(state, { teams: makeTeams([p1, p2]) })
			expect(events.find((e) => e.type === 'NEW_GAME')).toBeUndefined()
			const roster = events.filter((e) => e.type !== 'RCON_CONNECTED' && e.type !== 'MAP_SET')
			expect(roster).toEqual([
				expect.objectContaining({ type: 'PLAYER_CONNECTED', resync: true, player: expect.objectContaining({ ids: p2.ids }) }),
				expect.objectContaining({ type: 'PLAYER_DISCONNECTED', resync: true, player: 'eos-003' }),
				expect.objectContaining({ type: 'ROSTER_SYNCED', source: 'slm-started' }),
			])
			expect([...state.currTeams!.players.keys()].sort()).toEqual(['eos-001', 'eos-002'])
		})

		it('connects every polled player as a resync event when the match is new', async () => {
			const { state } = makeState()
			const p1 = makePlayer('eos-001', 1)
			const events = await syncUp(state, { teams: makeTeams([p1]) })
			const connected = events.filter((e) => e.type === 'PLAYER_CONNECTED')
			expect(connected).toEqual([expect.objectContaining({ resync: true, player: expect.objectContaining({ ids: p1.ids }) })])
			expect(events.at(-1)).toMatchObject({ type: 'ROSTER_SYNCED' })
		})

		it('resync connects carry the usernameNoTag of a join log recorded earlier', async () => {
			const { state } = makeState()
			const fetchRecordedNames = vi.fn().mockResolvedValue(new Map([['eos-001', { username: 'eos-001', usernameNoTag: 'One' }]]))
			state.hooks.fetchRecordedNames = fetchRecordedNames
			const events = await syncUp(state, { teams: makeTeams([makePlayer('eos-001', 1)]) })
			expect(fetchRecordedNames).toHaveBeenCalledWith(['eos-001'])
			const connected = events.find((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected
			expect(connected.player.ids.usernameNoTag).toBe('One')
			expect(state.currTeams!.players.get('eos-001')!.ids.usernameNoTag).toBe('One')
		})

		it('RCON_CONNECTED is skipped when syncState is rolling', async () => {
			const { state } = makeState()
			await syncUp(state)
			// Simulate a TransitionMap new-game log event to enter rolling
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 200,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collect(state)
			expect(state.syncState.type).toBe('rolling')

			// RCON_CONNECTED while rolling should be ignored
			PendingEvents.onRconConnected(state, 300, LAYER_A, LAYER_A)
			const events = await collect(state)
			expect(events).toHaveLength(0)
			expect(state.syncState.type).toBe('rolling')
		})
	})

	describe('RCON_DISCONNECTED', () => {
		it('yields RCON_DISCONNECTED, clears currTeams, and resets syncState to desynced', async () => {
			const { state } = makeState()
			await syncUp(state)
			expect(state.syncState.type).toBe('synced')

			PendingEvents.onRconDisconnected(state, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'RCON_DISCONNECTED' })
			expect(state.syncState.type).toBe('desynced')
			expect(state.currTeams).toBeNull()
		})

		it('does not yield RCON_DISCONNECTED if currentMatch is PENDING', async () => {
			const { state } = makeState()
			// never synced, so currentMatch stays PENDING
			PendingEvents.onRconDisconnected(state, 100)
			const events = await collect(state)
			expect(events).toHaveLength(0)
		})

		it('does not change syncState to desynced if rolling', async () => {
			const { state } = makeState()
			await syncUp(state)
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 200,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collect(state)
			expect(state.syncState.type).toBe('rolling')

			PendingEvents.onRconDisconnected(state, 300)
			await collect(state)
			expect(state.syncState.type).toBe('rolling')
		})
	})

	describe('full server roll sequence', () => {
		it('ROUND_ENDED → TransitionMap → new layer + TEAMS_UPDATE → NEW_GAME(server-roll)', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 1 })
			const squad = makeSquad(1, 1, 'eos-001', 100)
			await syncUp(state, { layerId: LAYER_A, teams: makeTeams([p1, p2], [squad]) })
			pinSquadUniqueId(state, 100)
			state.nextLayerId = LAYER_A

			// 1. Round ends
			PendingEvents.onLogEvent(
				state,
				makeRoundEndedChain(
					200,
					{ team: 1, tickets: 300, faction: 'RGF', unit: 'CombinedArms' },
					{
						team: 2,
						tickets: 150,
						faction: 'ADF',
						unit: 'Mechanized',
					},
				),
			)
			const batch1 = await collect(state)
			expect(batch1.map((e) => e.type)).toEqual(['ROUND_ENDED'])

			// 2. Server transitions — TransitionMap NEW_GAME enters rolling, retaining the prior roster as a stale fallback
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 300,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			const batch2 = await collect(state)
			expect(batch2).toHaveLength(0)
			expect(state.syncState.type).toBe('rolling')
			expect(state.currTeams?.players).toHaveLength(2)

			// 3. Actual layer loads — NEW_GAME carries over the connected players, with no team or squad
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 400,
				chainID: 0,
				raw: '',
				mapClassname: 'Gorodok',
				layerClassname: LAYER_A_CLASSNAME,
			})
			const batch3 = await collect(state)
			expect(batch3).toHaveLength(1)
			expect(batch3[0]).toMatchObject({ type: 'NEW_GAME', source: 'server-roll' })
			const baseline = (batch3[0] as SE.NewGame).state!
			expect(baseline.squads).toEqual([])
			expect(baseline.players.map((p) => [p.ids.eos, p.teamId, p.squadId, p.isLeader])).toEqual([
				['eos-001', null, null, false],
				['eos-002', null, null, false],
			])
			expect(state.syncState).toMatchObject({ type: 'rolling', newGameEvent: expect.objectContaining({ type: 'NEW_GAME' }) })

			// 4. The first poll after the roll is confirmed against that baseline as resync events
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 2), makePlayer('eos-new', 1)]), 401)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(402))
			const batch4 = await collect(state)

			expect(batch4).toEqual([
				expect.objectContaining({ type: 'PLAYER_CONNECTED', resync: true, player: expect.objectContaining({ teamId: 1 }) }),
				expect.objectContaining({ type: 'PLAYER_DISCONNECTED', resync: true, player: 'eos-002' }),
				expect.objectContaining({ type: 'PLAYER_CHANGED_TEAM', resync: true, player: 'eos-001', newTeamId: 2 }),
				expect.objectContaining({ type: 'ROSTER_SYNCED', source: 'server-roll' }),
			])
			expect(state.syncState.type).toBe('synced')
		})

		// A ListPlayers response can be in flight across the (near-instant, in tests) roll: it still reflects the
		// pre-roll roster yet is RECEIVED after the destination NEW_GAME. Gating roll completion on receive time
		// would let that stale snapshot complete the resync, and the next genuine poll -- showing the automatic
		// side-swap -- would then surface as an organic PLAYER_CHANGED_TEAM. Gating on polledAt (issue time) rejects it.
		it('a poll in flight across the roll (received after the boundary but issued before it) does not complete the roll', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			await syncUp(state, { layerId: LAYER_A, teams: makeTeams([makePlayer('eos-001', 1)]) })
			state.nextLayerId = LAYER_A

			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 300,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collect(state)
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 400,
				chainID: 0,
				raw: '',
				mapClassname: 'Gorodok',
				layerClassname: LAYER_A_CLASSNAME,
			})
			await collect(state)
			expect(state.syncState).toMatchObject({ type: 'rolling', newGameEvent: expect.objectContaining({ time: 400 }) })

			// received at 410 (after the 400 boundary), issued at 350 (before it): still the pre-roll roster (team 1)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1)]), 410, 350)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(411))
			const staleBatch = await collect(state)
			expect(staleBatch).toEqual([])
			expect(state.syncState.type).toBe('rolling')

			// the genuine first post-roll poll: issued after the boundary, carrying the swapped roster (team 2)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 2)]), 500, 450)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(501))
			const rollBatch = await collect(state)
			expect(rollBatch).toEqual([
				expect.objectContaining({ type: 'PLAYER_CHANGED_TEAM', resync: true, player: 'eos-001', newTeamId: 2 }),
				expect.objectContaining({ type: 'ROSTER_SYNCED', source: 'server-roll' }),
			])
			expect(state.syncState.type).toBe('synced')
		})

		it('a squad formed during the roll is resynced with its members and leader', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			await syncUp(state, { layerId: LAYER_A, teams: makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1)]) })
			state.nextLayerId = LAYER_A
			for (const [time, layerClassname] of [
				[300, 'TransitionMap'],
				[400, LAYER_A_CLASSNAME],
			] as const) {
				PendingEvents.onLogEvent(state, { type: 'NEW_GAME', time, chainID: 0, raw: '', mapClassname: 'Gorodok', layerClassname })
				await collect(state)
			}

			const squad: SM.Squad = { squadId: 1, teamId: 2, creator: 'eos-001', squadName: 'Squad 1', locked: false }
			const players = [makePlayer('eos-001', 2, { squadId: 1, isLeader: true }), makePlayer('eos-002', 2, { squadId: 1 })]
			PendingEvents.onTeamsPolled(state, makeTeams(players, [squad]), 401)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(402))
			const batch = await collect(state)

			expect(batch.every((e) => e.type === 'ROSTER_SYNCED' || ('resync' in e && e.resync))).toBe(true)
			expect(batch.map((e) => e.type).sort()).toEqual(
				[
					'PLAYER_CHANGED_TEAM',
					'PLAYER_CHANGED_TEAM',
					'PLAYER_JOINED_SQUAD',
					'PLAYER_JOINED_SQUAD',
					'PLAYER_PROMOTED_TO_LEADER',
					'ROSTER_SYNCED',
					'SQUAD_CREATED',
				].sort(),
			)
			const uniqueId = (batch.find((e) => e.type === 'SQUAD_CREATED') as SE.SquadCreated).squad.uniqueId
			expect(state.currTeams!.players.get('eos-001')).toMatchObject({ teamId: 2, squadId: 1, isLeader: true })
			expect(state.currTeams!.players.get('eos-002')).toMatchObject({ teamId: 2, squadId: 1, isLeader: false })
			expect([...state.currTeams!.squads.keys()]).toEqual([uniqueId])
		})

		it('a player still loading after the roll stays on the roster with no team until a poll places them', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			await syncUp(state, { layerId: LAYER_A, teams: makeTeams([makePlayer('eos-001', 1), makePlayer('eos-straggler', 1)]) })
			state.nextLayerId = LAYER_A

			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 300,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collect(state)
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 400,
				chainID: 0,
				raw: '',
				mapClassname: 'Gorodok',
				layerClassname: LAYER_A_CLASSNAME,
			})
			await collect(state)

			// first post-roll poll: eos-001 teamed, eos-straggler still loading (team-less)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-straggler', 1, { teamId: null })]), 401)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(402))
			const rollBatch = await collect(state)
			expect(rollBatch.map((e) => e.type)).toEqual(['PLAYER_CHANGED_TEAM', 'ROSTER_SYNCED'])
			expect(state.syncState.type).toBe('synced')
			expect(state.currTeams!.players.get('eos-straggler')?.teamId).toBeNull()

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-straggler', 2)]), 500)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(501))
			const batch2 = await collect(state)
			expect(batch2).toContainEqual(expect.objectContaining({ type: 'PLAYER_CHANGED_TEAM', player: 'eos-straggler', newTeamId: 2 }))
			expect(batch2.some((e) => e.type === 'PLAYER_CONNECTED' || e.type === 'PLAYER_RECONCILED')).toBe(false)
			expect(state.currTeams!.players.get('eos-straggler')?.teamId).toBe(2)
		})

		it('a replay of the new match alone knows a carried-over player who chats before they have a team', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			await syncUp(state, { layerId: LAYER_A, teams: makeTeams([makePlayer('eos-001', 1), makePlayer('eos-straggler', 2)]) })
			state.nextLayerId = LAYER_A
			const persisted: SE.Event[] = []
			for (const layerClassname of ['TransitionMap', LAYER_A_CLASSNAME]) {
				PendingEvents.onLogEvent(state, { type: 'NEW_GAME', time: 300, chainID: 0, raw: '', mapClassname: 'Gorodok', layerClassname })
				persisted.push(...(await collect(state)))
			}
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-straggler', 1, { teamId: null })]), 401)
			PendingEvents.onRconEvent(state, {
				type: 'CHAT_MESSAGE',
				time: 410,
				channelType: 'ChatAll',
				message: 'loading...',
				playerIds: { eos: 'eos-straggler', username: 'Straggler' },
			})
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(420))
			persisted.push(...(await collect(state)))

			// the NEW_GAME's baseline names them, so the chat needs no `seen`
			expect(persisted.find((e) => e.type === 'CHAT_MESSAGE')).not.toHaveProperty('seen')
			const newMatch = persisted.slice(persisted.findIndex((e) => e.type === 'NEW_GAME' && e.source === 'server-roll'))
			const replay = CHAT.getInitialInterpolatedState()
			const noops = newMatch.map((e) => CHAT.interpolateEvent(replay, e)).filter((e) => e.type === 'NOOP' && e.cause === 'inconsistent')
			expect(noops).toEqual([])
		})

		it('defers sync on a transitional poll where players exist but none are teamed', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			PendingEvents.onRconConnected(state, 100, LAYER_A, LAYER_A)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(101))
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1, { teamId: null })]), 100)
			const batch = await collect(state)
			// the NEW_GAME is emitted at connect, but the resync waits
			expect(batch.some((e) => e.type === 'NEW_GAME')).toBe(true)
			expect(batch.some((e) => e.type === 'ROSTER_SYNCED')).toBe(false)
			expect(state.syncState.type).toBe('syncing')

			// once a player is teamed, the resync completes
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1)]), 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const batch2 = await collect(state)
			expect(batch2.some((e) => e.type === 'ROSTER_SYNCED')).toBe(true)
			expect(state.syncState.type).toBe('synced')
		})
	})

	describe('rolling / server-roll flow', () => {
		it('TransitionMap NEW_GAME sets rolling and retains the prior roster as a stale fallback', async () => {
			const { state } = makeState()
			await syncUp(state, { teams: makeTeams([makePlayer('eos-001', 1)]) })
			expect(state.currTeams?.players).toHaveLength(1)

			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 200,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collect(state)

			expect(state.syncState.type).toBe('rolling')
			// the roster is kept (stale) rather than nulled; the post-roll NEW_GAME replaces it
			expect(state.currTeams?.players).toHaveLength(1)
		})

		it('non-TransitionMap NEW_GAME yields NEW_GAME(server-roll), then the poll resyncs the roster', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			await syncUp(state, { layerId: LAYER_A })

			// TransitionMap first (sets expectedNewLayer to nextLayerId)
			state.nextLayerId = LAYER_A
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 200,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collect(state)

			// Actual layer transition
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 300,
				chainID: 0,
				raw: '',
				mapClassname: 'Gorodok',
				layerClassname: LAYER_A_CLASSNAME,
			})
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-new', 1)]), 400)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(500))
			const events = await collect(state)

			expect(events).toEqual([
				expect.objectContaining({ type: 'NEW_GAME', source: 'server-roll', state: { players: [], squads: [] } }),
				expect.objectContaining({ type: 'PLAYER_CONNECTED', resync: true }),
				expect.objectContaining({ type: 'ROSTER_SYNCED', source: 'server-roll' }),
			])
		})
	})

	describe('sync watchdog', () => {
		it('force-resyncs from RCON when wedged in rolling past the timeout', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			await syncUp(state, { layerId: LAYER_A })
			// RCON can report the current layer, so the resync can proceed; the new match is treated as new.
			state.hooks.fetchLayersStatus = vi.fn().mockResolvedValue({ currentLayer: { id: LAYER_A } })
			state.hooks.onNewGameDuringSync = vi.fn().mockResolvedValue({ match: makeMatchDetails(3, LAYER_A), isNewMatch: true })

			// enter rolling via a TransitionMap NEW_GAME whose real-layer NEW_GAME log never arrives
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 1000,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collectAt(state, 1000)
			expect(state.syncState.type).toBe('rolling')

			// a tick while rolling arms the watchdog clock; still within the timeout -> no fire
			const armed = await collectAt(state, 2000)
			expect(armed.some((e) => e.type === 'NEW_GAME')).toBe(false)
			expect(state.syncState.type).toBe('rolling')

			// past the timeout -> watchdog forces a resync back to syncing, emitting a NEW_GAME(new-game-detected)
			const fireTime = 2000 + PendingEvents.SYNC_WATCHDOG_TIMEOUT_MS + 1
			const fired = await collectAt(state, fireTime)
			expect(fired.some((e) => e.type === 'NEW_GAME' && (e as SE.NewGame).source === 'new-game-detected')).toBe(true)
			expect(state.syncState.type).toBe('syncing')

			// the next teams poll after the resync boundary completes it
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 1)]), fireTime + 100)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(fireTime + 101))
			await collectAt(state, fireTime + 200)
			expect(state.syncState.type).toBe('synced')
		})

		it('does not fire during a normal (prompt) roll', async () => {
			const { state } = makeState({ layerId: LAYER_A })
			await syncUp(state, { layerId: LAYER_A })
			state.nextLayerId = LAYER_A
			state.hooks.fetchLayersStatus = vi.fn().mockResolvedValue({ currentLayer: { id: LAYER_A } })

			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 1000,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collectAt(state, 1000)
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 1100,
				chainID: 0,
				raw: '',
				mapClassname: 'Gorodok',
				layerClassname: LAYER_A_CLASSNAME,
			})
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 1)]), 1200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(1300))
			const events = await collectAt(state, 1400)

			expect(state.syncState.type).toBe('synced')
			expect(state.hooks.fetchLayersStatus).not.toHaveBeenCalled()
			expect(events.some((e) => e.type === 'NEW_GAME' && (e as SE.NewGame).source === 'new-game-detected')).toBe(false)
		})

		it('a failed layer resolution during a roll leaves plain rolling (no newGameEvent), never completing against the stale match', async () => {
			const { state } = makeState({ layerId: LAYER_A, matchId: 1 })
			await syncUp(state, { layerId: LAYER_A }) // synced on match 1
			state.hooks.fetchLayersStatus = vi.fn().mockResolvedValue(null) // resolution will fail during the roll

			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 1000,
				chainID: 0,
				raw: '',
				mapClassname: 'Transition',
				layerClassname: 'TransitionMap',
			})
			await collectAt(state, 1000)
			// real-layer NEW_GAME whose classname mismatches the expected layer -> must fetchLayersStatus (which fails)
			PendingEvents.onLogEvent(state, {
				type: 'NEW_GAME',
				time: 1100,
				chainID: 0,
				raw: '',
				mapClassname: 'Kohat',
				layerClassname: 'Kohat_RAAS_v1',
			})
			const rollBatch = await collectAt(state, 1100)

			expect(state.hooks.fetchLayersStatus).toHaveBeenCalled()
			expect(rollBatch.some((e) => e.type === 'NEW_GAME')).toBe(false)
			// plain rolling, crucially WITHOUT a newGameEvent
			expect(state.syncState).toEqual({ type: 'rolling' })

			// a subsequent poll must NOT complete the roll (no RESET against the stale match)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 1)]), 1200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(1300))
			const pollBatch = await collectAt(state, 1400)
			expect(pollBatch.some((e) => e.type === 'RESET')).toBe(false)
			expect(state.syncState.type).toBe('rolling')
		})
	})

	describe('rcon event timing', () => {
		it('rcon events are held until a log event advances the clock past their timestamp', async () => {
			const { state } = makeState()
			await syncUp(state)

			const squadCreatedEvent: SM.RconEvents.Event = {
				type: 'SQUAD_CREATED',
				time: 200,
				squadId: 1,
				squadName: 'Alpha',
				teamName: 'Russian Ground Forces',
				creatorIds: { eos: 'eos-001', playerController: 'ctrl_eos-001', username: 'eos-001' },
			}
			state.currTeams!.players.set('eos-001', makePlayer('eos-001', 1))
			reseedRosters(state)
			PendingEvents.onRconEvent(state, squadCreatedEvent)

			// No log event at t>=200 yet — rcon event should not fire
			const batch1 = await collect(state)
			expect(batch1).toHaveLength(0)
			expect(state.eventBufs.rconEmittedEvents).toHaveLength(1)

			// Add a log event past t=200
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const batch2 = await collect(state)
			expect(batch2).toHaveLength(1)
			expect(batch2[0]).toMatchObject({ type: 'SQUAD_CREATED' })
			expect(state.eventBufs.rconEmittedEvents).toHaveLength(0)
		})
	})

	describe('ROUND_ENDED_CHAIN', () => {
		it('yields ROUND_ENDED with team1 outcome when team1 wins', async () => {
			const { state } = makeState()
			await syncUp(state)

			PendingEvents.onLogEvent(
				state,
				makeRoundEndedChain(
					200,
					{ team: 1, tickets: 300, faction: 'RGF', unit: 'CombinedArms' },
					{
						team: 2,
						tickets: 150,
						faction: 'ADF',
						unit: 'Mechanized',
					},
				),
			)
			const events = await collect(state)

			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ROUND_ENDED',
				outcome: { type: 'team1', team1Tickets: 300, team2Tickets: 150 },
			})
		})

		it('yields ROUND_ENDED with team2 outcome when team2 wins', async () => {
			const state = makeSyncedState([], [])

			PendingEvents.onLogEvent(
				state,
				makeRoundEndedChain(
					200,
					{ team: 2, tickets: 250, faction: 'ADF', unit: 'Mechanized' },
					{
						team: 1,
						tickets: 100,
						faction: 'RGF',
						unit: 'CombinedArms',
					},
				),
			)
			const events = await collect(state)

			expect(events[0]).toMatchObject({
				type: 'ROUND_ENDED',
				outcome: { type: 'team2', team1Tickets: 100, team2Tickets: 250 },
			})
		})

		it('debug__ticketOutcome overrides ROUND_DECIDED data and is deleted after processing', async () => {
			const state = makeSyncedState([], [])

			state.debug__ticketOutcome = { team1: 400, team2: 200 }

			PendingEvents.onLogEvent(
				state,
				makeRoundEndedChain(
					200,
					{ team: 2, tickets: 999, faction: 'ADF', unit: 'Mechanized' },
					{
						team: 1,
						tickets: 0,
						faction: 'RGF',
						unit: 'CombinedArms',
					},
				),
			)
			const events = await collect(state)

			expect(events[0]).toMatchObject({
				type: 'ROUND_ENDED',
				outcome: { type: 'team1', team1Tickets: 400, team2Tickets: 200 },
			})
			expect(state.debug__ticketOutcome).toBeUndefined()
		})

		it('debug__ticketOutcome yields draw when ticket counts are equal', async () => {
			const state = makeSyncedState([], [])

			state.debug__ticketOutcome = { team1: 200, team2: 200 }

			PendingEvents.onLogEvent(
				state,
				makeRoundEndedChain(
					200,
					{ team: 1, tickets: 200, faction: 'RGF', unit: 'CombinedArms' },
					{
						team: 2,
						tickets: 200,
						faction: 'ADF',
						unit: 'Mechanized',
					},
				),
			)
			const events = await collect(state)

			expect(events[0]).toMatchObject({ type: 'ROUND_ENDED', outcome: { type: 'draw' } })
		})
	})

	describe('PLAYER_CONNECTED_CHAIN', () => {
		it('adds the player to currTeams and yields PLAYER_CONNECTED immediately', async () => {
			const { state } = makeState()
			await syncUp(state)

			PendingEvents.onLogEvent(state, makePlayerConnectedChain(300, 'eos-001', 'ctrl-001', 1))
			const events = await collect(state)

			const connected = events.find((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected
			expect(connected).toBeDefined()
			expect(connected.player).toMatchObject({ ids: expect.objectContaining({ eos: 'eos-001', username: 'Test Player' }), teamId: 1 })
			expect(state.currTeams!.players.get('eos-001')).toBeDefined()
		})

		// Squad omits the added-to-team line for about 3% of joins
		it("takes the team from the joiner's spawn role when the added-to-team line is missing", async () => {
			const connectWithRole = (time: number, eos: string, pc: string, deployRole: string): SM.LogEvents.AnyChainEvent => {
				const chain = makePlayerConnectedChain(time, eos, `ctrl-${eos}`, 1) as Extract<
					SM.LogEvents.AnyChainEvent,
					{ type: 'PLAYER_CONNECTED_CHAIN' }
				>
				const { PLAYER_ADDED_TO_TEAM: _, ...events } = chain.events
				return {
					...chain,
					events: {
						...events,
						PLAYER_RESTARTED: { type: 'PLAYER_RESTARTED', time, chainID: 549, raw: '', playerController: pc, deployRole },
					},
				}
			}
			const { state } = makeState()
			await syncUp(state)

			// LAYER_A fields RGF as Team 1 and ADF as Team 2
			PendingEvents.onLogEvent(state, connectWithRole(300, 'eos-001', 'Test Player', 'ADF_Rifleman_01'))
			// someone else's respawn says nothing about the joiner
			PendingEvents.onLogEvent(state, connectWithRole(301, 'eos-002', 'Other Player', 'ADF_Rifleman_01'))
			PendingEvents.onLogEvent(state, connectWithRole(302, 'eos-003', 'Test Player', 'Rifleman_01'))
			const connected = (await collect(state)).filter((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected[]

			expect(connected.map((e) => [e.player.ids.eos, e.player.teamId])).toEqual([
				['eos-001', 2],
				['eos-002', 1],
				['eos-003', 1],
			])
			expect(vi.mocked(state.log.warn).mock.calls.map((call) => call[0])).toEqual([
				expect.stringContaining('its RestartPlayer names'),
				expect.stringContaining('names neither faction'),
			])
		})

		it('marks player as admin if their eos id is in admins set', async () => {
			const state = makeSyncedState([makePlayer('eos-002', 1)], [])

			state.admins.add('eos-001')

			PendingEvents.onLogEvent(state, makePlayerConnectedChain(300, 'eos-001', 'ctrl-001', 1))
			const events = await collect(state)

			const connected = events.find((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected
			expect(connected.player.isAdmin).toBe(true)
		})

		// The log stream can be delayed past the poll that already carried the player -- across a roll the RESET
		// absorbs everyone who connected during the loading screen, and the connect line can land after it.
		it('yields nothing for a player the roster already holds', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			PendingEvents.onLogEvent(state, makePlayerConnectedChain(300, 'eos-001', 'ctrl-001', 1))
			const events = await collect(state)

			expect(events.filter((e) => e.type === 'PLAYER_CONNECTED')).toEqual([])
			expect([...state.currTeams!.players.values()].filter((p) => p.ids.eos === 'eos-001')).toHaveLength(1)
		})

		it('reconciles the usernameNoTag of a held player that lacks it, once', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			PendingEvents.onLogEvent(state, makePlayerConnectedChain(300, 'eos-001', 'ctrl-001', 1))
			const events = await collect(state)
			const reconciled = events.filter((e) => e.type === 'PLAYER_RECONCILED') as SE.PlayerReconciled[]
			expect(reconciled).toHaveLength(1)
			expect(reconciled[0].player.ids).toMatchObject({ eos: 'eos-001', username: 'eos-001', usernameNoTag: 'Test Player' })
			expect(state.currTeams!.players.get('eos-001')!.ids.usernameNoTag).toBe('Test Player')

			PendingEvents.onLogEvent(state, makePlayerConnectedChain(400, 'eos-001', 'ctrl-001', 1))
			expect(await collect(state)).toEqual([])
		})
	})

	describe('PLAYER_DISCONNECTED', () => {
		it('removes player from currTeams and yields PLAYER_DISCONNECTED', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DISCONNECTED',
				time: 200,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-001', playerController: 'ctrl_eos-001' },
				ip: '1.2.3.4',
			})
			const events = await collect(state)

			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'PLAYER_DISCONNECTED' })
			expect(state.currTeams?.players).toHaveLength(0)
		})

		it('a poll requested before the disconnect does not reconnect the player', async () => {
			const leaver = makePlayer('eos-001', 1, { squadId: 1 })
			const squad = makeSquad(1, 1, 'eos-002', 100)
			const stayer = makePlayer('eos-002', 1, { squadId: 1, isLeader: true })
			const state = makeSyncedState([leaver, stayer], [squad])
			pinSquadUniqueId(state, 100)

			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DISCONNECTED',
				time: 200,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-001', playerController: 'ctrl_eos-001' },
				ip: '1.2.3.4',
			})
			PendingEvents.onTeamsPolled(state, makeTeams([leaver, stayer], [squad]), 201, 199)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(202))
			expect((await collect(state)).map((e) => e.type)).toEqual(['PLAYER_LEFT_SQUAD', 'PLAYER_DISCONNECTED'])
			expect([...state.currTeams!.players.keys()]).toEqual(['eos-002'])

			// the server keeps listing a player for a moment after their disconnect line, so a poll requested after it
			// that still lists them is not a reconnect either, until a poll stops listing them
			PendingEvents.onTeamsPolled(state, makeTeams([leaver, stayer], [squad]), 251, 250)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(252))
			expect(await collect(state)).toEqual([])
			PendingEvents.onTeamsPolled(state, makeTeams([stayer], [squad]), 280)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(281))
			expect(await collect(state)).toEqual([])

			// once a poll has stopped listing them, one that lists them again is believed: a rejoin whose connect line was lost
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 2)]), 300)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(301))
			expect((await collect(state)).map((e) => e.type)).toEqual(expect.arrayContaining(['PLAYER_CONNECTED']))
		})

		it('a player the server still lists long after their disconnect line is back', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DISCONNECTED',
				time: 200,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-001', playerController: 'ctrl_eos-001' },
				ip: '1.2.3.4',
			})
			await collect(state)

			const later = 200 + PendingEvents.DISCONNECTED_LISTING_GRACE_MS + 1
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1)]), later)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(later + 1))
			expect((await collect(state)).map((e) => e.type)).toEqual(expect.arrayContaining(['PLAYER_CONNECTED']))
		})

		it('yields PLAYER_LEFT_SQUAD before PLAYER_DISCONNECTED when player is in a squad', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1 })
			const squad = makeSquad(1, 1, 'eos-001', 100)
			const state = makeSyncedState([p1], [squad])

			// Patch uniqueId onto state
			pinSquadUniqueId(state, 100)

			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DISCONNECTED',
				time: 200,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-001', playerController: 'ctrl_eos-001' },
				ip: '1.2.3.4',
			})
			const events = await collect(state)

			const types = events.map((e) => e.type)
			expect(types).toContain('PLAYER_LEFT_SQUAD')
			expect(types).toContain('PLAYER_DISCONNECTED')
		})
	})

	describe('SQUAD_CREATED (rcon)', () => {
		it('creates squad, updates player.squadId, yields SQUAD_CREATED', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_CREATED',
				time: 200,
				squadId: 1,
				squadName: 'Alpha',
				teamName: 'Russian Ground Forces',
				creatorIds: { eos: 'eos-001', playerController: 'ctrl_eos-001', username: 'eos-001' },
			})
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'SQUAD_CREATED', squad: expect.objectContaining({ squadName: 'Alpha', teamId: 1 }) })
			expect(state.currTeams?.squads).toHaveLength(1)
			expect([...state.currTeams!.players.values()][0].squadId).toBe(1)
		})

		it('names a creator whose connect has not been recorded yet', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_CREATED',
				time: 200,
				squadId: 1,
				squadName: 'Alpha',
				teamName: 'Russian Ground Forces',
				creatorIds: { eos: 'eos-new', playerController: 'ctrl_eos-new', username: 'New' },
			})
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			expect((await collect(state)).find((e) => e.type === 'SQUAD_CREATED')).toMatchObject({
				squad: { creator: 'eos-new' },
				seen: { ids: { eos: 'eos-new', username: 'New' } },
			})
		})

		it('resolves to team 2 when faction matches Faction_2', async () => {
			const state = makeSyncedState([makePlayer('eos-002', 2)], [])

			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_CREATED',
				time: 200,
				squadId: 1,
				squadName: 'Bravo',
				teamName: 'Australian Defence Force',
				creatorIds: { eos: 'eos-002', playerController: 'ctrl_eos-002', username: 'eos-002' },
			})
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events[0]).toMatchObject({ type: 'SQUAD_CREATED', squad: expect.objectContaining({ teamId: 2 }) })
		})

		it('a poll requested before the squad was created does not disband it', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_CREATED',
				time: 200,
				squadId: 1,
				squadName: 'Alpha',
				teamName: 'Russian Ground Forces',
				creatorIds: { eos: 'eos-001', playerController: 'ctrl_eos-001', username: 'eos-001' },
			})
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1)], []), 201, 199)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(202))
			expect((await collect(state)).map((e) => e.type)).toEqual(['SQUAD_CREATED'])
			const [squad] = state.currTeams!.squads.values()

			const withSquad = makeTeams([makePlayer('eos-001', 1, { squadId: 1, isLeader: true })], [squad])
			PendingEvents.onTeamsPolled(state, withSquad, 300)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(301))
			expect(await collect(state)).toEqual([])

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1)], []), 400)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(401))
			expect((await collect(state)).map((e) => e.type)).toEqual(expect.arrayContaining(['PLAYER_LEFT_SQUAD', 'SQUAD_DISBANDED']))
		})
	})

	describe('SQUAD_RENAMED (rcon)', () => {
		it('yields SQUAD_RENAMED with old and new names', async () => {
			const p1 = makePlayer('eos-001', 1)
			const squad = makeSquad(1, 1, 'eos-001', 100)
			const state = makeSyncedState([p1], [squad])

			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_RENAMED',
				time: 200,
				squadId: 1,
				teamId: 1,
				oldSquadName: 'Alpha',
				newSquadName: 'Bravo',
			})
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'SQUAD_RENAMED', oldSquadName: 'Alpha', newSquadName: 'Bravo', uniqueId: 100 })
		})
	})

	describe('TEAMS_UPDATE reconciliation (synced)', () => {
		it('yields TICKETS_CHANGED only when the polled tickets move', async () => {
			const p1 = makePlayer('eos-001', 1)
			const state = makeSyncedState([p1], [])
			const polls: [number, SM.Tickets | null][] = [
				[200, [300, 300]],
				[300, [300, 300]],
				[400, null],
				[500, [299, 300]],
			]
			const emitted: SE.Event[] = []
			for (const [time, tickets] of polls) {
				PendingEvents.onTeamsPolled(state, makeTeams([p1]), time, time, tickets)
				PendingEvents.onLogEvent(state, makeUnknownLogEvent(time + 1))
				emitted.push(...(await collect(state)).filter((e) => e.type === 'TICKETS_CHANGED'))
			}
			expect(emitted).toMatchObject([
				{ time: 200, team1Tickets: 300, team2Tickets: 300 },
				{ time: 500, team1Tickets: 299, team2Tickets: 300 },
			])
		})

		it('yields PLAYER_CHANGED_TEAM when a player switches teams', async () => {
			const p1 = makePlayer('eos-001', 1)
			const state = makeSyncedState([p1], [])

			const updatedTeams = makeTeams([makePlayer('eos-001', 2)])
			PendingEvents.onTeamsPolled(state, updatedTeams, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events.some((e) => e.type === 'PLAYER_CHANGED_TEAM')).toBe(true)
			expect([...state.currTeams!.players.values()][0].teamId).toBe(2)
		})

		// prod: four players named exactly "Dan". The roster diff paired each poll row with the wrong same-named
		// player, so every poll re-emitted PLAYER_CHANGED_TEAM to the team the player was already on. The fold
		// applies the mutation by eos, so it was a no-op and the flood never converged.
		describe('players sharing a username', () => {
			const dan = (eos: string, teamId: SM.TeamId) =>
				makePlayer(eos, teamId, { ids: { eos, playerController: `ctrl_${eos}`, username: 'Dan' } })

			it('emits nothing when an unchanged roster is polled repeatedly', async () => {
				const state = makeSyncedState([dan('eos-dan-a', 1), dan('eos-dan-b', 2)], [])

				for (const time of [200, 300, 400]) {
					PendingEvents.onTeamsPolled(state, makeTeams([dan('eos-dan-a', 1), dan('eos-dan-b', 2)]), time)
					PendingEvents.onLogEvent(state, makeUnknownLogEvent(time + 1))
					const events = await collect(state)
					expect(events.filter((e) => e.type === 'PLAYER_CHANGED_TEAM')).toEqual([])
				}
			})

			it('still attributes a real team change to the player who actually moved', async () => {
				const state = makeSyncedState([dan('eos-dan-a', 1), dan('eos-dan-b', 2)], [])

				PendingEvents.onTeamsPolled(state, makeTeams([dan('eos-dan-a', 2), dan('eos-dan-b', 2)]), 200)
				PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
				const events = await collect(state)

				const changed = events.filter((e) => e.type === 'PLAYER_CHANGED_TEAM') as SE.PlayerChangedTeam[]
				expect(changed).toHaveLength(1)
				expect(changed[0]).toMatchObject({ player: 'eos-dan-a', newTeamId: 2 })
			})
		})

		it('yields PLAYER_LEFT_SQUAD + SQUAD_DISBANDED when a player leaves a squad and was the only member', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1 })
			const squad = makeSquad(1, 1, 'eos-001', 100)
			const state = makeSyncedState([p1], [squad])

			const updatedTeams = makeTeams([makePlayer('eos-001', 1, { squadId: null })], [])
			PendingEvents.onTeamsPolled(state, updatedTeams, 200)

			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const types = events.map((e) => e.type)
			expect(types).toContain('PLAYER_LEFT_SQUAD')
			expect(types).toContain('SQUAD_DISBANDED')
		})

		it('yields PLAYER_PROMOTED_TO_LEADER when player becomes leader', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: false })
			const squad = makeSquad(1, 1, 'eos-001', 100)
			const state = makeSyncedState([p1], [squad])

			const updatedTeams = makeTeams([makePlayer('eos-001', 1, { squadId: 1, isLeader: true })], [squad])
			PendingEvents.onTeamsPolled(state, updatedTeams, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events.some((e) => e.type === 'PLAYER_PROMOTED_TO_LEADER')).toBe(true)
		})

		it('yields PLAYER_DETAILS_CHANGED when role changes', async () => {
			const p1 = makePlayer('eos-001', 1, { role: 'Rifleman_01' })
			const state = makeSyncedState([p1], [])

			const updatedTeams = makeTeams([makePlayer('eos-001', 1, { role: 'Medic_01' })])
			PendingEvents.onTeamsPolled(state, updatedTeams, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events.some((e) => e.type === 'PLAYER_DETAILS_CHANGED')).toBe(true)
		})

		it('yields SQUAD_DETAILS_CHANGED when squad locked status changes', async () => {
			const squad = makeSquad(1, 1, 'eos-001', 100)
			const state = makeSyncedState([makePlayer('eos-001', 1, { squadId: 1 })], [squad])
			pinSquadUniqueId(state, 100)

			const updatedSquad = { ...squad, locked: true }
			const updatedTeams = makeTeams([...state.currTeams!.players.values()], [updatedSquad])
			PendingEvents.onTeamsPolled(state, updatedTeams, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events.some((e) => e.type === 'SQUAD_DETAILS_CHANGED')).toBe(true)
		})

		it('emits PLAYER_CONNECTED for a teamed player we never saw before (genuine arrival / missed connect log)', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			// eos-002 is on the server per RCON but was never added to currTeams and was never seen team-less (e.g.
			// their connect log dropped during a roll and they were already teamed by the time RCON listed them).
			const polled = makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 2)])
			PendingEvents.onTeamsPolled(state, polled, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const connects = events.filter((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected[]
			expect(connects).toHaveLength(1)
			expect(connects[0].player.ids.eos).toBe('eos-002')
			expect(connects[0].player.teamId).toBe(2)
			expect(events.some((e) => e.type === 'PLAYER_RECONCILED')).toBe(false)
			expect(state.currTeams!.players.has('eos-002')).toBe(true)
		})

		it("fills a polled arrival's usernameNoTag from a join log recorded earlier", async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			const fetchRecordedNames = vi.fn().mockResolvedValue(new Map([['eos-002', { username: 'eos-002', usernameNoTag: 'Two' }]]))
			state.hooks.fetchRecordedNames = fetchRecordedNames

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 2)]), 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(fetchRecordedNames).toHaveBeenCalledWith(['eos-002'])
			const connected = events.find((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected
			expect(connected.player.ids.usernameNoTag).toBe('Two')
		})

		it('still adds a polled arrival when the usernameNoTag lookup fails', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			state.hooks.fetchRecordedNames = vi.fn().mockRejectedValue(new Error('db down'))

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 2)]), 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const connected = events.find((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected
			expect(connected.player.ids.eos).toBe('eos-002')
			expect(connected.player.ids.usernameNoTag).toBeUndefined()
		})

		it('emits PLAYER_RECONCILED (not PLAYER_CONNECTED) for a player we saw team-less who then gets a team', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			// poll 1: eos-002 present but still loading (team-less) -> tracked, not added, no event
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1, { teamId: null })]), 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const batch1 = await collect(state)
			expect(batch1.some((e) => e.type === 'PLAYER_CONNECTED' || e.type === 'PLAYER_RECONCILED')).toBe(false)
			expect(state.currTeams!.players.has('eos-002')).toBe(false)

			// poll 2: eos-002 now teamed -> backfill of a player we were tracking -> PLAYER_RECONCILED
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 2)]), 300)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(301))
			const batch2 = await collect(state)
			expect(batch2.some((e) => e.type === 'PLAYER_RECONCILED')).toBe(true)
			expect(batch2.some((e) => e.type === 'PLAYER_CONNECTED')).toBe(false)
			expect(state.currTeams!.players.get('eos-002')?.teamId).toBe(2)
		})

		// the log stream reports neither, so a player who arrived on it holds placeholders until a poll corrects them
		it("emits PLAYER_RECONCILED when the poll disagrees about a tracked player's role or admin groups", async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1, { role: 'unknown', adminGroups: [] })], [])

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1, { isAdmin: true, adminGroups: ['Admin'] })]), 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const batch1 = await collect(state)
			const reconciled = batch1.filter((e) => e.type === 'PLAYER_RECONCILED') as SE.PlayerReconciled[]
			expect(reconciled).toHaveLength(1)
			expect(reconciled[0].player.isAdmin).toBe(true)
			expect(reconciled[0].player.adminGroups).toEqual(['Admin'])
			expect(reconciled[0].player.role).toBe('Rifleman_01')

			// the correction sticks, so an unchanged poll says nothing more
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1, { isAdmin: true, adminGroups: ['Admin'] })]), 300)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(301))
			const batch2 = await collect(state)
			expect(batch2.some((e) => e.type === 'PLAYER_RECONCILED')).toBe(false)
		})

		it('does not emit a spurious add for players already in currTeams', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			const polled = makeTeams([makePlayer('eos-001', 1)])
			PendingEvents.onTeamsPolled(state, polled, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events.some((e) => e.type === 'PLAYER_RECONCILED' || e.type === 'PLAYER_CONNECTED')).toBe(false)
		})

		it('establishes squad membership for an added player via PLAYER_JOINED_SQUAD', async () => {
			const squad = makeSquad(1, 1, 'eos-001', 100)
			const state = makeSyncedState([makePlayer('eos-001', 1, { squadId: 1 })], [squad])

			// eos-002 is added (never seen before -> PLAYER_CONNECTED) and is in squad 1 per the poll
			const polled = makeTeams([makePlayer('eos-001', 1, { squadId: 1 }), makePlayer('eos-002', 1, { squadId: 1 })], [squad])
			PendingEvents.onTeamsPolled(state, polled, 200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const types = events.map((e) => e.type)
			expect(types).toContain('PLAYER_CONNECTED')
			expect(types).toContain('PLAYER_JOINED_SQUAD')
			const recovered = state.currTeams!.players.get('eos-002')
			expect(recovered?.squadId).toBe(1)
		})

		// Poll a team where eos-002 is absent, advancing the clock each time.
		async function pollAbsent(state: PendingEvents.State, time: number): Promise<SE.Event[]> {
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1)]), time)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(time + 1))
			return collect(state)
		}

		it('culls a player absent from the poll once the debounce threshold is reached', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], [])

			// first miss: grace poll, no cull
			const batch1 = await pollAbsent(state, 200)
			expect(batch1.some((e) => e.type === 'PLAYER_DISCONNECTED')).toBe(false)
			expect(state.currTeams!.players.has('eos-002')).toBe(true)

			// second consecutive miss: cull
			const batch2 = await pollAbsent(state, 300)
			const dc = batch2.find((e) => e.type === 'PLAYER_DISCONNECTED') as SE.PlayerDisconnected
			expect(dc).toBeDefined()
			expect(dc.player).toBe('eos-002')
			expect(state.currTeams!.players.has('eos-002')).toBe(false)
		})

		it('does not cull a player after a single missed poll', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], [])
			const batch = await pollAbsent(state, 200)
			expect(batch.some((e) => e.type === 'PLAYER_DISCONNECTED')).toBe(false)
			expect(state.currTeams?.players).toHaveLength(2)
		})

		it('resets the absence streak when a player reappears, so misses must be consecutive to cull', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], [])

			await pollAbsent(state, 200) // miss 1
			// eos-002 present again -> streak reset
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1)]), 300)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(301))
			await collect(state)

			const batch = await pollAbsent(state, 400) // miss 1 again, not 2 consecutive
			expect(batch.some((e) => e.type === 'PLAYER_DISCONNECTED')).toBe(false)
			expect(state.currTeams!.players.has('eos-002')).toBe(true)
		})
	})

	function makeSyncedState(players: SM.Player[], squads: SM.UniqueSquad[]) {
		const { state } = makeState()
		state.syncState = { type: 'synced' }
		state.currentMatch = { historyEntryId: 1, layerId: LAYER_A }
		state.currTeams = SM.toLiveTeams({ players, squads })
		state.lastKnownLogEventTime = 1000
		reseedRosters(state)
		return state
	}

	describe('clan tags that load after the player appears', () => {
		const tagged = { username: '[TT] grey', usernameNoTag: 'grey' }

		async function poll(state: PendingEvents.State, time: number, username: string) {
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1, { ids: { eos: 'eos-001', username } })]), time)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(time + 1))
			return (await collect(state)).filter((e) => e.type === 'PLAYER_DETAILS_CHANGED') as SE.PlayerDetailsChanged[]
		}

		it('keeps the recorded tag through polls that lack it, until the tag has had time to load', async () => {
			const { state } = makeState()
			state.hooks.fetchRecordedNames = vi.fn().mockResolvedValue(new Map([['eos-001', tagged]]))
			const events = await syncUp(state, { teams: makeTeams([makePlayer('eos-001', 1, { ids: { eos: 'eos-001', username: 'grey' } })]) })
			const connected = events.find((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected
			expect(connected.player.ids).toMatchObject(tagged)

			expect(await poll(state, 10_000, 'grey')).toEqual([])
			expect(state.currTeams!.players.get('eos-001')!.ids.username).toBe('[TT] grey')

			const dropped = await poll(state, 70_000, 'grey')
			expect(dropped.map((e) => e.newUsername)).toEqual(['grey'])
		})

		it('takes a different tag straight away', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1, { ids: { eos: 'eos-001', ...tagged } })], [])
			const changed = await poll(state, 2000, '[XX] grey')
			expect(changed.map((e) => e.newUsername)).toEqual(['[XX] grey'])
		})

		it('ignores a change in the spacing between tag and name', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1, { ids: { eos: 'eos-001', ...tagged } })], [])
			expect(await poll(state, 2000, '[TT]  grey')).toEqual([])
		})

		it('gives a player who joins the tag recorded for them', async () => {
			const { state } = makeState()
			await syncUp(state)
			state.hooks.fetchRecordedNames = vi
				.fn()
				.mockResolvedValue(new Map([['eos-001', { username: '[TT] Test Player', usernameNoTag: 'Test Player' }]]))

			PendingEvents.onLogEvent(state, makePlayerConnectedChain(300, 'eos-001', 'ctrl-001', 1))
			const connected = (await collect(state)).find((e) => e.type === 'PLAYER_CONNECTED') as SE.PlayerConnected
			expect(connected.player.ids).toMatchObject({ username: '[TT] Test Player', usernameNoTag: 'Test Player' })
		})
	})

	describe('unknown-squad SQUAD_CREATED synthesis', () => {
		// Poll a roster where eos-001 is in squad 1, whose creator ('eos-ghost') already left the server, advancing the clock.
		function pollWithUnknownSquad(state: PendingEvents.State, time: number, extraPlayers: SM.Player[] = []): Promise<SE.Event[]> {
			const squad: SM.Squad = { squadId: 1, teamId: 1, creator: 'eos-ghost', squadName: 'Alpha', locked: false }
			PendingEvents.onTeamsPolled(
				state,
				makeTeams([makePlayer('eos-001', 1, { squadId: 1, isLeader: true }), ...extraPlayers], [squad]),
				time,
			)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(time + 1))
			return collect(state)
		}

		it('drops the members of a squad a poll disbanded, so they can join the squad that takes its id', async () => {
			const state = makeSyncedState(
				[makePlayer('eos-1', 1, { squadId: 1, isLeader: true }), makePlayer('eos-2', 1, { squadId: 1 })],
				[makeSquad(1, 1, 'eos-1', 101)],
			)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 1), makePlayer('eos-2', 1)], []), 2000)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(2001))
			expect(await collect(state)).toContainEqual(expect.objectContaining({ type: 'SQUAD_DISBANDED', uniqueId: 101 }))
			expect(state.currTeams!.players.get('eos-1')).toMatchObject({ squadId: null, isLeader: false })

			const squad: SM.Squad = { squadId: 1, teamId: 1, creator: 'eos-2', squadName: 'Alpha', locked: false }
			const players = [makePlayer('eos-1', 1, { squadId: 1 }), makePlayer('eos-2', 1, { squadId: 1, isLeader: true })]
			const events: SE.Event[] = []
			for (let i = 0; i < PendingEvents.UNKNOWN_SQUAD_SYNTHESIS_THRESHOLD; i++) {
				PendingEvents.onTeamsPolled(state, makeTeams(players, [squad]), 3000 + i * 1000)
				PendingEvents.onLogEvent(state, makeUnknownLogEvent(3001 + i * 1000))
				events.push(...(await collect(state)))
			}
			expect(
				events
					.filter((e) => e.type === 'PLAYER_JOINED_SQUAD')
					.map((e) => (e as SE.PlayerJoinedSquad).player)
					.sort(),
			).toEqual(['eos-1', 'eos-2'])
		})

		// prod match 9576: one poll came back without ListSquads, and every squad was disbanded and later re-synthesized
		describe('a poll that misses squads that still exist', () => {
			const alpha: SM.Squad = { squadId: 1, teamId: 1, creator: 'eos-1', squadName: 'Squad 1', locked: false }
			const members = () => [makePlayer('eos-1', 1, { squadId: 1, isLeader: true }), makePlayer('eos-2', 1, { squadId: 1 })]
			const syncedState = () => makeSyncedState(members(), [makeSquad(1, 1, 'eos-1', 101)])

			async function pollTwice(state: PendingEvents.State, missing: SM.Teams): Promise<SE.Event[]> {
				PendingEvents.onTeamsPolled(state, missing, 2000)
				PendingEvents.onLogEvent(state, makeUnknownLogEvent(2001))
				const events = await collect(state)
				PendingEvents.onTeamsPolled(state, makeTeams(members(), [alpha]), 3000)
				PendingEvents.onLogEvent(state, makeUnknownLogEvent(3001))
				events.push(...(await collect(state)))
				return events
			}

			it('keeps the squads when the poll lost the squad list but kept the players', async () => {
				const state = syncedState()
				const events = await pollTwice(state, makeTeams(members(), []))
				expect(events.filter((e) => e.type.includes('SQUAD'))).toEqual([])
				expect(state.currTeams!.squads.get(101)).toBeDefined()
				expect(state.currTeams!.players.get('eos-1')).toMatchObject({ squadId: 1, isLeader: true })
			})

			it('keeps the squads when the poll lost both lists', async () => {
				const state = syncedState()
				const events = await pollTwice(state, makeTeams([], []))
				expect(events.filter((e) => e.type.includes('SQUAD') || e.type === 'PLAYER_DISCONNECTED')).toEqual([])
				expect(state.currTeams!.squads.get(101)).toBeDefined()
			})

			it('disbands a squad at once when another squad takes its id', async () => {
				const state = syncedState()
				const bravo: SM.Squad = { squadId: 1, teamId: 1, creator: 'eos-2', squadName: 'Squad 1', locked: false }
				const players = [makePlayer('eos-1', 1), makePlayer('eos-2', 1, { squadId: 1, isLeader: true })]
				let events: SE.Event[] = []
				for (let i = 0; i < PendingEvents.UNKNOWN_SQUAD_SYNTHESIS_THRESHOLD; i++) {
					PendingEvents.onTeamsPolled(state, makeTeams(players, [bravo]), 2000 + i * 1000)
					PendingEvents.onLogEvent(state, makeUnknownLogEvent(2001 + i * 1000))
					events = await collect(state)
				}
				const created = events.find((e) => e.type === 'SQUAD_CREATED') as SE.SquadCreated
				expect(events).toContainEqual(expect.objectContaining({ type: 'SQUAD_DISBANDED', uniqueId: 101 }))
				expect(events).toContainEqual(
					expect.objectContaining({ type: 'PLAYER_JOINED_SQUAD', player: 'eos-2', uniqueId: created.squad.uniqueId }),
				)
			})
		})

		it('synthesizes SQUAD_CREATED once the unknown-squad poll streak reaches the threshold', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			// polls 1-2: cycle held awaiting the creation log; no squad events yet
			const batch1 = await pollWithUnknownSquad(state, 200)
			expect(batch1.some((e) => e.type === 'SQUAD_CREATED')).toBe(false)
			// presence recovery still runs during held cycles
			const batch2 = await pollWithUnknownSquad(state, 300, [makePlayer('eos-002', 2)])
			expect(batch2.some((e) => e.type === 'SQUAD_CREATED')).toBe(false)
			expect(batch2.some((e) => e.type === 'PLAYER_CONNECTED')).toBe(true)

			// poll 3: threshold reached -> synthesized SQUAD_CREATED, with membership established from the same poll
			const batch3 = await pollWithUnknownSquad(state, 400, [makePlayer('eos-002', 2)])
			const created = batch3.find((e) => e.type === 'SQUAD_CREATED') as SE.SquadCreated
			expect(created).toMatchObject({
				synthesized: true,
				squad: expect.objectContaining({ squadId: 1, teamId: 1, creator: 'eos-ghost', squadName: 'Alpha' }),
			})
			expect(batch3.find((e) => e.type === 'PLAYER_JOINED_SQUAD')).toMatchObject({
				player: 'eos-001',
				uniqueId: created.squad.uniqueId,
			})
			expect(batch3.some((e) => e.type === 'PLAYER_PROMOTED_TO_LEADER')).toBe(true)

			// the squad is tracked in currTeams despite the unresolvable creator
			expect([...state.currTeams!.squads.values()].find((s) => s.uniqueId === created.squad.uniqueId)).toBeDefined()
			expect(state.currTeams!.players.get('eos-001')?.squadId).toBe(1)

			// poll 4: the squad now matches normally; no re-synthesis
			const batch4 = await pollWithUnknownSquad(state, 500, [makePlayer('eos-002', 2)])
			expect(batch4.some((e) => e.type === 'SQUAD_CREATED')).toBe(false)
		})

		it('resets the streak when the unknown squad disappears from a poll', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])

			await pollWithUnknownSquad(state, 200)
			await pollWithUnknownSquad(state, 300)

			// squad vanishes -> streak entry pruned
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1)]), 400)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(401))
			await collect(state)

			// reappears: a fresh threshold's worth of polls is required again
			const batch = await pollWithUnknownSquad(state, 500)
			expect(batch.some((e) => e.type === 'SQUAD_CREATED')).toBe(false)
		})
	})

	describe('reconnect roster resync', () => {
		const rosterTeams = () =>
			makeTeams(
				[makePlayer('eos-001', 1, { squadId: 1, isLeader: true })],
				[{ squadId: 1, teamId: 1, creator: 'eos-001', squadName: 'Alpha', locked: false }],
			)

		async function reconnect(state: PendingEvents.State) {
			PendingEvents.onRconDisconnected(state, 300)
			await collect(state)
			PendingEvents.onRconConnected(state, 400, LAYER_A, LAYER_A)
			PendingEvents.onTeamsPolled(state, rosterTeams(), 410)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(411))
			return collect(state)
		}

		it('keeps the squads of a same-match reconnect, emitting nothing for an unchanged roster', async () => {
			const { state, hooks } = makeState()
			const events1 = await syncUp(state, { teams: rosterTeams() })
			const created = events1.find((e) => e.type === 'SQUAD_CREATED') as SE.SquadCreated
			expect(created).toMatchObject({ resync: true })

			vi.mocked(hooks.onNewGameDuringSync).mockResolvedValue({ match: makeMatchDetails(1, LAYER_A), isNewMatch: false })
			const events2 = await reconnect(state)
			expect(events2.map((e) => e.type)).toEqual(['RCON_CONNECTED', 'ROSTER_SYNCED'])
			expect(events2.at(-1)).toMatchObject({ source: 'rcon-reconnected' })
			expect([...state.currTeams!.squads.keys()]).toEqual([created.squad.uniqueId])
		})

		it('mints fresh uniqueIds when the reconnect resolves to a different match', async () => {
			const { state, hooks } = makeState()
			const events1 = await syncUp(state, { teams: rosterTeams() })
			const original = events1.find((e) => e.type === 'SQUAD_CREATED') as SE.SquadCreated

			vi.mocked(hooks.onNewGameDuringSync).mockResolvedValue({ match: makeMatchDetails(99, LAYER_A), isNewMatch: true })
			const events2 = await reconnect(state)
			const created = events2.find((e) => e.type === 'SQUAD_CREATED') as SE.SquadCreated
			expect(created).toMatchObject({ resync: true, matchId: 99 })
			expect(created.squad.uniqueId).not.toBe(original.squad.uniqueId)
		})
	})

	describe('died/wounded victim resolution', () => {
		it('resolves a victim whose log name diverges from the RCON name via loose username match', async () => {
			const victim = makePlayer('eos-vic', 1)
			victim.ids.username = '『LiQ』  HoneyBooBoo rides again'
			const attacker = makePlayer('eos-atk', 2)
			const state = makeSyncedState([victim, attacker], [])

			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DIED',
				time: 1100,
				chainID: 1,
				raw: '',
				damage: -300,
				deathVariant: 'diedOfWounds',
				damageSource: 'BP_Soldier',
				victimIds: { username: 'HoneyBooBoo rides again' },
				attackerIds: { eos: 'eos-atk', playerController: 'ctrl_eos-atk' },
			})
			const events = await collect(state)
			const died = events.find((e) => e.type === 'PLAYER_DIED') as SE.PlayerDied
			expect(died).toBeDefined()
			expect(died.victim).toBe('eos-vic')
			expect(died.attacker).toBe('eos-atk')
		})

		function wound(time: number, victim: string, attacker: string): SM.LogEvents.ParsedEvent {
			return {
				type: 'PLAYER_WOUNDED',
				time,
				chainID: 1,
				raw: '',
				damage: 60,
				damageSource: 'BP_M4_M68',
				victimIds: { username: victim },
				attackerIds: { eos: attacker, playerController: `ctrl_${attacker}` },
			}
		}

		function die(
			time: number,
			victim: string,
			attacker: string | null,
			deathVariant: SM.LogEvents.DeathVariant,
		): SM.LogEvents.ParsedEvent {
			return {
				type: 'PLAYER_DIED',
				time,
				chainID: 1,
				raw: '',
				damage: deathVariant === 'diedOfWounds' ? -300 : 100,
				deathVariant,
				damageSource: deathVariant === 'diedOfWounds' ? 'BP_Soldier_RU_Medic' : 'BP_AK74M',
				victimIds: { username: victim },
				attackerIds: attacker === null ? null : { eos: attacker, playerController: `ctrl_${attacker}` },
			}
		}

		it('judges a death from wounds by the teams when the wound was dealt, not after the attacker changes team', async () => {
			const state = makeSyncedState([makePlayer('eos-vic', 1), makePlayer('eos-atk', 2)], [])
			PendingEvents.onLogEvent(state, wound(1100, 'eos-vic', 'eos-atk'))
			expect(await collect(state)).toMatchObject([{ type: 'PLAYER_WOUNDED', variant: 'normal' }])

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-vic', 1), makePlayer('eos-atk', 1)]), 1200)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(1201))
			expect(await collect(state)).toContainEqual(expect.objectContaining({ type: 'PLAYER_CHANGED_TEAM', player: 'eos-atk' }))

			PendingEvents.onLogEvent(state, die(1300, 'eos-vic', 'eos-atk', 'diedOfWounds'))
			const died = (await collect(state)).find((e) => e.type === 'PLAYER_DIED')
			expect(died).toMatchObject({ deathVariant: 'diedOfWounds', variant: 'normal', attacker: 'eos-atk' })
		})

		it('credits a teammate who finishes off a player an enemy wounded with a teamkill', async () => {
			const state = makeSyncedState([makePlayer('eos-vic', 1), makePlayer('eos-mate', 1), makePlayer('eos-enemy', 2)], [])
			PendingEvents.onLogEvent(state, wound(1100, 'eos-vic', 'eos-enemy'))
			PendingEvents.onLogEvent(state, die(1150, 'eos-vic', 'eos-mate', 'killed'))
			const events = await collect(state)
			expect(events.find((e) => e.type === 'PLAYER_WOUNDED')).toMatchObject({ variant: 'normal', attacker: 'eos-enemy' })
			expect(events.find((e) => e.type === 'PLAYER_DIED')).toMatchObject({
				deathVariant: 'killed',
				variant: 'teamkill',
				attacker: 'eos-mate',
			})
		})

		it('names the wounding attacker of a death from wounds the log names no attacker for', async () => {
			const state = makeSyncedState([makePlayer('eos-vic', 1), makePlayer('eos-mate', 1)], [])
			PendingEvents.onLogEvent(state, wound(1100, 'eos-vic', 'eos-mate'))
			PendingEvents.onLogEvent(state, die(1300, 'eos-vic', null, 'diedOfWounds'))
			const died = (await collect(state)).find((e) => e.type === 'PLAYER_DIED')
			expect(died).toMatchObject({ deathVariant: 'diedOfWounds', variant: 'teamkill', attacker: 'eos-mate' })
		})

		it('names an attacker who left between the wound and the death', async () => {
			const state = makeSyncedState([makePlayer('eos-vic', 1), makePlayer('eos-atk', 2)], [])
			PendingEvents.onLogEvent(state, wound(1100, 'eos-vic', 'eos-atk'))
			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DISCONNECTED',
				time: 1200,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-atk', playerController: 'ctrl_eos-atk' },
				ip: '1.2.3.4',
			})
			PendingEvents.onLogEvent(state, die(1300, 'eos-vic', null, 'diedOfWounds'))
			const events = await collect(state)
			expect(events.find((e) => e.type === 'PLAYER_DIED')).toMatchObject({ attacker: 'eos-atk' })
		})

		it('records a kill the log names no attacker for, and books its ticket', async () => {
			const state = makeSyncedState([makePlayer('eos-vic', 1)], [])
			PendingEvents.onLogEvent(state, die(1100, 'eos-vic', null, 'killed'))
			const died = (await collect(state)).find((e) => e.type === 'PLAYER_DIED')
			expect(died).toMatchObject({ victim: 'eos-vic', variant: 'normal' })
			expect(died).not.toHaveProperty('attacker')
			expect(state.ticketLedger.losses).toContainEqual(expect.objectContaining({ time: 1100, teamId: 1 }))
		})
	})

	describe('destroyed vehicles', () => {
		// an empty vehicle taken below zero by eos-atk, as its two log lines parse
		function destroyVehicle(state: PendingEvents.State) {
			PendingEvents.onLogEvent(state, {
				type: 'DAMAGE_APPLIED',
				time: 1100,
				chainID: 1,
				raw: '',
				actor: 'BP_T72B3_C_2147400000',
				damage: 1050,
				damageType: 'BP_HAT_DamageType_C',
			})
			PendingEvents.onLogEvent(state, {
				type: 'VEHICLE_HEALTH_CHANGED',
				time: 1100,
				chainID: 1,
				raw: '',
				subject: 'BP_T72B3_C_2147400000',
				damage: 1050,
				causer: 'BP_RPG7_Tandem_Heat_Proj2_C_2147399999',
				instigatorIds: { eos: 'eos-atk' },
				health: -50,
			})
			return collect(state)
		}

		it('records one, credited to its attacker', async () => {
			const state = makeSyncedState([makePlayer('eos-atk', 2)], [])
			const destroyed = (await destroyVehicle(state)).filter((e) => e.type === 'VEHICLE_DESTROYED')
			expect(destroyed).toHaveLength(1)
			expect(destroyed[0]).toMatchObject({ attacker: 'eos-atk', vehicle: { className: 'BP_T72B3' }, cause: 'weapon' })
		})

		it('leaves one on a training layer unrecorded, unless the setting says otherwise', async () => {
			const TRAINING = L.fromLayerText('JensensRange_WPMC-TLF:WPMC+CombinedArms:TLF+CombinedArms')!
			const skipping = makeSyncedState([makePlayer('eos-atk', 2)], [])
			skipping.currentMatch = { historyEntryId: 1, layerId: TRAINING }
			expect((await destroyVehicle(skipping)).filter((e) => e.type === 'VEHICLE_DESTROYED')).toHaveLength(0)

			const recording = makeSyncedState([makePlayer('eos-atk', 2)], [])
			recording.currentMatch = { historyEntryId: 1, layerId: TRAINING }
			recording.hooks.skipDestroyedOnTrainingLayers = () => false
			expect((await destroyVehicle(recording)).filter((e) => e.type === 'VEHICLE_DESTROYED')).toHaveLength(1)
		})
	})

	it('records flag captures and neutralizations from the log', async () => {
		const state = makeSyncedState([makePlayer('eos-a', 1)], [])
		const base = { chainID: 1, raw: '', flagName: 'Fruit Farm', teamId: 2 } as const
		PendingEvents.onLogEvent(state, { type: 'FLAG_NEUTRALIZED', time: 1200, previousTeamId: 1, ...base })
		PendingEvents.onLogEvent(state, { type: 'FLAG_CAPTURED', time: 1300, ...base })
		PendingEvents.onLogEvent(state, makeUnknownLogEvent(1400))
		const events = (await collect(state)).filter((e) => e.type === 'FLAG_CAPTURED' || e.type === 'FLAG_NEUTRALIZED')
		expect(events).toMatchObject([
			{ type: 'FLAG_NEUTRALIZED', time: 1200, flagName: 'Fruit Farm', teamId: 2, previousTeamId: 1 },
			{ type: 'FLAG_CAPTURED', time: 1300, flagName: 'Fruit Farm', teamId: 2 },
		])
	})

	describe('FOB radio bleed-out', () => {
		const BLEED_OUT_MS = GLD.DEFAULT_FOB_RADIO.bleedOutSeconds * 1000
		const BOTTOMED_AT = 1100
		const DEADLINE = BOTTOMED_AT + BLEED_OUT_MS
		const defender = makePlayer('eos-def', 1)
		const attacker = makePlayer('eos-atk', 2)

		// eos-atk takes a radio down to the health it starts bleeding out at
		function bottomOutRadio(state: PendingEvents.State, blueprint: string) {
			PendingEvents.onLogEvent(state, {
				type: 'DEPLOYABLE_HEALTH_CHANGED',
				time: BOTTOMED_AT,
				chainID: 1,
				raw: '',
				actor: `${blueprint}_C_2147400000`,
				damage: 276,
				causer: 'BP_RPG7_Tandem_Heat_Proj2_C_2147399999',
				instigatorIds: { eos: 'eos-atk' },
				health: GLD.DEFAULT_FOB_RADIO.enterBleedingHealth,
			})
		}

		// a ticket poll answered 100ms after it was sent, with a log line after it so it is processed
		function poll(state: PendingEvents.State, time: number, tickets: SM.Tickets) {
			PendingEvents.onTeamsPolled(state, makeTeams([defender, attacker]), time, time - 100, tickets)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(time + 1))
		}

		function defenderDied(state: PendingEvents.State, time: number) {
			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DIED',
				time,
				chainID: 2,
				raw: '',
				victimIds: { username: defender.ids.username },
				attackerIds: { eos: 'eos-atk', playerController: 'ctrl_eos-atk' },
				damage: 100,
				damageSource: 'BP_AK74M',
				deathVariant: 'killed',
			})
		}

		async function radiosDestroyed(state: PendingEvents.State) {
			return (await collect(state)).filter((e) => e.type === 'DEPLOYABLE_DESTROYED')
		}

		it('records a radio once its team loses its cost at the deadline, beyond the deaths the log accounts for', async () => {
			const state = makeSyncedState([defender, attacker], [])
			bottomOutRadio(state, 'BP_FOBRadio_RGF')
			poll(state, DEADLINE - 3000, [300, 300])
			defenderDied(state, DEADLINE - 1000)
			poll(state, DEADLINE + 2000, [300 - 21, 300])
			const destroyed = await radiosDestroyed(state)
			expect(destroyed).toHaveLength(1)
			expect(destroyed[0]).toMatchObject({
				time: DEADLINE + 2000,
				teamId: 1,
				attacker: 'eos-atk',
				variant: 'normal',
				deployable: { className: 'BP_FOBRadio_RGF', targetType: 'RADIO' },
			})
		})

		it("charges a death at the commander's cost to the leader of the squad renamed to the command squad", async () => {
			const leader = makePlayer('eos-def', 1, { squadId: 1, isLeader: true })
			const state = makeSyncedState([leader, attacker], [makeSquad(1, 1, 'eos-def', 100)])
			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_RENAMED',
				time: 1200,
				squadId: 1,
				teamId: 1,
				oldSquadName: 'Alpha',
				newSquadName: SM.COMMAND_SQUAD_NAME,
			})
			defenderDied(state, 1300)
			const events = await collect(state)
			expect(events.find((e) => e.type === 'PLAYER_PROMOTED_TO_COMMANDER')).toMatchObject({ player: 'eos-def', uniqueId: 100 })
			expect(state.ticketLedger.losses).toEqual([{ time: 1300, teamId: 1, tickets: 2 }])
		})

		it('reports every ticket change between polls that the log does not account for, with no tolerance', () => {
			const ledger = TLG.init()
			TLG.onPoll(ledger, { polledAt: 900, time: 1000, tickets: [300, 300] })
			TLG.onLoss(ledger, { time: 2000, teamId: 1, tickets: 1 })
			TLG.onLoss(ledger, { time: 3000, teamId: 2, tickets: 1 })
			const { unaccounted } = TLG.onPoll(ledger, { polledAt: 5900, time: 6000, tickets: [298, 349] })
			expect(unaccounted).toEqual([
				{ teamId: 1, from: 950, to: 5950, change: 2, explained: 1 },
				{ teamId: 2, from: 950, to: 5950, change: -49, explained: 1 },
			])
			expect(TLG.onPoll(ledger, { polledAt: 10_900, time: 11_000, tickets: [298, 349] }).unaccounted).toEqual([])
		})

		it("explains capture gains, and mercy bleed from the enemy's capture of a first flag until its neutralization", () => {
			const ledger = TLG.init()
			TLG.resetForMatch(
				ledger,
				1,
				{
					firstFlags: { team1: ['Fruit Farm'], team2: ['Industrial Park'] },
					mercyBleed: { tickets: -1, intervalSeconds: 1 },
					captureTickets: { gain: 50, loss: 0, initialNeutralGain: 20, initialNeutralLoss: 0 },
				},
				true,
			)
			const poll = (time: number, tickets: SM.Tickets) => TLG.onPoll(ledger, { polledAt: time - 100, time, tickets }).unaccounted

			poll(1000, [300, 300])
			// a first capture earns the initial neutral gain, and team 1 bleeds at 3000, 4000 and 5000
			TLG.onFlagCaptured(ledger, { time: 2000, flagName: 'Fruit Farm', teamId: 2 })
			expect(poll(6000, [297, 320])).toEqual([])
			// team 1 bleeds at 6000, then stops once it neutralizes its first flag
			TLG.onFlagNeutralized(ledger, { time: 6500, flagName: 'Fruit Farm', teamId: 1, previousTeamId: 2 })
			expect(poll(11_000, [296, 320])).toEqual([])
			// a flag neutralized from the opponent earns the full gain
			TLG.onFlagCaptured(ledger, { time: 12_000, flagName: 'Fruit Farm', teamId: 1 })
			expect(poll(16_000, [346, 320])).toEqual([])
			// team 2 retaking a flag it held earns the initial gain, and a loss nothing explains is reported
			TLG.onFlagNeutralized(ledger, { time: 17_000, flagName: 'Industrial Park', teamId: 1, previousTeamId: 2 })
			TLG.onFlagCaptured(ledger, { time: 18_000, flagName: 'Industrial Park', teamId: 2 })
			expect(poll(21_000, [335, 340])).toEqual([{ teamId: 1, from: 15_950, to: 20_950, change: 11, explained: 0 }])
		})

		it('does not record a radio whose team lost nothing for it, as when it was repaired between hits', async () => {
			const state = makeSyncedState([defender, attacker], [])
			bottomOutRadio(state, 'BP_FOBRadio_RGF')
			poll(state, DEADLINE - 3000, [300, 300])
			defenderDied(state, DEADLINE - 1000)
			poll(state, DEADLINE + 2000, [300 - 1, 300])
			expect(await radiosDestroyed(state)).toEqual([])
		})

		it('does not record a radio when the polls around its deadline are too far apart to rule out bleed', async () => {
			const state = makeSyncedState([defender, attacker], [])
			bottomOutRadio(state, 'BP_FOBRadio_RGF')
			poll(state, DEADLINE - 20_000, [300, 300])
			poll(state, DEADLINE + 2000, [300 - 20, 300])
			expect(await radiosDestroyed(state)).toEqual([])
		})

		it('gives a radio whose blueprint names no faction to the team that lost its cost', async () => {
			const state = makeSyncedState([defender, attacker], [])
			bottomOutRadio(state, 'BP_FOBRadio_Woodland')
			poll(state, DEADLINE - 3000, [300, 300])
			poll(state, DEADLINE + 2000, [300 - 20, 300])
			const destroyed = await radiosDestroyed(state)
			expect(destroyed).toHaveLength(1)
			expect(destroyed[0]).toMatchObject({ teamId: 1, deployable: { className: 'BP_FOBRadio_Woodland' } })
		})

		it('does not record a radio still bleeding when the round ends', async () => {
			const state = makeSyncedState([defender, attacker], [])
			bottomOutRadio(state, 'BP_FOBRadio_RGF')
			poll(state, DEADLINE - 3000, [300, 300])
			PendingEvents.onLogEvent(
				state,
				makeRoundEndedChain(
					DEADLINE - 2000,
					{ team: 1, tickets: 300, faction: 'RGF', unit: 'CombinedArms' },
					{ team: 2, tickets: 150, faction: 'ADF', unit: 'Mechanized' },
				),
			)
			poll(state, DEADLINE + 2000, [300 - 20, 300])
			expect(await radiosDestroyed(state)).toEqual([])
		})
	})

	describe('PLAYER_KICKED_CHAIN', () => {
		function kickChain(username: string, kicked?: string): SM.LogEvents.AnyChainEvent {
			const base = { time: 200, chainID: 7, raw: '' }
			return {
				type: 'PLAYER_KICKED_CHAIN',
				time: 200,
				events: {
					KICKING_PLAYER: { ...base, type: 'KICKING_PLAYER', reason: 'Kicked from the server: crash', playerIds: { username } },
					...(kicked && {
						PLAYER_KICKED: {
							...base,
							type: 'PLAYER_KICKED',
							playerIds: { eos: kicked, username },
							source: { type: 'rcon' as const },
						},
					}),
				},
			}
		}

		it("takes the player from an admin's kick line", async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.onLogEvent(state, kickChain('eos-001', 'eos-001'))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			expect((await collect(state)).find((e) => e.type === 'PLAYER_KICKED')).toMatchObject({ player: 'eos-001' })
		})

		it('resolves a kick no admin issued by the kicked name', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1, { ids: { eos: 'eos-001', username: '[TT] ninny' } })], [])
			PendingEvents.onLogEvent(state, kickChain('[TT]  ninny'))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			expect((await collect(state)).find((e) => e.type === 'PLAYER_KICKED')).toMatchObject({
				player: 'eos-001',
				reason: 'Kicked from the server: crash',
			})
		})

		it('names a player kicked before they had a team, once a match', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.onLogEvent(state, kickChain('Banned', 'eos-009'))
			PendingEvents.onLogEvent(state, { ...kickChain('Banned', 'eos-009'), time: 202 })
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(203))
			const kicks = (await collect(state)).filter((e) => e.type === 'PLAYER_KICKED')
			expect(kicks).toMatchObject([{ player: 'eos-009', seen: { ids: { eos: 'eos-009', username: 'Banned' } } }, { player: 'eos-009' }])
			expect(kicks[1]).not.toHaveProperty('seen')
		})

		it('drops a kick no admin issued for a player the roster does not hold', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.onLogEvent(state, kickChain('Stranger'))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			expect((await collect(state)).find((e) => e.type === 'PLAYER_KICKED')).toBeUndefined()
		})
	})

	describe('application-event attribution (warn expectations)', () => {
		function warnEvent(
			reason: string,
			username: string,
			time: number,
			source: SM.LogEvents.ActionSource = { type: 'rcon' },
		): SM.LogEvents.NonChainEvent {
			return { type: 'PLAYER_WARNED', time, chainID: 0, raw: '', reason, playerIds: { username }, source }
		}

		it('stamps a matching PLAYER_WARNED with the armed source and consumes the expectation', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.expectWarn(state, { playerId: 'eos-001', reason: 'stop', source: { type: 'event', id: 'app-1' } })
			PendingEvents.onLogEvent(state, warnEvent('stop', 'eos-001', 200))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const warn = events.find((e) => e.type === 'PLAYER_WARNED') as SE.PlayerWarned
			expect(warn).toBeDefined()
			expect(warn.source).toEqual({ type: 'event', id: 'app-1' })
			expect(state.expectations).toHaveLength(0)
		})

		it('records a warn whose echoed name has a doubled space after the tag', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1, { ids: { eos: 'eos-001', username: '[TT] Soldierklint' } })], [])
			PendingEvents.onLogEvent(state, warnEvent('stop', '[TT]  Soldierklint', 200))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			expect(events.find((e) => e.type === 'PLAYER_WARNED')).toMatchObject({ player: 'eos-001', reason: 'stop' })
		})

		it('does not attribute when the reason does not match, and leaves the expectation armed', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.expectWarn(state, { playerId: 'eos-001', reason: 'stop teamkilling', source: { type: 'event', id: 'app-1' } })
			PendingEvents.onLogEvent(state, warnEvent('a different message', 'eos-001', 200))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const warn = events.find((e) => e.type === 'PLAYER_WARNED') as SE.PlayerWarned
			expect(warn.source).toEqual({ type: 'rcon' })
			expect(state.expectations).toHaveLength(1)
		})

		it('does not attribute a warn for a different player', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], [])
			PendingEvents.expectWarn(state, { playerId: 'eos-002', reason: 'stop', source: { type: 'event', id: 'app-1' } })
			PendingEvents.onLogEvent(state, warnEvent('stop', 'eos-001', 200))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const warn = events.find((e) => e.type === 'PLAYER_WARNED') as SE.PlayerWarned
			expect(warn.source).toEqual({ type: 'rcon' })
		})

		it('attributes each of a repeated warn via one consume-once expectation apiece (warnAll aggregation)', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			const source = { type: 'event' as const, id: 'app-1' }
			PendingEvents.expectWarn(state, { playerId: 'eos-001', reason: 'stop', source })
			PendingEvents.expectWarn(state, { playerId: 'eos-001', reason: 'stop', source })
			PendingEvents.onLogEvent(state, warnEvent('stop', 'eos-001', 200))
			PendingEvents.onLogEvent(state, warnEvent('stop', 'eos-001', 201))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(202))
			const events = await collect(state)

			const warns = events.filter((e) => e.type === 'PLAYER_WARNED') as SE.PlayerWarned[]
			expect(warns).toHaveLength(2)
			expect(warns.every((w) => w.source?.type === 'event' && w.source.id === 'app-1')).toBe(true)
			expect(state.expectations).toHaveLength(0)
		})

		it('does not attribute a warn an admin sent from in-game', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], [])
			PendingEvents.expectWarn(state, { playerId: 'eos-001', reason: 'stop', source: { type: 'event', id: 'app-1' } })
			const admin = { type: 'player' as const, playerIds: { eos: 'eos-002', steam: '76561198000000002', username: 'eos-002' } }
			PendingEvents.onLogEvent(state, warnEvent('stop', 'eos-001', 200, admin))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const warn = events.find((e) => e.type === 'PLAYER_WARNED') as SE.PlayerWarned
			expect(warn.source).toEqual(admin)
			expect(state.expectations).toHaveLength(1)
		})

		it('prunes an expired expectation without attributing', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.pushExpectation(state, {
				match: { type: 'PLAYER_WARNED', playerId: 'eos-001', reason: 'stop' },
				source: { type: 'event', id: 'app-1' },
				expiresAt: -1,
			})
			PendingEvents.onLogEvent(state, warnEvent('stop', 'eos-001', 200))
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const warn = events.find((e) => e.type === 'PLAYER_WARNED') as SE.PlayerWarned
			expect(warn.source).toEqual({ type: 'rcon' })
			expect(state.expectations).toHaveLength(0)
		})

		it('attributes an admin-caused PLAYER_CHANGED_TEAM to an armed team-change expectation (switchPlayers)', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.armExpectation(state, { type: 'PLAYER_CHANGED_TEAM', playerId: 'eos-001' }, { type: 'event', id: 'app-1' })
			// the admin-command log marks the switch, so the poll's PLAYER_CHANGED_TEAM is admin-caused (has a source)
			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_FORCED_TEAM_CHANGE',
				time: 2000,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-001', username: 'eos-001' },
				source: { type: 'rcon' },
			})
			await collect(state)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 2)], []), 3000)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(3000))
			const events = await collect(state)

			const changed = events.find((e) => e.type === 'PLAYER_CHANGED_TEAM') as SE.PlayerChangedTeam
			expect(changed?.source).toEqual({ type: 'event', id: 'app-1' })
			expect(state.expectations).toHaveLength(0)
		})

		it('does NOT attribute an organic (poll-inferred) PLAYER_CHANGED_TEAM, leaving the expectation armed', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [])
			PendingEvents.armExpectation(state, { type: 'PLAYER_CHANGED_TEAM', playerId: 'eos-001' }, { type: 'event', id: 'app-1' })
			// no admin-command log -> the poll event has no native source -> it's organic, not SLM's switch
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 2)], []), 500)
			const events = await collect(state)

			const changed = events.find((e) => e.type === 'PLAYER_CHANGED_TEAM') as SE.PlayerChangedTeam
			expect(changed?.source).toBeUndefined()
			expect(state.expectations).toHaveLength(1)
		})

		it('attributes an admin-caused PLAYER_LEFT_SQUAD to an armed remove expectation (removeFromSquad)', async () => {
			const removed = makePlayer('eos-removed', 1, { squadId: 1 })
			const leader = makePlayer('eos-leader', 1, { squadId: 1, isLeader: true })
			const state = makeSyncedState([removed, leader], [makeSquad(1, 1, 'eos-leader', 101)])
			PendingEvents.armExpectation(state, { type: 'PLAYER_LEFT_SQUAD', playerId: 'eos-removed' }, { type: 'event', id: 'app-1' })
			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_REMOVED_FROM_SQUAD',
				time: 2000,
				chainID: 0,
				raw: '',
				playerIds: { username: 'eos-removed' },
				source: { type: 'rcon' },
			})
			const events = await collect(state)

			const left = events.find((e) => e.type === 'PLAYER_LEFT_SQUAD') as SE.PlayerLeftSquad
			expect(left?.source).toEqual({ type: 'event', id: 'app-1' })
			expect(state.expectations).toHaveLength(0)
		})

		it('attributes an admin-caused SQUAD_DISBANDED to an armed disband expectation, resolving uniqueId->teamId/squadId', async () => {
			const player = makePlayer('eos-1', 1, { squadId: 1, isLeader: true })
			const state = makeSyncedState([player], [makeSquad(1, 1, 'eos-1', 101)])
			PendingEvents.armExpectation(state, { type: 'SQUAD_DISBANDED', teamId: 1, squadId: 1 }, { type: 'event', id: 'app-1' })
			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_DISBANDED_SQUAD',
				time: 2000,
				chainID: 0,
				raw: '',
				squadId: 1,
				teamId: 1,
				squadName: 'Squad 1',
				source: { type: 'rcon' },
			})
			const events = await collect(state)

			const disbanded = events.find((e) => e.type === 'SQUAD_DISBANDED') as SE.SquadDisbanded
			expect(disbanded?.source).toEqual({ type: 'event', id: 'app-1' })
			expect(state.expectations).toHaveLength(0)
		})

		it('attributes a SQUAD_RENAMED to an armed rename expectation', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1 })
			const squad = makeSquad(1, 1, 'eos-001', 100)
			const state = makeSyncedState([p1], [squad])
			PendingEvents.armExpectation(state, { type: 'SQUAD_RENAMED', teamId: 1, squadId: 1 }, { type: 'event', id: 'app-1' })
			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_RENAMED',
				time: 200,
				squadId: 1,
				teamId: 1,
				oldSquadName: 'Alpha',
				newSquadName: 'Squad 1',
			})
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
			const events = await collect(state)

			const renamed = events.find((e) => e.type === 'SQUAD_RENAMED') as SE.SquadRenamed
			expect(renamed?.source).toEqual({ type: 'event', id: 'app-1' })
			expect(state.expectations).toHaveLength(0)
		})
	})

	describe('TEAMS_UPDATE reconciliation (complex simultaneous changes)', () => {
		it('squad merge: leader and squadmate both leave squad1 and join squad2', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 1 })
			const p3 = makePlayer('eos-003', 1, { squadId: 2, isLeader: true })
			const p4 = makePlayer('eos-004', 1, { squadId: 2 })
			const sq1 = makeSquad(1, 1, 'eos-001', 101)
			const sq2 = makeSquad(2, 1, 'eos-003', 102)
			const state = makeSyncedState([p1, p2, p3, p4], [sq1, sq2])

			PendingEvents.onTeamsPolled(
				state,
				makeTeams(
					[
						makePlayer('eos-001', 1, { squadId: 2 }),
						makePlayer('eos-002', 1, { squadId: 2 }),
						makePlayer('eos-003', 1, { squadId: 2, isLeader: true }),
						makePlayer('eos-004', 1, { squadId: 2 }),
					],
					[sq2],
				),
				500,
			)
			const events = await collect(state)

			const types = events.map((e) => e.type)
			expect(types.filter((t) => t === 'PLAYER_LEFT_SQUAD')).toHaveLength(2)
			expect(types.filter((t) => t === 'PLAYER_JOINED_SQUAD')).toHaveLength(2)
			expect(types.filter((t) => t === 'SQUAD_DISBANDED')).toHaveLength(1)

			expect(state.currTeams!.squads).toHaveLength(1)
			expect([...state.currTeams!.squads.values()][0].uniqueId).toBe(102)
			expect([...state.currTeams!.players.values()].filter((p) => p.squadId === 2)).toHaveLength(4)
		})

		it('two solo players switch teams simultaneously, each disbanding their own squad', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 2, isLeader: true })
			const sq1 = makeSquad(1, 1, 'eos-001', 101)
			const sq2 = makeSquad(2, 1, 'eos-002', 102)
			const state = makeSyncedState([p1, p2], [sq1, sq2])

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 2), makePlayer('eos-002', 2)], []), 500)
			const events = await collect(state)

			const types = events.map((e) => e.type)
			expect(types.filter((t) => t === 'PLAYER_LEFT_SQUAD')).toHaveLength(2)
			expect(types.filter((t) => t === 'SQUAD_DISBANDED')).toHaveLength(2)
			expect(types.filter((t) => t === 'PLAYER_CHANGED_TEAM')).toHaveLength(2)

			expect(state.currTeams!.squads).toHaveLength(0)
			expect([...state.currTeams!.players.values()].every((p) => p.teamId === 2)).toBe(true)
		})

		it('simultaneous leader succession in two squads', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 1 })
			const p3 = makePlayer('eos-003', 1, { squadId: 2, isLeader: true })
			const p4 = makePlayer('eos-004', 1, { squadId: 2 })
			const sq1 = makeSquad(1, 1, 'eos-001', 101)
			const sq2 = makeSquad(2, 1, 'eos-003', 102)
			const state = makeSyncedState([p1, p2, p3, p4], [sq1, sq2])

			PendingEvents.onTeamsPolled(
				state,
				makeTeams(
					[
						makePlayer('eos-001', 1),
						makePlayer('eos-002', 1, { squadId: 1, isLeader: true }),
						makePlayer('eos-003', 1),
						makePlayer('eos-004', 1, { squadId: 2, isLeader: true }),
					],
					[sq1, sq2],
				),
				500,
			)
			const events = await collect(state)

			const types = events.map((e) => e.type)
			expect(types.filter((t) => t === 'PLAYER_LEFT_SQUAD')).toHaveLength(2)
			expect(types.filter((t) => t === 'PLAYER_PROMOTED_TO_LEADER')).toHaveLength(2)
			expect(types.filter((t) => t === 'SQUAD_DISBANDED')).toHaveLength(0)

			expect(state.currTeams!.squads).toHaveLength(2)
			expect(state.currTeams!.players.get('eos-002')!.isLeader).toBe(true)
			expect(state.currTeams!.players.get('eos-004')!.isLeader).toBe(true)
		})

		it('mixed: team switch triggers squad disband with mid-process leader succession, plus role change on another player', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 1, role: 'Medic_01' })
			const p3 = makePlayer('eos-003', 2)
			const sq1 = makeSquad(1, 1, 'eos-001', 101)
			const state = makeSyncedState([p1, p2, p3], [sq1])

			PendingEvents.onTeamsPolled(
				state,
				makeTeams([makePlayer('eos-001', 2), makePlayer('eos-002', 1, { role: 'Rifleman_01' }), makePlayer('eos-003', 2)], []),
				500,
			)
			const events = await collect(state)

			const types = events.map((e) => e.type)
			expect(types.filter((t) => t === 'PLAYER_LEFT_SQUAD')).toHaveLength(2)
			expect(types.filter((t) => t === 'PLAYER_CHANGED_TEAM')).toHaveLength(1)
			expect(types.filter((t) => t === 'SQUAD_DISBANDED')).toHaveLength(1)
			expect(types.filter((t) => t === 'PLAYER_DETAILS_CHANGED')).toHaveLength(1)

			expect(state.currTeams!.squads).toHaveLength(0)
			expect(state.currTeams!.players.get('eos-001')!.teamId).toBe(2)
		})
	})

	describe('event ordering', () => {
		it('yields rcon events in time order even when buffered out of order', async () => {
			const state = makeSyncedState([makePlayer('eos-001', 1)], [makeSquad(1, 1, 'eos-001', 100)])
			pinSquadUniqueId(state, 100)

			// Buffer two SQUAD_RENAMED rcon events in reverse time order
			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_RENAMED',
				time: 300,
				squadId: 1,
				teamId: 1,
				oldSquadName: 'Bravo',
				newSquadName: 'Charlie',
			})
			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_RENAMED',
				time: 200,
				squadId: 1,
				teamId: 1,
				oldSquadName: 'Alpha',
				newSquadName: 'Bravo',
			})

			// Log event at t=301 unlocks both
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(301))
			const events = await collect(state)

			const renames = events.filter((e) => e.type === 'SQUAD_RENAMED') as SE.SquadRenamed[]
			expect(renames).toHaveLength(2)
			expect(renames[0].time).toBe(200)
			expect(renames[1].time).toBe(300)
		})

		it('merges log, rcon and teams events by time, with log events first on a tie', async () => {
			const leader = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const state = makeSyncedState([leader, makePlayer('eos-002', 1)], [makeSquad(1, 1, 'eos-001', 100)])
			pinSquadUniqueId(state, 100)

			PendingEvents.onTeamsPolled(
				state,
				makeTeams([leader, makePlayer('eos-003', 2)], [{ ...makeSquad(1, 1, 'eos-001', 100), squadName: 'Renamed' }]),
				250,
			)
			PendingEvents.onRconEvent(state, {
				type: 'SQUAD_RENAMED',
				time: 200,
				squadId: 1,
				teamId: 1,
				oldSquadName: 'Squad 1',
				newSquadName: 'Renamed',
			})
			PendingEvents.onLogEvent(state, {
				type: 'PLAYER_DISCONNECTED',
				time: 200,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-002', playerController: 'ctrl_eos-002' },
				ip: '1.2.3.4',
			})
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(300))
			const events = await collect(state)

			expect(events.map((e) => [e.type, e.time])).toEqual([
				['PLAYER_DISCONNECTED', 200],
				['SQUAD_RENAMED', 200],
				['PLAYER_CONNECTED', 250],
				['TEAMS_POLLED_UPDATE', 250],
			])
		})
	})

	describe('ordering invariants', () => {
		it('emitted event timestamps are non-decreasing within a process() call', async () => {
			// Two solo-leader squads; t=200 update: both leaders leave their squads
			// t=400 update: both squads formally gone (already disbanded, no new events)
			// All t=200 events must precede all t=400 events
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 2, isLeader: true })
			const sq1 = makeSquad(1, 1, 'eos-001', 101)
			const sq2 = makeSquad(2, 1, 'eos-002', 102)
			const state = makeSyncedState([p1, p2], [sq1, sq2])

			// t=200: both players leave their squads (2× PLAYER_LEFT_SQUAD, 2× SQUAD_DISBANDED)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], []), 200)
			// t=400: nothing changes — no new events emitted, but time advances
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], []), 400)
			const events = await collect(state)

			expect(events.length).toBeGreaterThan(0)
			for (let i = 1; i < events.length; i++) {
				expect(events[i].time).toBeGreaterThanOrEqual(events[i - 1].time)
			}
		})

		it('emitted event IDs are strictly ascending within a process() call', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 1 })
			const sq1 = makeSquad(1, 1, 'eos-001', 101)
			const state = makeSyncedState([p1, p2], [sq1])

			// p1 leaves squad1 as leader with p2 still in it → PLAYER_LEFT_SQUAD + PLAYER_PROMOTED_TO_LEADER
			PendingEvents.onTeamsPolled(
				state,
				makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1, { squadId: 1, isLeader: true })], [sq1]),
				200,
			)
			const events = await collect(state)

			expect(events.length).toBeGreaterThan(1)
			for (let i = 1; i < events.length; i++) {
				expect(events[i].id).toBeGreaterThan(events[i - 1].id)
			}
		})

		it('emitted event IDs are strictly ascending across consecutive process() calls', async () => {
			const p1 = makePlayer('eos-001', 1, { squadId: 1, isLeader: true })
			const p2 = makePlayer('eos-002', 1, { squadId: 1 })
			const sq1 = makeSquad(1, 1, 'eos-001', 101)
			const state = makeSyncedState([p1, p2], [sq1])

			// Call 1: p1 leaves as leader → PLAYER_LEFT_SQUAD(p1) + PLAYER_PROMOTED_TO_LEADER(p2)
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1, { squadId: 1 })], [sq1]), 200)
			const batch1 = await collect(state)

			// Call 2: p2 (now sole member) leaves → PLAYER_LEFT_SQUAD(p2) + SQUAD_DISBANDED
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-001', 1), makePlayer('eos-002', 1)], []), 400)
			const batch2 = await collect(state)

			const allEvents = [...batch1, ...batch2]
			expect(allEvents.length).toBeGreaterThan(2)
			for (let i = 1; i < allEvents.length; i++) {
				expect(allEvents[i].id).toBeGreaterThan(allEvents[i - 1].id)
			}
		})
	})

	describe('admin command log events (attribution + poll idempotency)', () => {
		it('forced team change: the log records an attribution but emits nothing; the next poll carries it', async () => {
			const state = makeSyncedState([makePlayer('eos-1', 1)], [])

			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_FORCED_TEAM_CHANGE',
				time: 2000,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-1', username: 'eos-1' },
				source: { type: 'rcon' },
			})
			const fromLog = await collect(state)
			// the log itself emits nothing -- the poll is the source of truth for the team change
			expect(fromLog.find((e) => e.type === 'PLAYER_CHANGED_TEAM')).toBeUndefined()

			// the poll reflects team 2 and picks up the recorded attribution
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 2)], []), 3000)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(3000))
			const fromPoll = await collect(state)
			expect(fromPoll.find((e) => e.type === 'PLAYER_CHANGED_TEAM')).toMatchObject({
				player: 'eos-1',
				newTeamId: 2,
				source: { type: 'rcon' },
			})
			// the marker was consumed
			expect(state.forcedTeamChanges.size).toBe(0)
		})

		it('forced team change: a poll requested before the force leaves the attribution for the next poll', async () => {
			const state = makeSyncedState([makePlayer('eos-1', 1)], [])

			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_FORCED_TEAM_CHANGE',
				time: 2000,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-1', username: 'eos-1' },
				source: { type: 'rcon' },
			})
			// requested before the force and received after it, so it still lists the old team
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 1)], []), 2100, 1900)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(2100))
			expect((await collect(state)).find((e) => e.type === 'PLAYER_CHANGED_TEAM')).toBeUndefined()

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 2)], []), 3000)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(3000))
			expect((await collect(state)).find((e) => e.type === 'PLAYER_CHANGED_TEAM')).toMatchObject({
				player: 'eos-1',
				source: { type: 'rcon' },
			})
			expect(state.forcedTeamChanges.size).toBe(0)
		})

		it('forced team change: attribution is wiped on the next poll even when unused (no stale attribution later)', async () => {
			const state = makeSyncedState([makePlayer('eos-1', 1)], [])

			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_FORCED_TEAM_CHANGE',
				time: 2000,
				chainID: 0,
				raw: '',
				playerIds: { eos: 'eos-1', username: 'eos-1' },
				source: { type: 'rcon' },
			})
			await collect(state)

			// a poll with no team change for that player discards the unused marker
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 1)], []), 3000)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(3000))
			await collect(state)
			expect(state.forcedTeamChanges.size).toBe(0)

			// a later organic switch must NOT carry the stale attribution
			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 2)], []), 4000)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(4000))
			const events = await collect(state)
			const changed = events.find((e) => e.type === 'PLAYER_CHANGED_TEAM')
			expect(changed).toMatchObject({ player: 'eos-1', newTeamId: 2 })
			expect((changed as SE.PlayerChangedTeam).source).toBeUndefined()
		})

		it('disband: emits attributed PLAYER_LEFT_SQUAD + SQUAD_DISBANDED; a following poll does not re-fire', async () => {
			const player = makePlayer('eos-1', 1, { squadId: 1, isLeader: true })
			const state = makeSyncedState([player], [makeSquad(1, 1, 'eos-1', 101)])

			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_DISBANDED_SQUAD',
				time: 2000,
				chainID: 0,
				raw: '',
				squadId: 1,
				teamId: 1,
				squadName: 'Squad 1',
				source: { type: 'rcon' },
			})
			const events = await collect(state)

			expect(events.find((e) => e.type === 'PLAYER_LEFT_SQUAD')).toMatchObject({
				player: 'eos-1',
				uniqueId: 101,
				source: { type: 'rcon' },
			})
			expect(events.find((e) => e.type === 'SQUAD_DISBANDED')).toMatchObject({
				uniqueId: 101,
				source: { type: 'rcon' },
			})
			expect(state.currTeams!.squads).toHaveLength(0)

			PendingEvents.onTeamsPolled(state, makeTeams([makePlayer('eos-1', 1)], []), 3000)
			PendingEvents.onLogEvent(state, makeUnknownLogEvent(3000))
			const after = await collect(state)
			expect(after.find((e) => e.type === 'SQUAD_DISBANDED')).toBeUndefined()
		})

		it('remove from squad: resolves the target by username and emits an attributed PLAYER_LEFT_SQUAD', async () => {
			const removed = makePlayer('eos-removed', 1, { squadId: 1 })
			const leader = makePlayer('eos-leader', 1, { squadId: 1, isLeader: true })
			const state = makeSyncedState([removed, leader], [makeSquad(1, 1, 'eos-leader', 101)])

			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_REMOVED_FROM_SQUAD',
				time: 2000,
				chainID: 0,
				raw: '',
				playerIds: { username: 'eos-removed' },
				source: { type: 'rcon' },
			})
			const events = await collect(state)

			expect(events.find((e) => e.type === 'PLAYER_LEFT_SQUAD')).toMatchObject({
				player: 'eos-removed',
				uniqueId: 101,
				source: { type: 'rcon' },
			})
			expect(state.currTeams!.players.get('eos-removed')).toMatchObject({ squadId: null })
		})

		it('remove from squad: unknown username is skipped so the teams poll can reconcile organically', async () => {
			const state = makeSyncedState([makePlayer('eos-1', 1, { squadId: 1 })], [makeSquad(1, 1, 'eos-1', 101)])

			PendingEvents.onLogEvent(state, {
				type: 'ADMIN_REMOVED_FROM_SQUAD',
				time: 2000,
				chainID: 0,
				raw: '',
				playerIds: { username: 'nobody' },
				source: { type: 'rcon' },
			})
			const events = await collect(state)
			expect(events.find((e) => e.type === 'PLAYER_LEFT_SQUAD')).toBeUndefined()
		})
	})

	// A poll requested before a log event can be reconciled after it, still listing the roster from before. Each case
	// applies one roster-changing log or rcon event, then feeds back the roster from just before it as a poll requested
	// before it: that poll is no evidence against the change, so it must emit nothing and leave the roster alone.
	describe('a poll requested before a roster change does not undo it', () => {
		const ids = (eos: string) => ({ eos, playerController: `ctrl_${eos}`, username: eos })
		const cases: { name: string; push: (state: PendingEvents.State) => void }[] = [
			{
				name: 'a member disconnecting',
				push: (state) =>
					PendingEvents.onLogEvent(state, {
						type: 'PLAYER_DISCONNECTED',
						time: 200,
						chainID: 0,
						raw: '',
						playerIds: ids('eos-member'),
						ip: '1.2.3.4',
					}),
			},
			{
				name: 'a squad leader disconnecting',
				push: (state) =>
					PendingEvents.onLogEvent(state, {
						type: 'PLAYER_DISCONNECTED',
						time: 200,
						chainID: 0,
						raw: '',
						playerIds: ids('eos-leader'),
						ip: '1.2.3.4',
					}),
			},
			{
				name: 'an admin removing a player from their squad',
				push: (state) =>
					PendingEvents.onLogEvent(state, {
						type: 'ADMIN_REMOVED_FROM_SQUAD',
						time: 200,
						chainID: 0,
						raw: '',
						playerIds: { username: 'eos-member' },
						source: { type: 'rcon' },
					}),
			},
			{
				name: 'an admin disbanding a squad',
				push: (state) =>
					PendingEvents.onLogEvent(state, {
						type: 'ADMIN_DISBANDED_SQUAD',
						time: 200,
						chainID: 0,
						raw: '',
						squadId: 1,
						teamId: 1,
						squadName: 'Squad 1',
						source: { type: 'rcon' },
					}),
			},
			{
				name: 'a player creating a squad',
				push: (state) =>
					PendingEvents.onRconEvent(state, {
						type: 'SQUAD_CREATED',
						time: 200,
						squadId: 2,
						squadName: 'Bravo',
						teamName: 'Russian Ground Forces',
						creatorIds: ids('eos-loner'),
					}),
			},
			{
				name: 'a player connecting',
				push: (state) => PendingEvents.onLogEvent(state, makePlayerConnectedChain(200, 'eos-joiner', 'ctrl_eos-joiner', 2)),
			},
			{
				name: 'a squad being renamed',
				push: (state) =>
					PendingEvents.onRconEvent(state, {
						type: 'SQUAD_RENAMED',
						time: 200,
						squadId: 1,
						teamId: 1,
						oldSquadName: 'Squad 1',
						newSquadName: 'Renamed',
					}),
			},
		]

		for (const { name, push } of cases) {
			it(name, async () => {
				const state = makeSyncedState(
					[
						makePlayer('eos-leader', 1, { squadId: 1, isLeader: true }),
						makePlayer('eos-member', 1, { squadId: 1 }),
						makePlayer('eos-loner', 1),
						makePlayer('eos-other', 2),
					],
					[makeSquad(1, 1, 'eos-leader', 101)],
				)
				const before: SM.Teams = {
					players: [...state.currTeams!.players.values()],
					squads: [...state.currTeams!.squads.values()].map(({ uniqueId: _, ...squad }) => squad),
				}

				push(state)
				PendingEvents.onLogEvent(state, makeUnknownLogEvent(201))
				const changed = await collect(state)
				expect(changed.length).toBeGreaterThan(0)
				const after = structuredClone(state.currTeams!)

				PendingEvents.onTeamsPolled(state, before, 202, 199)
				PendingEvents.onLogEvent(state, makeUnknownLogEvent(203))
				expect((await collect(state)).map((e) => e.type)).toEqual([])
				expect(state.currTeams).toEqual(after)
			})
		}
	})

	// SLM pushes an attribution when it sets a layer, and the MAP_SET the server reports back claims it, so the event
	// carries the app event that caused it rather than the bare `rcon` the log line says.
	describe('MAP_SET attribution', () => {
		function syncedState() {
			const { state } = makeState()
			state.syncState = { type: 'synced' }
			state.currentMatch = { historyEntryId: 1, layerId: LAYER_A }
			state.currTeams = SM.toLiveTeams({ players: [], squads: [] })
			state.lastKnownLogEventTime = 1000
			reseedRosters(state)
			return state
		}

		function mapSetLog(state: PendingEvents.State, classname: string, factions: string) {
			PendingEvents.onLogEvent(state, {
				type: 'MAP_SET',
				time: 2000,
				chainID: 0,
				raw: '',
				nextLayer: classname,
				nextFactions: factions,
				source: { type: 'rcon' },
			})
		}

		async function collectMapSet(state: PendingEvents.State, time = 2001) {
			const events = await collectAt(state, time)
			return events.find((e) => e.type === 'MAP_SET') as SE.MapSet | undefined
		}

		it('claims the attribution for the layer that was actually set', async () => {
			const state = syncedState()
			PendingEvents.pushAttribution(state, { type: 'MAP_SET_ATTRIBUTION', itemId: 'item-1', layerId: LAYER_A, appEventId: 'app-1' })
			mapSetLog(state, LAYER_A_CLASSNAME, 'RGF+CombinedArms ADF+Mechanized')

			expect((await collectMapSet(state))?.source).toEqual({ type: 'event', id: 'app-1' })
			expect(state.attributions).toHaveLength(0)
		})

		// a set-next whose MAP_SET never came back (or came back before its attribution landed) leaves one behind.
		// Consuming it positionally left the next map set reporting a bare `rcon`, which renders as a redundant
		// standalone feed entry instead of folding into the save that caused it.
		it('is not poisoned by a stale attribution for a different layer', async () => {
			const state = syncedState()
			PendingEvents.pushAttribution(state, {
				type: 'MAP_SET_ATTRIBUTION',
				itemId: 'stale',
				layerId: LAYER_B,
				appEventId: 'app-stale',
			})
			PendingEvents.pushAttribution(state, { type: 'MAP_SET_ATTRIBUTION', itemId: 'item-1', layerId: LAYER_A, appEventId: 'app-1' })
			mapSetLog(state, LAYER_A_CLASSNAME, 'RGF+CombinedArms ADF+Mechanized')

			expect((await collectMapSet(state))?.source).toEqual({ type: 'event', id: 'app-1' })
		})

		it('leaves a map set nobody attributed alone', async () => {
			const state = syncedState()
			mapSetLog(state, LAYER_A_CLASSNAME, 'RGF+CombinedArms ADF+Mechanized')

			expect((await collectMapSet(state))?.source).toEqual({ type: 'rcon' })
		})

		it('drops an attribution whose MAP_SET never landed once it ages out', async () => {
			const state = syncedState()
			PendingEvents.pushAttribution(state, { type: 'MAP_SET_ATTRIBUTION', itemId: 'item-1', layerId: LAYER_A, appEventId: 'app-1' })
			// process() ages attributions off against its own clock, so pin this one just past the TTL relative to it
			state.attributions[0].time = 2001 - PendingEvents.ATTRIBUTION_TTL_MS - 1
			mapSetLog(state, LAYER_A_CLASSNAME, 'RGF+CombinedArms ADF+Mechanized')

			expect((await collectMapSet(state))?.source).toEqual({ type: 'rcon' })
			expect(state.attributions).toHaveLength(0)
		})

		// #620: a next layer set while the roster is still being resolved was dropped, so it was never overridden or queued
		describe('before the roster is synced', () => {
			const newGameEvent = {
				type: 'NEW_GAME' as const,
				time: 1500,
				chainID: 0,
				raw: '',
				mapClassname: 'Gorodok',
				layerClassname: LAYER_A_CLASSNAME,
				id: 1,
			}
			const cases: [string, PendingEvents.State['syncState'], boolean][] = [
				['once a roll has resolved the new match', { type: 'rolling', newGameEvent }, true],
				['while a reconnect waits for its first poll', { type: 'syncing', isNewMatch: false, boundaryTime: 1500 }, true],
				['not while the transition map loads', { type: 'rolling' }, false],
				['not while rcon is down', { type: 'desynced' }, false],
			]
			for (const [label, syncState, emitted] of cases) {
				it(`is emitted ${label}`, async () => {
					const state = syncedState()
					state.syncState = syncState
					state.currTeams = null
					mapSetLog(state, 'Narva_RAAS_v1', 'CAF+CombinedArms RGF+CombinedArms')

					expect(!!(await collectMapSet(state))).toBe(emitted)
					expect(state.nextLayerId !== null && L.areLayersCompatible(state.nextLayerId, LAYER_B)).toBe(emitted)
				})
			}
		})
	})
})
