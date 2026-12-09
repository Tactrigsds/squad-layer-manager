import * as dateFns from 'date-fns'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'

import { matchLog, matchLogIndexed } from '@/lib/log-parsing'
import * as SM from '@/models/squad.models'

async function* toChunks(...chunks: string[]): AsyncGenerator<string> {
	for (const chunk of chunks) yield chunk
}

async function collect(log: string, errors: Error[] = []) {
	const results: (SM.LogEvents.AnyChainEvent | SM.LogEvents.NonChainEvent)[] = []
	for await (const event of SM.LogEvents.parseLogStream(toChunks(log + '\n'), errors)) {
		if (event !== null) results.push(event)
	}
	return results
}

// --- Sample log lines ---

const NEW_GAME =
	'[2025.11.19-18.16.42:091][  0]LogWorld: Bringing World /Al_Basrah/Maps/Gameplay_Layers/AlBasrah_AAS_v1.AlBasrah_AAS_v1 up for play'

const PLAYER_CONNECTED =
	'[2025.11.19-18.18.26:148][549]LogSquad: PostLogin: NewPlayer: BP_PlayerController_C /Game/Maps/Level.PersistentLevel.Logano_Stefano (IP: 203.0.113.21 | Online IDs: EOS: 0002abc123def456789abc123def4567)'
const PLAYER_JOIN_SUCCEEDED = '[2025.11.19-18.18.26:151][549]LogNet: Join succeeded: Logano Stefano'
const PLAYER_ADDED_TO_TEAM = '[2025.11.19-18.18.26:152][549]LogSquad: Player  Logano Stefano has been added to Team 1'
const PLAYER_RESTARTED =
	'[2025.11.19-18.18.26:153][549]LogSquadTrace: [DedicatedServer]RestartPlayer(): On Server PC=Logano Stefano Spawn=nullptr DeployRole=MEI_Rifleman_01'
const JOIN_CHAIN = [PLAYER_CONNECTED, PLAYER_JOIN_SUCCEEDED, PLAYER_ADDED_TO_TEAM, PLAYER_RESTARTED].join('\n')

// New Squad format: complex map path, generic numbered controller, steam ID alongside EOS, no PLAYER_ADDED_TO_TEAM, PLAYER_RESTARTED before PLAYER_JOIN_SUCCEEDED
const PLAYER_CONNECTED_NEW =
	'[2026.04.17-18.11.29:556][237]LogSquad: PostLogin: NewPlayer: BP_PlayerController_C /Game/Maps/Narva/Gameplay_Layers/Narva_AAS_v2.Narva_AAS_v2:PersistentLevel.BP_PlayerController_C_2147444576 (IP: 203.0.113.20 | Online IDs: EOS: 000249a430574933aefd9bbc9a8f2f37 steam: 76561198052229202)'
const PLAYER_RESTARTED_NEW =
	'[2026.04.17-18.11.29:556][237]LogSquadTrace: [DedicatedServer]RestartPlayer(): On Server PC=grey275 Spawn=nullptr DeployRole=AFU_Rifleman_13'
const PLAYER_JOIN_SUCCEEDED_NEW = '[2026.04.17-18.11.29:556][237]LogNet: Join succeeded: grey275'
const JOIN_CHAIN_NEW = [PLAYER_CONNECTED_NEW, PLAYER_RESTARTED_NEW, PLAYER_JOIN_SUCCEEDED_NEW].join('\n')

const ROUND_ENDED_MAIN = '[2025.11.19-18.19.04:265][979]LogGameState: Match State Changed from InProgress to WaitingPostMatch'
const ROUND_DECIDED =
	'[2025.11.19-18.19.04:264][979]LogSquadGameEvents: Display: Team 1, Alpha ( CAF ) has won the match with 150 Tickets on layer Al Basrah AAS v1 (level Al Basrah)!'
const ROUND_DECIDED_LOSER =
	'[2025.11.19-18.19.04:264][979]LogSquadGameEvents: Display: Team 2, MEA ( MEA ) has lost the match with 0 Tickets on layer Al Basrah AAS v1 (level Al Basrah)!'
const ROUND_DECIDED_DRAW =
	'[2025.11.19-18.19.04:264][979]LogSquadGameEvents: Display: Team -1,  (  ) has won the match with -1 Tickets on layer Al Basrah AAS v1 (level Al Basrah)!'
const ROUND_DECIDED_LOSER_DRAW =
	'[2025.11.19-18.19.04:264][979]LogSquadGameEvents: Display: Team -1,  (  ) has lost the match with -1 Tickets on layer Al Basrah AAS v1 (level Al Basrah)!'
const ROUND_CHAIN = [ROUND_ENDED_MAIN, ROUND_DECIDED, ROUND_DECIDED_LOSER].join('\n')
const ROUND_DRAW_CHAIN = [ROUND_ENDED_MAIN, ROUND_DECIDED_DRAW, ROUND_DECIDED_LOSER_DRAW].join('\n')

// Admin-ended round via RCON: no ROUND_DECIDED lines
const DETERMINE_MATCH_WINNER_ADMIN =
	'[2026.04.17-19.29.13:107][427]LogSquadTrace: [DedicatedServer]DetermineMatchWinner(): 31st Marine Expeditionary Unit won on Kohat Toi'
const DETERMINE_MATCH_WINNER_DRAW_ADMIN =
	'[2026.04.17-19.29.13:107][427]LogSquadTrace: [DedicatedServer]DetermineMatchWinner(): The game was a draw on Kohat Toi'
const ROUND_ENDED_ADMIN = '[2026.04.17-19.29.13:108][427]LogGameState: Match State Changed from InProgress to WaitingPostMatch'
const RCON_MATCH_ENDED = '[2026.04.17-19.29.13:108][427]LogSquad: ADMIN COMMAND: Match ended from RCON'
// A subsequent event with a different chainID forces the chain to complete
const NEXT_TICK_EVENT =
	'[2026.04.17-19.29.15:000][428]LogWorld: Bringing World /Kohat/Maps/Gameplay_Layers/Kohat_RAAS_v1.Kohat_RAAS_v1 up for play'
const VOTE_REGEN_LAYER = '[2026.07.26-19.55.39:329][957]LogSquad: Vote Regeneration Layer possible: 1/1'
const VOTE_CHOICES_LAYER =
	'[2026.07.26-19.55.39:329][957]LogSquad: Vote Possible choices: Fallujah_Skirmish_v2 Mutaha_Skirmish_v1 AlBasrah_Seed_v1 BlackCoast_Seed_v1 Chora_Skirmish_v1 Manicouagan_Skirmish_v1 RegenerateVote'
const VOTE_PLAYER_ADDED = '[2026.07.26-19.55.39:329][957]LogSquad: Player 000249a430574933aefd9bbc9a8f2f37 was added to vote Vote_NextLayer'
const VOTE_CREATE_CONTAINER = '[2026.07.26-19.55.39:329][957]LogSquad: Vote: Create new container: Vote_NextLayer'
const VOTE_UPDATE_CONTAINER = '[2026.07.26-19.55.39:329][957]LogSquad: Vote: Update vote for used container: Vote_NextLayer'
const INGAME_LAYER_VOTE = [VOTE_REGEN_LAYER, VOTE_CHOICES_LAYER, VOTE_PLAYER_ADDED, VOTE_CREATE_CONTAINER, VOTE_UPDATE_CONTAINER].join('\n')

const INGAME_FACTION_VOTE = [
	'[2026.07.26-19.55.52:329][786]LogSquad: Vote Regeneration possible: 1 Teams: 1/1',
	'[2026.07.26-19.55.52:329][786]LogSquad: Vote Possible choices: BAF MEI VDV TLF PLAAGF WPMC RegenerateVote',
	'[2026.07.26-19.55.52:329][786]LogSquad: Player 000249a430574933aefd9bbc9a8f2f37 was added to vote Vote_Faction_0',
	'[2026.07.26-19.55.52:329][786]LogSquad: Vote: Create new container: Vote_Faction_0',
	'[2026.07.26-19.55.52:329][786]LogSquad: Vote: Update vote for used container: Vote_Faction_0',
].join('\n')

const ROUND_ADMIN_CHAIN = [
	DETERMINE_MATCH_WINNER_ADMIN,
	DETERMINE_MATCH_WINNER_DRAW_ADMIN,
	ROUND_ENDED_ADMIN,
	RCON_MATCH_ENDED,
	NEXT_TICK_EVENT,
].join('\n')

// Admin-ended round via player (in-game admin panel)
const ADMIN_MATCH_ENDED_PLAYER =
	'[2026.05.20-16.39.45:908][508]LogSquad: ADMIN COMMAND: Match ended from player 0. [Online IDs= EOS: 000249a430574933aefd9bbc9a8f2f37 steam: 76561198052229202]  grey275'
const ROUND_ENDED_ADMIN_PLAYER = '[2026.05.20-16.39.45:909][508]LogGameState: Match State Changed from InProgress to WaitingPostMatch'
const ROUND_ADMIN_PLAYER_CHAIN = [ADMIN_MATCH_ENDED_PLAYER, ROUND_ENDED_ADMIN_PLAYER, NEXT_TICK_EVENT].join('\n')
const ADMIN_LAYER_CHANGED_PLAYER_CHAIN = `
[2026.05.20-17.08.43:853][242]LogSquad: ADMIN COMMAND: Change layer to AlBasrah_AAS_v1 RGF+CombinedArms MEI+CombinedArms from player 0. [Online IDs= EOS: 000249a430574933aefd9bbc9a8f2f37 steam: 76561198052229202]   grey275
[2026.05.20-17.08.43:853][242]LogGameMode: Display: Match State Changed from InProgress to WaitingPostMatch
[2026.05.20-17.08.43:853][242]LogSquadTrace: [DedicatedServer]DetermineMatchWinner(): 1st Tank Brigade won on Kohat Toi
[2026.05.20-17.08.43:853][242]LogSquadTrace: [DedicatedServer]DetermineMatchWinner(): The game was a draw on Kohat Toi
[2026.05.20-17.08.43:855][242]LogGameState: Match State Changed from InProgress to WaitingPostMatch
`.trim()

// [2026.05.20-21.59.52:083][ 77]LogSquad: ADMIN COMMAND: Change layer to Gorodok_AAS_v1 RGF USA from player 0. [Online IDs= EOS: 000249a430574933aefd9bbc9a8f2f37 steam: 76561198052229202]  grey275
// [2026.05.20-21.59.52:083][ 77]LogGameMode: Display: Match State Changed from InProgress to WaitingPostMatch
// [2026.05.20-21.59.52:083][ 77]LogSquadTrace: [DedicatedServer]DetermineMatchWinner(): 1st Infantry Division won on Al Basrah
// [2026.05.20-21.59.52:083][ 77]LogSquadTrace: [DedicatedServer]DetermineMatchWinner(): The game was a draw on Al Basrah
// [2026.05.20-21.59.52:085][ 77]LogGameState: Match State Changed from InProgress to WaitingPostMatch

const PLAYER_DISCONNECTED =
	'[2026.07.12-19.05.54:142][418]LogNet: UNetDriver::RemoveClientConnection - Removed address 203.0.113.22:60763 from MappedClientConnections for: [UNetConnection] RemoteAddr: 203.0.113.22:60763, Name: RedpointEOSIpNetConnection_2147249600, Driver: Name:GameNetDriver Def:GameNetDriver RedpointEOSNetDriver_2147482319, IsServer: YES, PC: BP_PlayerController_C_2147247660, Owner: BP_PlayerController_C_2147247660, UniqueId: RedpointEOS:00026fd6fefb44a3a86b91925c95a40f'

// Same RemoveClientConnection shape but on a BeaconNetDriver (join-queue) connection: PC NULL,
// SQJoinBeaconClient owner. Must NOT be parsed as a real disconnect.
const BEACON_DISCONNECT =
	'[2026.07.02-08.26.47:884][437]LogNet: UNetDriver::RemoveClientConnection - Removed address 203.0.113.2:45870 from MappedClientConnections for: [UNetConnection] RemoteAddr: 203.0.113.2:45870, Name: RedpointEOSIpNetConnection_2147480829, Driver: Name:RedpointEOSNetDriver_2147481756 Def:BeaconNetDriver RedpointEOSNetDriver_2147481756, IsServer: YES, PC: NULL, Owner: SQJoinBeaconClient_2147480824, UniqueId: RedpointEOS:00023e0ccf9a4321bc99f7ca0e466f5a'

const ADMIN_BROADCAST_SINGLE = '[2025.11.19-18.18.26:151][549]LogSquad: ADMIN COMMAND: Message broadcasted <Hello world> from RCON'
const ADMIN_BROADCAST_MULTILINE =
	'[2025.11.19-18.18.26:151][549]LogSquad: ADMIN COMMAND: Message broadcasted <Hello world\nFactions: RGF+CombinedArms AFU+CombinedArms> from RCON'

const PLAYER_WOUNDED =
	'[2026.04.27-23.33.47:250][332]LogSquadTrace: [DedicatedServer]Wound(): Player:RaT I Gangry KillingDamage=0.000000 from BP_PlayerController_C_2146093177 (Online IDs: EOS: 00029ce874284d2ba0199af5dd36a199 steam: 76561198397430155 | Controller ID: BP_PlayerController_C_2146093177) caused by BP_Soldier_USMC_Rifleman1_Woodland_C'

// names padded with a variable run of spaces, and the revived player's name holding spaces of its own
const PLAYER_REVIVED =
	'[2026.09.29-21.37.19:807][430]LogSquad:   clockco (Online IDs: EOS: 0002f119081f4aed9e23fd00d51607b8 steam: 76561198172435677) has revived taters  t@co b3ll c@t (Online IDs: EOS: 0002a99d655d4fffb1a28a79bfa3be2a steam: 76561199530097256).'

// Deployable/fortification weapon token with no _C suffix (attacker INVALID here, but exercises the verbatim-token path)
const WOUND_FENCE =
	'[2026.07.02-22.36.19:324][287]LogSquadTrace: [DedicatedServer]Wound(): Player:  vicctoorr KillingDamage=7.000000 from BP_PlayerController_C_2146099999 (Online IDs: EOS: 00029ce874284d2ba0199af5dd36a199 steam: 76561198397430155 | Controller ID: BP_PlayerController_C_2146099999) caused by Fence58_229'

// Outright kill with a known attacker but the killing weapon actor already gone (`caused by nullptr`)
const DIED_NULLPTR_WEAPON =
	'[2026.07.02-12.51.55:354][635]LogSquadTrace: [DedicatedServer]Die(): Player: WildChildCao KillingDamage=100.000000 from BP_PlayerController_C_2147443815 (Online IDs: EOS: 0002560453594f53ba3e3f6d3b1e296a steam: 76561199557617668 | Contoller ID: BP_PlayerController_C_2147443815) caused by nullptr'

// A death from wounds: the attacker is whoever last wounded the victim, and the cause is the victim's own soldier pawn
const DIED_OF_WOUNDS =
	'[2026.09.27-10.56.20:714][110]LogSquadTrace: [DedicatedServer]Die(): Player: ZAKIR KillingDamage=-300.000000 from BP_PlayerController_C_2147421330 (Online IDs: EOS: 00020ce2bd8e413c93588ffbbddacd6e steam: 76561198132409257 | Contoller ID: BP_PlayerController_C_2147421330) caused by BP_Soldiers_WPMC_Machinegunner_01_C_2147414092'

// a death the log names no attacker for: a bot's kill, or a bleed-out after the attacker left
const DIED_NULLPTR_INVALID =
	'[2026.07.02-12.19.51:267][953]LogSquadTrace: [DedicatedServer]Die(): Player:Lt.  mech1312 KillingDamage=100.000000 from nullptr (Online IDs: INVALID | Contoller ID: None) caused by nullptr'

const ADMIN_FORCED_TEAM_CHANGE =
	'[2026.07.05-02.11.35:542][495]LogSquad: ADMIN COMMAND: Forced team change for player 0. [Online IDs= EOS: 000249a430574933aefd9bbc9a8f2f37 steam: 76561198052229202]  grey275 from RCON'
const ADMIN_DISBANDED_SQUAD =
	'[2026.07.05-02.16.44:450][194]LogSquad: ADMIN COMMAND: Remote admin disbanded squad 1 on team 1, named "Squad 1" from RCON'
const ADMIN_REMOVED_FROM_SQUAD = '[2026.07.05-02.18.39:536][533]LogSquad: ADMIN COMMAND: Player  grey275 was removed from squad from RCON'

const FLAG_CAPTURED = '[2026.12.09-01.58.01:816][721]LogSquad: Capture zone Bombed Apartments was fully captured by team 1'
const FLAG_NEUTRALIZED =
	'[2026.12.09-01.56.14:804][923]LogSquad: Capture zone Bombed Apartments was neutralized by team 1 (was owned by team 2)'

const RADIO_PLACED =
	'[2026.12.09-02.37.23:916][148]LogSquad: Deployable Radio_RGF spawned for team 1 at location {72425.14639, -52084.97708, -542.58907} by player   JJ_BLT (ID: 88, OnlineIDs: EOS: 000298eb0b574b8ca4b3a3e1c6b1f6a7 steam: 76561198000000000)'
const RADIO_PREPLACED =
	'[2026.12.09-01.20.00:000][ 12]LogSquad: Deployable Team2PreplacedFOBRadio spawned for team 2 at location {1.0, 2.0, 3.0}'
const AMMOBAG_PLACED =
	'[2026.12.09-02.44.41:091][949]LogSquad: Deployable BP_InfantryAmmobag_CAF_C_2144479881 spawned for team 2 at location {80747.46714, -46946.86918, -672.97442} by player   Dutchmafia10 (ID: 40, OnlineIDs: EOS: 000203336f754c068cbebc0000000000 steam: 76561198000000001)'

// --- Tests ---

describe('LogEvents.parse', () => {
	describe('PLAYER_DISCONNECTED', () => {
		it('parses a RemoveClientConnection disconnect', async () => {
			const events = await collect([PLAYER_DISCONNECTED, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'PLAYER_DISCONNECTED',
				ip: '203.0.113.22',
				playerIds: expect.objectContaining({
					eos: '00026fd6fefb44a3a86b91925c95a40f',
					playerController: 'BP_PlayerController_C_2147247660',
				}),
			})
		})

		it('does not treat a beacon-queue (BeaconNetDriver) connection close as a disconnect', async () => {
			const errors: Error[] = []
			const events = await collect([BEACON_DISCONNECT, NEXT_TICK_EVENT].join('\n'), errors)
			expect(events.filter((e) => e.type === 'PLAYER_DISCONNECTED')).toHaveLength(0)
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'UNKNOWN' })
			expect(errors).toHaveLength(0)
		})
	})

	it('parses flag captures and neutralizations', async () => {
		const events = await collect([FLAG_NEUTRALIZED, FLAG_CAPTURED, NEXT_TICK_EVENT].join('\n'))
		expect(events).toMatchObject([
			{ type: 'FLAG_NEUTRALIZED', flagName: 'Bombed Apartments', teamId: 1, previousTeamId: 2 },
			{ type: 'FLAG_CAPTURED', flagName: 'Bombed Apartments', teamId: 1, time: Date.UTC(2026, 11, 9, 1, 58, 1, 816) },
		])
	})

	it('parses FOB radio placements, and no other deployable', async () => {
		const events = await collect([RADIO_PREPLACED, RADIO_PLACED, AMMOBAG_PLACED, NEXT_TICK_EVENT].join('\n'))
		expect(events.filter((e) => e.type !== 'UNKNOWN')).toMatchObject([
			{ type: 'FOB_RADIO_PLACED', teamId: 2 },
			{ type: 'FOB_RADIO_PLACED', teamId: 1 },
		])
	})

	describe('admin broadcast', () => {
		it('parses a single-line broadcast', async () => {
			const events = await collect([ADMIN_BROADCAST_SINGLE, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'ADMIN_BROADCAST', message: 'Hello world', source: { type: 'rcon' } })
		})

		it('parses a multiline broadcast where the continuation line matches a preamble pattern', async () => {
			const events = await collect([ADMIN_BROADCAST_MULTILINE, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ADMIN_BROADCAST',
				message: 'Hello world\nFactions: RGF+CombinedArms AFU+CombinedArms',
				source: {
					type: 'rcon',
				},
			})
		})
	})

	describe('PLAYER_WOUNDED', () => {
		it('parses wound with steam+EOS IDs and generic controller name', async () => {
			const events = await collect([PLAYER_WOUNDED, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'PLAYER_WOUNDED',
				damage: 0,
				damageSource: 'BP_Soldier_USMC_Rifleman1_Woodland',
				attackerIds: expect.objectContaining({
					steam: '76561198397430155',
					eos: '00029ce874284d2ba0199af5dd36a199',
					playerController: 'BP_PlayerController_C_2146093177',
				}),
				victimIds: expect.objectContaining({ username: 'RaT I Gangry' }),
			})
		})

		it('parses a wound whose weapon is a deployable without a _C suffix, keeping the token verbatim', async () => {
			const events = await collect([WOUND_FENCE, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'PLAYER_WOUNDED', damageSource: 'Fence58_229' })
		})
	})

	describe('PLAYER_REVIVED', () => {
		it('parses a revive, trimming the padding around both names', async () => {
			const events = await collect([PLAYER_REVIVED, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'PLAYER_REVIVED',
				reviverIds: { username: 'clockco', eos: '0002f119081f4aed9e23fd00d51607b8', steam: '76561198172435677' },
				revivedIds: { username: 'taters  t@co b3ll c@t', eos: '0002a99d655d4fffb1a28a79bfa3be2a', steam: '76561199530097256' },
			})
		})
	})

	describe('PLAYER_DIED', () => {
		it('parses a death whose killing weapon is nullptr but the attacker is known, with damageSource null', async () => {
			const events = await collect([DIED_NULLPTR_WEAPON, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'PLAYER_DIED',
				damageSource: null,
				damage: 100,
				deathVariant: 'killed',
				attackerIds: expect.objectContaining({
					eos: '0002560453594f53ba3e3f6d3b1e296a',
					playerController: 'BP_PlayerController_C_2147443815',
				}),
				victimIds: expect.objectContaining({ username: 'WildChildCao' }),
			})
		})

		it('parses KillingDamage=-300 as a death from wounds, keeping the sign', async () => {
			const events = await collect([DIED_OF_WOUNDS, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'PLAYER_DIED',
				damage: -300,
				deathVariant: 'diedOfWounds',
				damageSource: 'BP_Soldiers_WPMC_Machinegunner_01',
				attackerIds: expect.objectContaining({ eos: '00020ce2bd8e413c93588ffbbddacd6e' }),
			})
		})

		it('parses a death with INVALID attacker IDs, with attackerIds null', async () => {
			const events = await collect([DIED_NULLPTR_INVALID, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'PLAYER_DIED',
				attackerIds: null,
				damageSource: null,
				victimIds: expect.objectContaining({ username: 'Lt.  mech1312' }),
			})
		})
	})

	describe('admin squad/team commands', () => {
		it('parses a forced team change with target online ids and RCON source', async () => {
			const events = await collect([ADMIN_FORCED_TEAM_CHANGE, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ADMIN_FORCED_TEAM_CHANGE',
				playerIds: expect.objectContaining({
					eos: '000249a430574933aefd9bbc9a8f2f37',
					steam: '76561198052229202',
					username: 'grey275',
				}),
				source: { type: 'rcon' },
			})
		})

		it('parses a squad disband with squad/team ids and name', async () => {
			const events = await collect([ADMIN_DISBANDED_SQUAD, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ADMIN_DISBANDED_SQUAD',
				squadId: 1,
				teamId: 1,
				squadName: 'Squad 1',
				source: { type: 'rcon' },
			})
		})

		it('parses a remove-from-squad by username (no online ids in the log)', async () => {
			const events = await collect([ADMIN_REMOVED_FROM_SQUAD, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ADMIN_REMOVED_FROM_SQUAD',
				playerIds: expect.objectContaining({ username: 'grey275' }),
				source: { type: 'rcon' },
			})
		})
	})

	describe('non-chain events', () => {
		it('yields a non-chain event once the next chain starts', async () => {
			const events = await collect([NEW_GAME, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'NEW_GAME' })
		})

		it('yields multiple non-chain events in order', async () => {
			const events = await collect([NEW_GAME, NEW_GAME, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(2)
			expect(events[0]).toMatchObject({ type: 'NEW_GAME' })
			expect(events[1]).toMatchObject({ type: 'NEW_GAME' })
		})

		// verbatim from the 2026-07-21 roll: the destination layer came up on the tick the first player joined
		it('yields a non-chain event sharing a chainID with a chain', async () => {
			const errors: Error[] = []
			const events = await collect(
				[
					'[2026.07.21-02.53.22:137][244]LogWorld: Bringing World /Game/Maps/Yehorivka/Gameplay_Layers/Yehorivka_RAAS_v1.Yehorivka_RAAS_v1 up for play (max tick rate 64) at 2026.07.20-21.53.22',
					'[2026.07.21-02.53.22:156][244]LogSquad: PostLogin: NewPlayer: BP_PlayerController_C /Game/Maps/Yehorivka/Gameplay_Layers/Yehorivka_RAAS_v1.Yehorivka_RAAS_v1:PersistentLevel.BP_PlayerController_C_2144631733 (IP: 203.0.113.93 | Online IDs: EOS: 00028b65ac3a4897b91b409c34d3a7d3 steam: 76561198025944513)',
					'[2026.07.21-02.53.22:156][244]LogSquad: Player  Morgan has been added to Team 1',
					'[2026.07.21-02.53.22:156][244]LogNet: Join succeeded: Morgan',
					NEXT_TICK_EVENT,
				].join('\n'),
				errors,
			)
			expect(errors).toEqual([])
			expect(events.map((e) => e.type)).toEqual(['NEW_GAME', 'PLAYER_CONNECTED_CHAIN'])
			expect(events[0]).toMatchObject({ type: 'NEW_GAME', layerClassname: 'Yehorivka_RAAS_v1' })
		})

		it('yields an UNKNOWN event for unrecognized log lines', async () => {
			const errors: Error[] = []
			const events = await collect(
				['[2025.11.19-18.18.26:000][  0]LogUnknown: something unrecognized', NEXT_TICK_EVENT].join('\n'),
				errors,
			)
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'UNKNOWN' })
			expect(errors).toHaveLength(0)
		})
	})

	describe('PLAYER_CONNECTED_CHAIN', () => {
		it('groups the join events into a single chain event', async () => {
			const events = await collect([JOIN_CHAIN, NEXT_TICK_EVENT].join('\n'))
			expect(events.map((e) => e.type)).toEqual(['PLAYER_CONNECTED_CHAIN'])
			expect(events[0]).toMatchObject({
				type: 'PLAYER_CONNECTED_CHAIN',
				events: {
					PLAYER_CONNECTED: expect.objectContaining({ type: 'PLAYER_CONNECTED' }),
					PLAYER_JOIN_SUCCEEDED: expect.objectContaining({ type: 'PLAYER_JOIN_SUCCEEDED' }),
					PLAYER_ADDED_TO_TEAM: expect.objectContaining({ type: 'PLAYER_ADDED_TO_TEAM', teamId: 1 }),
				},
			})
		})

		it('handles two sequential join chains with different chainIDs', async () => {
			const events = await collect([JOIN_CHAIN, JOIN_CHAIN_NEW, NEXT_TICK_EVENT].join('\n'))
			expect(events.map((e) => e.type)).toEqual(['PLAYER_CONNECTED_CHAIN', 'PLAYER_CONNECTED_CHAIN'])
		})

		it('yields unrecognized events with the same chainID mid-chain rather than dropping them', async () => {
			const errors: Error[] = []
			const unknownSameChain = '[2025.11.19-18.18.26:150][549]LogSomething: Some unrecognized line'
			const events = await collect(
				[PLAYER_CONNECTED, PLAYER_JOIN_SUCCEEDED, unknownSameChain, PLAYER_ADDED_TO_TEAM, PLAYER_RESTARTED, NEXT_TICK_EVENT].join('\n'),
				errors,
			)
			expect(events.map((e) => e.type)).toEqual(['PLAYER_CONNECTED_CHAIN', 'UNKNOWN'])
			expect(errors).toHaveLength(0)
		})

		it('pushes error for incomplete chain when flushed by next chain', async () => {
			const errors: Error[] = []
			const events = await collect([PLAYER_CONNECTED, PLAYER_ADDED_TO_TEAM, NEXT_TICK_EVENT].join('\n'), errors)
			expect(events).toHaveLength(0)
			expect(errors).toHaveLength(1)
			expect(errors[0].message).toMatch(/PLAYER_JOIN_SUCCEEDED/)
		})

		// two players joining on one engine tick: each primary opens its own instance instead of colliding
		it('yields one chain per chain-start event repeated with the same chainID', async () => {
			const errors: Error[] = []
			const events = await collect(
				[
					PLAYER_CONNECTED,
					PLAYER_JOIN_SUCCEEDED,
					PLAYER_CONNECTED,
					PLAYER_JOIN_SUCCEEDED,
					PLAYER_ADDED_TO_TEAM,
					PLAYER_RESTARTED,
					NEXT_TICK_EVENT,
				].join('\n'),
				errors,
			)
			expect(events.map((e) => e.type)).toEqual(['PLAYER_CONNECTED_CHAIN', 'PLAYER_CONNECTED_CHAIN'])
			expect(errors).toHaveLength(0)
		})

		// another player's respawn can share the tick, and lands before the joiner's PostLogin
		it('leaves a RestartPlayer that precedes the PostLogin out of the chain', async () => {
			const otherRespawn =
				'[2026.04.17-18.11.29:556][237]LogSquadTrace: [DedicatedServer]RestartPlayer(): On Server PC=someone else Spawn=Team1SpawnGroup DeployRole=RGF_Rifleman_01'
			const events = await collect([otherRespawn, JOIN_CHAIN_NEW, NEXT_TICK_EVENT].join('\n'))
			expect(events.map((e) => e.type)).toEqual(['PLAYER_RESTARTED', 'PLAYER_CONNECTED_CHAIN'])
			expect(events[1]).toMatchObject({
				events: { PLAYER_RESTARTED: expect.objectContaining({ playerController: 'grey275', deployRole: 'AFU_Rifleman_13' }) },
			})
		})

		it('parses new format: steam ID, generic controller, PLAYER_RESTARTED before PLAYER_JOIN_SUCCEEDED, no PLAYER_ADDED_TO_TEAM', async () => {
			const events = await collect([JOIN_CHAIN_NEW, NEXT_TICK_EVENT].join('\n'))
			expect(events.map((e) => e.type)).toEqual(['PLAYER_CONNECTED_CHAIN'])
			expect(events[0]).toMatchObject({
				type: 'PLAYER_CONNECTED_CHAIN',
				events: {
					PLAYER_CONNECTED: expect.objectContaining({
						playerIds: expect.objectContaining({
							eos: '000249a430574933aefd9bbc9a8f2f37',
							steam: '76561198052229202',
							playerController: 'BP_PlayerController_C_2147444576',
						}),
					}),
					PLAYER_JOIN_SUCCEEDED: expect.objectContaining({ player: expect.objectContaining({ usernameNoTag: 'grey275' }) }),
				},
			})
		})

		it('yields a non-initiator chain event as a standalone event when no chain is in progress', async () => {
			const errors: Error[] = []
			const events = await collect([PLAYER_ADDED_TO_TEAM, NEXT_TICK_EVENT].join('\n'), errors)
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'PLAYER_ADDED_TO_TEAM' })
			expect(errors).toHaveLength(0)
		})

		it('pushes error for abandoned chain when a different chain starts with a new chainID', async () => {
			const errors: Error[] = []
			// ROUND_ENDED_MAIN (chainID 979) starts a different chain while join chain (chainID 549) is in progress
			const events = await collect(
				[PLAYER_CONNECTED, ROUND_ENDED_MAIN, ROUND_DECIDED, ROUND_DECIDED_LOSER, NEXT_TICK_EVENT].join('\n'),
				errors,
			)
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'ROUND_ENDED_CHAIN' })
			expect(errors).toHaveLength(1)
			expect(errors[0].message).toMatch(/PLAYER_JOIN_SUCCEEDED/)
		})
	})

	describe('ROUND_ENDED_CHAIN', () => {
		it('groups three events into a single chain event', async () => {
			const events = await collect([ROUND_CHAIN, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ROUND_ENDED_CHAIN',
				events: {
					ROUND_ENDED: expect.objectContaining({ type: 'ROUND_ENDED' }),
					ROUND_DECIDED_WINNER: expect.objectContaining({ type: 'ROUND_DECIDED_WINNER', team: 1, tickets: 150 }),
					ROUND_DECIDED_LOSER: expect.objectContaining({ type: 'ROUND_DECIDED_LOSER', team: 2, tickets: 0 }),
				},
			})
		})

		it('includes ADMIN_ENDED_MATCH with rcon source when match is ended via RCON', async () => {
			const errors: Error[] = []
			const events = await collect(ROUND_ADMIN_CHAIN, errors)
			expect(errors).toHaveLength(0)
			const chains = events.filter((e) => e.type === 'ROUND_ENDED_CHAIN')
			expect(chains).toHaveLength(1)
			expect(chains[0]).toMatchObject({
				type: 'ROUND_ENDED_CHAIN',
				events: {
					ROUND_ENDED: expect.objectContaining({ type: 'ROUND_ENDED' }),
					ADMIN_ENDED_MATCH: expect.objectContaining({ source: { type: 'rcon' } }),
				},
			})
			expect(chains[0]).not.toHaveProperty('events.ROUND_DECIDED_WINNER')
		})

		it('includes ADMIN_ENDED_MATCH with player source when match is ended via in-game admin', async () => {
			const errors: Error[] = []
			const events = await collect(ROUND_ADMIN_PLAYER_CHAIN, errors)
			expect(errors).toHaveLength(0)
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ROUND_ENDED_CHAIN',
				events: {
					ADMIN_ENDED_MATCH: expect.objectContaining({
						source: {
							type: 'player',
							playerIds: expect.objectContaining({
								eos: '000249a430574933aefd9bbc9a8f2f37',
								steam: '76561198052229202',
							}),
						},
					}),
				},
			})
		})

		it('includes LAYER_CHANGED with player source when an admin runs AdminChangeLayer', async () => {
			const errors: Error[] = []
			const events = await collect([ADMIN_LAYER_CHANGED_PLAYER_CHAIN, NEXT_TICK_EVENT].join('\n'), errors)
			expect(errors).toHaveLength(0)
			const chains = events.filter((e) => e.type === 'ROUND_ENDED_CHAIN')
			expect(chains).toHaveLength(1)
			expect(chains[0]).toMatchObject({
				type: 'ROUND_ENDED_CHAIN',
				events: {
					LAYER_CHANGED: expect.objectContaining({
						layer: 'AlBasrah_AAS_v1 RGF+CombinedArms MEI+CombinedArms',
						source: {
							type: 'player',
							playerIds: expect.objectContaining({
								eos: '000249a430574933aefd9bbc9a8f2f37',
								steam: '76561198052229202',
							}),
						},
					}),
				},
			})
			expect(chains[0]).not.toHaveProperty('events.ADMIN_ENDED_MATCH')
		})

		it('handles a draw (team -1)', async () => {
			const errors: Error[] = []
			const events = await collect([ROUND_DRAW_CHAIN, NEXT_TICK_EVENT].join('\n'), errors)
			expect(errors).toHaveLength(0)
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'ROUND_ENDED_CHAIN',
				events: {
					ROUND_ENDED: expect.objectContaining({ type: 'ROUND_ENDED' }),
					ROUND_DECIDED_WINNER: expect.objectContaining({ type: 'ROUND_DECIDED_WINNER', team: -1, tickets: -1 }),
					ROUND_DECIDED_LOSER: expect.objectContaining({ type: 'ROUND_DECIDED_LOSER', team: -1, tickets: -1 }),
				},
			})
		})
	})

	describe('PLAYER_KICKED_CHAIN', () => {
		const KICKING =
			'[2026.09.28-14.07.28:997][157]LogOnlineGame: Display: Kicking player:  ykaz ; Reason = Kicked from the server: Asset Waste'
		const KICKED =
			'[2026.09.28-14.07.28:997][157]LogSquad: ADMIN COMMAND: Kicked player 5. [Online IDs= EOS: 00023e75db39437b99f27263e161b23e steam: 76561199128478826]  ykaz from RCON'

		it("pairs an admin's kick with its ADMIN COMMAND line", async () => {
			const errors: Error[] = []
			const events = await collect([KICKING, KICKED, NEXT_TICK_EVENT].join('\n'), errors)
			expect(errors).toEqual([])
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'PLAYER_KICKED_CHAIN',
				events: {
					KICKING_PLAYER: { reason: 'Kicked from the server: Asset Waste', playerIds: { username: 'ykaz' } },
					PLAYER_KICKED: { playerIds: { eos: '00023e75db39437b99f27263e161b23e' } },
				},
			})
		})

		it('keeps a kick no admin issued, which logs only the Kicking line', async () => {
			const errors: Error[] = []
			const events = await collect([KICKING, NEXT_TICK_EVENT].join('\n'), errors)
			expect(errors).toEqual([])
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({ type: 'PLAYER_KICKED_CHAIN', events: { KICKING_PLAYER: { playerIds: { username: 'ykaz' } } } })
			expect((events[0] as { events: object }).events).not.toHaveProperty('PLAYER_KICKED')
		})
	})

	describe('continuation lines', () => {
		it('includes non-log continuation lines in the raw field of the parsed event', async () => {
			const logWithContinuation = NEW_GAME + '\nsome unexpected continuation text'
			const events = await collect([logWithContinuation, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'NEW_GAME',
				raw: expect.stringContaining('some unexpected continuation text'),
			})
		})

		it('includes multiple continuation lines joined with newlines', async () => {
			const logWithContinuations = NEW_GAME + '\nfirst continuation\nsecond continuation'
			const events = await collect([logWithContinuations, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(1)
			expect(events[0]).toMatchObject({
				type: 'NEW_GAME',
				raw: expect.stringContaining('first continuation\nsecond continuation'),
			})
		})

		it('does not bleed continuation lines into the next event', async () => {
			const logWithContinuation = NEW_GAME + '\nsome continuation'
			const events = await collect([logWithContinuation, NEW_GAME, NEXT_TICK_EVENT].join('\n'))
			expect(events).toHaveLength(2)
			expect(events[0]).toMatchObject({ type: 'NEW_GAME', raw: expect.stringContaining('some continuation') })
			expect((events[1] as any).raw).not.toContain('some continuation')
		})
	})

	describe('mixed events', () => {
		it('yields non-chain events before and after a chain', async () => {
			const events = await collect([NEW_GAME, JOIN_CHAIN, NEW_GAME, NEXT_TICK_EVENT].join('\n'))
			expect(events.map((e) => e.type)).toEqual(['NEW_GAME', 'PLAYER_CONNECTED_CHAIN', 'NEW_GAME'])
		})

		it('yields two different chain types sequentially', async () => {
			const events = await collect([JOIN_CHAIN, ROUND_CHAIN, NEXT_TICK_EVENT].join('\n'))
			expect(events.map((e) => e.type)).toEqual(['PLAYER_CONNECTED_CHAIN', 'ROUND_ENDED_CHAIN'])
		})
	})

	describe('INGAME_VOTE_CHAIN', () => {
		it('parses the map stage of a vote with its choices', async () => {
			const events = await collect([INGAME_LAYER_VOTE, NEXT_TICK_EVENT].join('\n'))
			expect(events.find((e) => e.type === 'INGAME_VOTE_CHAIN')).toMatchObject({
				type: 'INGAME_VOTE_CHAIN',
				events: {
					INGAME_VOTE_STARTED: { container: 'Vote_NextLayer' },
					INGAME_VOTE_CHOICES: {
						choices: [
							'Fallujah_Skirmish_v2',
							'Mutaha_Skirmish_v1',
							'AlBasrah_Seed_v1',
							'BlackCoast_Seed_v1',
							'Chora_Skirmish_v1',
							'Manicouagan_Skirmish_v1',
						],
					},
				},
			})
		})

		it('parses the faction stage that follows it', async () => {
			const events = await collect([INGAME_FACTION_VOTE, NEXT_TICK_EVENT].join('\n'))
			expect(events.find((e) => e.type === 'INGAME_VOTE_CHAIN')).toMatchObject({
				type: 'INGAME_VOTE_CHAIN',
				events: {
					INGAME_VOTE_STARTED: { container: 'Vote_Faction_0' },
					INGAME_VOTE_CHOICES: { choices: ['BAF', 'MEI', 'VDV', 'TLF', 'PLAAGF', 'WPMC'] },
				},
			})
		})

		it('emits the vote even when the choices line is missing', async () => {
			const events = await collect([VOTE_CREATE_CONTAINER, NEXT_TICK_EVENT].join('\n'))
			expect(events.find((e) => e.type === 'INGAME_VOTE_CHAIN')).toMatchObject({
				type: 'INGAME_VOTE_CHAIN',
				events: { INGAME_VOTE_STARTED: { container: 'Vote_NextLayer' } },
			})
		})
	})
})

describe('LogEvents.PlayerWarnedMatcher', () => {
	it('parses a warn sent over RCON', () => {
		const [event, err] = matchLog(
			'[2026.09.28-08.47.08:785][475]LogSquad: ADMIN COMMAND: Remote admin has warned player Lt. mech1312. Message was "you did a bad thing" from RCON',
			[SM.LogEvents.PlayerWarnedMatcher],
		)
		expect(err).toBeNull()
		expect(event).toMatchObject({
			type: 'PLAYER_WARNED',
			chainID: 475,
			reason: 'you did a bad thing',
			playerIds: expect.objectContaining({ username: 'Lt. mech1312' }),
			source: { type: 'rcon' },
		})
	})

	it('parses a multiline warn message', () => {
		const [event, err] = matchLog(
			'[2026.09.29-09.21.10:580][920]LogSquad: ADMIN COMMAND: Remote admin has warned player [TT] Randy Newman. Message was "Next Layer:\nAlBasrah_RAAS_v1\nPLANMC Motor vs GFI Air (you)" from RCON',
			[SM.LogEvents.PlayerWarnedMatcher],
		)
		expect(err).toBeNull()
		expect(event).toMatchObject({
			type: 'PLAYER_WARNED',
			reason: 'Next Layer:\nAlBasrah_RAAS_v1\nPLANMC Motor vs GFI Air (you)',
			playerIds: expect.objectContaining({ username: '[TT] Randy Newman' }),
		})
	})
})

describe('PlayerIds.getTag', () => {
	it('is the part of the name ahead of the tagless name', () => {
		expect(SM.PlayerIds.getTag({ username: '[TT] Pete', usernameNoTag: 'Pete' })).toBe('[TT]')
	})

	it('is undefined for an untagged name, or when the tagless name is unknown or stale', () => {
		expect(SM.PlayerIds.getTag({ username: 'Pete', usernameNoTag: 'Pete' })).toBeUndefined()
		expect(SM.PlayerIds.getTag({ username: '[TT] Pete' })).toBeUndefined()
		expect(SM.PlayerIds.getTag({ username: '[TT] Bob', usernameNoTag: 'Pete' })).toBeUndefined()
	})
})

describe('PlayerIds.findByUsernameLoose', () => {
	const player = (eos: string, username: string) => ({ ids: { eos, username } })

	it('matches when the roster name contains the target (tag/whitespace tolerant)', () => {
		const players = [player('a', '『LiQ』  HoneyBooBoo rides again'), player('b', 'Hopeless')]
		expect(SM.PlayerIds.findByUsernameLoose(players, (p) => p.ids, 'HoneyBooBoo rides again')).toBe(players[0])
	})

	it('matches in reverse when the log name carries a tag the roster name lacks', () => {
		const players = [player('a', 'HoneyBooBoo rides again'), player('b', 'Hopeless')]
		expect(SM.PlayerIds.findByUsernameLoose(players, (p) => p.ids, '[LiQ] HoneyBooBoo rides again')).toBe(players[0])
	})

	it('returns undefined when the match is ambiguous', () => {
		const players = [player('a', 'AAA alpha'), player('b', 'beta AAA')]
		expect(SM.PlayerIds.findByUsernameLoose(players, (p) => p.ids, 'AAA')).toBeUndefined()
	})

	// names lifted from the log corpus; these resolve via the tag-prefix pass, not by discarding the non-ascii
	it('matches a log name whose tag is non-ascii', () => {
		const players = [player('a', 'Ewan'), player('b', 'Hopeless')]
		expect(SM.PlayerIds.findByUsernameLoose(players, (p) => p.ids, 'Ω Ewan')).toBe(players[0])
	})

	it('does not resolve a non-latin name to an arbitrary player', () => {
		const players = [player('a', 'Bob'), player('b', 'Hopeless')]
		expect(SM.PlayerIds.findByUsernameLoose(players, (p) => p.ids, 'Пётр')).toBeUndefined()
	})

	it('resolves a fully non-latin name to its own roster entry', () => {
		const players = [player('a', 'кирикwise d(^. .^)'), player('b', 'Bob')]
		expect(SM.PlayerIds.findByUsernameLoose(players, (p) => p.ids, '✘✘✘✘✘✘✘ кирикwise d(^. .^)')).toBe(players[0])
	})
})

describe('PlayerIds.findByDisplayName', () => {
	const player = (eos: string, username: string, usernameNoTag?: string) => ({ ids: { eos, username, usernameNoTag } })
	const find = (players: ReturnType<typeof player>[], name: string) => SM.PlayerIds.findByDisplayName(players, (p) => p.ids, name)

	// echoes from production warn acknowledgements, where one player's echoed name drifted within a session
	it('ignores a doubled space after the tag', () => {
		const players = [player('a', '[TT] Soldierklint', 'Soldierklint'), player('b', 'тт Arrow2', 'Arrow2')]
		expect(find(players, '[TT]  Soldierklint')).toBe(players[0])
		expect(find(players, 'тт  Arrow2')).toBe(players[1])
		expect(find(players, 'EnR |  aidanhoff')).toBeUndefined()
	})

	it('matches an echo that dropped the tag the roster carries, with or without the tagless name', () => {
		const players = [player('a', '[TT] ninny', 'ninny'), player('b', '[TT] grey275')]
		expect(find(players, 'ninny')).toBe(players[0])
		expect(find(players, 'grey275')).toBe(players[1])
	})

	it('matches an echo carrying a tag the roster lacks', () => {
		const players = [player('a', 'Arrow2', 'Arrow2'), player('b', 'Witten')]
		expect(find(players, 'тт Arrow2')).toBe(players[0])
	})

	it('prefers the player whose name is the echo over one whose name contains it', () => {
		const players = [player('a', 'Dust', 'Dust'), player('b', 'Dusty', 'Dusty'), player('c', 'Big Dust', 'Big Dust')]
		expect(find(players, 'Dust')).toBe(players[0])
	})

	it('resolves to nothing when two players share the name', () => {
		expect(find([player('a', 'Timmy', 'Timmy'), player('b', 'Timmy', 'Timmy')], 'Timmy')).toBeUndefined()
		expect(find([player('a', '[A] Timmy', 'Timmy'), player('b', '[B] Timmy', 'Timmy')], 'Timmy')).toBeUndefined()
	})

	it('does not match a part of a word', () => {
		expect(find([player('a', 'Dusty', 'Dusty')], 'Dust')).toBeUndefined()
	})
})

describe('PlayerIds.match', () => {
	it('matches two records that share a hard id', () => {
		expect(SM.PlayerIds.match({ eos: 'a', username: 'Quincy' }, { eos: 'a', username: 'Someone Else' })).toBe(true)
	})

	it('matches on username substring when neither side has a hard id', () => {
		expect(SM.PlayerIds.match({ username: 'Quincy' }, { usernameNoTag: '『tag』 Quincy' }, { inexact: true })).toBe(true)
	})

	it('rejects a name-only comparison at compile time unless it opts in to inexact matching', () => {
		// @ts-expect-error a query carrying no hard id is not a Ref
		expect(SM.PlayerIds.match({ username: 'Quincy' }, { username: 'Quincy' })).toBe(false)
		// @ts-expect-error same, via the usernameNoTag substring path
		expect(SM.PlayerIds.match({ username: 'Quincy' }, { usernameNoTag: '『tag』 Quincy' })).toBe(false)
	})

	// prod: player "Quincy" (00021f...) was resolved to a distinct impostor "REAL Quincy" (000275...) every
	// roster poll because "REAL Quincy".includes("Quincy"), producing a storm of spurious promote/team-change events.
	it('does not collapse two players with differing hard ids just because one name is a substring of the other', () => {
		const quincy = { eos: '00021f', username: 'Quincy' }
		const impostor = { eos: '000275', username: 'REAL Quincy', usernameNoTag: 'REAL Quincy' }
		expect(SM.PlayerIds.match(quincy, impostor, { inexact: true })).toBe(false)
		expect(SM.PlayerIds.match(impostor, quincy, { inexact: true })).toBe(false)
	})

	// prod: four distinct players named exactly "Dan"; the roster diff paired the wrong two every poll and
	// re-emitted PLAYER_CHANGED_TEAM (always to the same team) once per poll, forever.
	it('does not collapse two players with differing hard ids that share an identical username', () => {
		const dan = { eos: '00026b', username: 'Dan' }
		const otherDan = { eos: '00029a', username: 'Dan' }
		expect(SM.PlayerIds.match(dan, otherDan)).toBe(false)
		expect(SM.PlayerIds.match(dan, otherDan, { inexact: true })).toBe(false)
	})
})

describe('PlayerIds.find', () => {
	const player = (ids: SM.PlayerIds.Type) => ({ ids })

	it('resolves by hard id regardless of name collisions', () => {
		const players = [player({ eos: 'x', username: 'Dan' }), player({ eos: 'y', username: 'Dan' })]
		expect(SM.PlayerIds.find(players, (p) => p.ids, { eos: 'y', username: 'Dan' })).toBe(players[1])
	})

	it('does not resolve a name-only query without inexact', () => {
		const players = [player({ eos: 'x', username: 'Solo' })]
		// @ts-expect-error the compiler refuses the lookup outright; it would silently resolve to nothing
		expect(SM.PlayerIds.find(players, (p) => p.ids, { username: 'Solo' })).toBeUndefined()
		expect(SM.PlayerIds.find(players, (p) => p.ids, { username: 'Solo' }, { inexact: true })).toBe(players[0])
	})

	it('refuses an ambiguous inexact match rather than taking the first', () => {
		const players = [player({ eos: 'x', username: 'Dan' }), player({ eos: 'y', username: 'Dan' })]
		expect(SM.PlayerIds.find(players, (p) => p.ids, { username: 'Dan' }, { inexact: true })).toBeUndefined()
	})
})

describe('toRecentPlayer', () => {
	// A player persisted before adminGroups existed reaches the reducer with the field simply absent (the schema
	// leaves it optional). Spreading that threw "adminGroups is not iterable" and took the whole chat feed down on
	// any RESET replaying such an event.
	it('accepts a player persisted before adminGroups existed', () => {
		const legacy = {
			ids: { eos: 'e1', playerController: 'ctrl', username: 'legacy' },
			isAdmin: true,
			role: 'Rifleman_01',
		} as unknown as SM.RecentPlayer

		const recent = SM.toRecentPlayer(legacy)
		expect(recent.adminGroups).toEqual([])
		expect(recent.isAdmin).toBe(true)
	})

	// recordRecentPlayer skips the write when the poll reported nothing new, which it decides by reference. That only
	// works while toRecentPlayer hands the same objects back rather than copying them.
	it('keeps the fields it carries over by reference, so an unchanged player compares equal', () => {
		const player = {
			ids: { eos: 'e1', playerController: 'c', username: 'u' },
			isAdmin: true,
			adminGroups: ['Admins'],
		} satisfies SM.RecentPlayer
		expect(SM.recentPlayerUnchanged(SM.toRecentPlayer(player), SM.toRecentPlayer(player))).toBe(true)
		expect(SM.recentPlayerUnchanged(SM.toRecentPlayer(player), SM.toRecentPlayer({ ...player, isAdmin: false }))).toBe(false)
	})
})

// Real engine-tick groups from the log archive, generated by src/scripts/scan-chain-straddles.ts and weighted
// towards ticks where a chain shares its chainID with something else.
type ChainTickFixture = { reason: string; file: string; line: number; chainId: string; lines: string[] }
const CHAIN_TICKS: ChainTickFixture[] = JSON.parse(
	fs.readFileSync(path.join(import.meta.dirname, '../../test/fixtures/log-chain-ticks.json'), 'utf8'),
)

const LOG_START = /^\[[0-9.:-]+]\[[ 0-9]*]/
// a log entry is a start line plus its continuation lines, which is what the parser feeds to matchLog
function toEntries(lines: string[]): string[] {
	const entries: string[] = []
	for (const line of lines) {
		if (LOG_START.test(line) || entries.length === 0) entries.push(line)
		else entries[entries.length - 1] += '\n' + line
	}
	return entries
}

function countTypes(types: string[]): Record<string, number> {
	const counts: Record<string, number> = {}
	for (const type of types) counts[type] = (counts[type] ?? 0) + 1
	return counts
}

function emittedTypes(events: (SM.LogEvents.AnyChainEvent | SM.LogEvents.NonChainEvent)[]): string[] {
	return events.flatMap((event) => ('events' in event ? Object.keys(event.events) : [event.type]))
}

// A tick is normally closed by a line from the next one. On a quiet server that line can be a long time coming,
// and until it does the app cannot see what just happened -- long enough for a roll to complete around a connect
// that the post-roll roster should have absorbed. idleFlushMs bounds that wait.
describe('LogEvents.parseLogStream idle flush', () => {
	function controllableChunks() {
		const queued: string[] = []
		let ended = false
		let notify: (() => void) | null = null
		const wake = () => {
			notify?.()
			notify = null
		}
		async function* gen(): AsyncGenerator<string> {
			for (;;) {
				if (queued.length === 0) {
					if (ended) return
					await new Promise<void>((resolve) => (notify = resolve))
					continue
				}
				yield queued.shift()!
			}
		}
		return {
			stream: gen(),
			push(chunk: string) {
				queued.push(chunk)
				wake()
			},
			end() {
				ended = true
				wake()
			},
		}
	}

	it('closes a quiet tick rather than holding it until the next one', async () => {
		const src = controllableChunks()
		const errors: Error[] = []
		const parsed = SM.LogEvents.parseLogStream(src.stream, errors, { idleFlushMs: 20 })
		const next = parsed.next()
		src.push(JOIN_CHAIN + '\n')

		const event = (await next).value
		expect(event && 'events' in event ? event.type : event?.type).toBe('PLAYER_CONNECTED_CHAIN')
		expect(errors).toEqual([])
		src.end()
		await parsed.return(undefined)
	})

	it('keeps waiting when the tick is still missing a required chain member', async () => {
		const src = controllableChunks()
		const errors: Error[] = []
		const parsed = SM.LogEvents.parseLogStream(src.stream, errors, { idleFlushMs: 20 })
		const next = parsed.next()
		// the delivery split the join chain: closing on what arrived would drop it entirely (partitionTick
		// discards a chain missing a required member)
		src.push(PLAYER_CONNECTED + '\n')
		const held = await Promise.race([next, new Promise((resolve) => setTimeout(() => resolve('held'), 100))])
		expect(held).toBe('held')

		src.push(PLAYER_JOIN_SUCCEEDED + '\n')
		const event = (await next).value
		expect(event && 'events' in event ? event.type : event?.type).toBe('PLAYER_CONNECTED_CHAIN')
		expect(errors).toEqual([])
		src.end()
		await parsed.return(undefined)
	})
})

describe('LogEvents.parse conservation', () => {
	it('has fixture coverage of the ticks that used to lose events', () => {
		expect(CHAIN_TICKS.length).toBeGreaterThan(20)
		expect(CHAIN_TICKS.some((t) => t.reason === 'consumed-event-shares-tick')).toBe(true)
		expect(CHAIN_TICKS.some((t) => t.reason === 'two-instances-one-tick')).toBe(true)
		expect(CHAIN_TICKS.some((t) => t.lines.some((l) => l.includes('Yehorivka_RAAS_v1 up for play')))).toBe(true)
	})

	// only a chain that fails validation may withhold events, and only its own members
	const CHAIN_MEMBER_TYPES = new Set([
		'PLAYER_CONNECTED',
		'PLAYER_JOIN_SUCCEEDED',
		'PLAYER_ADDED_TO_TEAM',
		'ROUND_ENDED',
		'ROUND_DECIDED_WINNER',
		'ROUND_DECIDED_LOSER',
		'ADMIN_ENDED_MATCH',
		'LAYER_CHANGED',
		'KICKING_PLAYER',
		'PLAYER_KICKED',
	])

	// the invariant partitionTick exists to hold: a recognized entry is never silently discarded
	it.each(CHAIN_TICKS.map((tick, i) => [i, tick] as const))('accounts for every recognized entry in tick %i', async (_i, tick) => {
		// a line on a different chainID flushes the fixture's tick; it stays buffered and is not emitted
		const sentinel = '[2026.01.01-00.00.00:000][9999]LogFlush: sentinel'
		const expected = countTypes(toEntries(tick.lines).flatMap((entry) => matchLog(entry, SM.LogEvents.EventMatchers)[0]?.type ?? []))

		const errors: Error[] = []
		const emitted = countTypes(emittedTypes(await collect([...tick.lines, sentinel].join('\n'), errors)))

		for (const [type, count] of Object.entries(emitted)) {
			expect({ type, count }).toEqual({ type, count: Math.min(count, expected[type] ?? 0) })
		}
		const withheld = Object.entries(expected).filter(([type, count]) => (emitted[type] ?? 0) < count)
		expect(withheld.filter(([type]) => !CHAIN_MEMBER_TYPES.has(type))).toEqual([])
		if (withheld.length > 0) expect(errors.length).toBeGreaterThan(0)
		else expect(errors).toEqual([])
	})
})

describe('LogEvents.EventMatcherIndex', () => {
	const strip = (res: readonly [unknown, Error | null]) => [res[0], res[1]?.message ?? null]

	it('matches every entry exactly as the full matcher list does', () => {
		const entries = CHAIN_TICKS.flatMap((tick) => toEntries(tick.lines))
		entries.push(
			'[2026.01.01-00.00.00:000][  1]LogEOS_Net: a category the index has no list for',
			'[2026.01.01-00.00.00:000][  1]LogD3D11: digits in the category',
			'not an entry at all',
			'[2026.01.01-00.00.00:000][  1]LogSquad: Vote Possible choices: a\nb\nc',
		)
		expect(entries.length).toBeGreaterThan(500)
		for (const entry of entries) {
			expect(strip(matchLogIndexed(entry, SM.LogEvents.EventMatcherIndex))).toEqual(strip(matchLog(entry, SM.LogEvents.EventMatchers)))
		}
	})

	it('reads a category off every matcher that names one', () => {
		const indexed = new Set([...SM.LogEvents.EventMatcherIndex.byCategory.values()].flat())
		expect(SM.LogEvents.EventMatcherIndex.uncategorized.map((m) => m.event.type)).toEqual(['UNKNOWN'])
		expect(indexed.size).toBe(SM.LogEvents.EventMatchers.length)
	})
})

describe('LogEvents.parseTimestamp', () => {
	const viaDateFns = (raw: string) => dateFns.parse(raw + 'Z', 'yyyy.MM.dd-HH.mm.ss:SSSX', new Date()).getTime()

	it('reads every timestamp the way dateFns does, including ones out of range', () => {
		const raws = CHAIN_TICKS.flatMap((tick) => tick.lines.flatMap((line) => /^\[([0-9.:-]+)]/.exec(line)?.[1] ?? []))
		raws.push(
			'2024.02.29-23.59.59:999',
			'2023.02.29-00.00.00:000',
			'2026.13.01-00.00.00:000',
			'2026.01.01-24.00.00:000',
			'2026.01.01-00.60.00:000',
			'0050.01.01-00.00.00:000',
			'2026.1.01-00.00.00:000',
			'2026.01.01-00.00.00',
			'',
		)
		for (const raw of raws) expect([raw, SM.LogEvents.parseTimestamp(raw)]).toEqual([raw, viaDateFns(raw)])
	})
})

describe('AdminList.getPlayerGroups', () => {
	// admin lists key a player under either id, and a player can hold groups under both
	const list = {
		groups: new Map([
			['Admins', new Set(['cheat'])],
			['Whitelist', new Set(['reserve'])],
		]),
		steam: { players: new Map([['76561198000000001', new Set(['Admins', 'Whitelist'])]]), admins: new Set(['76561198000000001']) },
		eos: { players: new Map([['0002abc', new Set(['Moderator'])]]), admins: new Set<string>() },
	} as unknown as SM.AdminList

	it('returns the groups the player holds under either id', () => {
		const groups = SM.AdminList.getPlayerGroups(list, { steam: '76561198000000001', eos: '0002abc' } as any)
		expect([...groups].sort()).toEqual(['Admins', 'Moderator', 'Whitelist'])
	})

	it('returns the groups held under only one of the two ids', () => {
		expect([...SM.AdminList.getPlayerGroups(list, { steam: '76561198000000001' } as any)].sort()).toEqual(['Admins', 'Whitelist'])
		expect([...SM.AdminList.getPlayerGroups(list, { eos: '0002abc' } as any)]).toEqual(['Moderator'])
	})

	it('is empty for a player on neither', () => {
		expect([...SM.AdminList.getPlayerGroups(list, { steam: '76561198000000009', eos: '0002zzz' } as any)]).toEqual([])
	})
})

describe('AdminList lookups across several lists', () => {
	const listA = {
		groups: new Map([['Admins', new Set(['cheat'])]]),
		steam: { players: new Map([['steam1', new Set(['Admins'])]]), admins: new Set(['steam1']) },
		eos: { players: new Map(), admins: new Set<string>() },
	} as unknown as SM.AdminList
	const listB = {
		groups: new Map([
			['Whitelist', new Set(['reserve'])],
			['Admins', new Set(['balance'])],
		]),
		steam: {
			players: new Map([
				['steam1', new Set(['Whitelist', 'Admins'])],
				['steam2', new Set(['Whitelist'])],
			]),
			admins: new Set<string>(),
		},
		eos: { players: new Map([['eos1', new Set(['Moderator'])]]), admins: new Set<string>() },
	} as unknown as SM.AdminList
	const lists: SM.AdminLists = new Map([
		['a', listA],
		['b', listB],
	])

	it("unions a player's groups across every list, without duplicating", () => {
		expect(SM.AdminList.collectPlayerGroups(lists, { steam: 'steam1', eos: 'eos1' } as any).sort()).toEqual([
			'Admins',
			'Moderator',
			'Whitelist',
		])
	})

	it('appends into the array it is given', () => {
		const out: string[] = ['Existing']
		expect(SM.AdminList.collectPlayerGroups(lists, { steam: 'steam2' } as any, out)).toBe(out)
		expect(out).toEqual(['Existing', 'Whitelist'])
	})

	// one list may mark a player an admin without the other doing so; no list can un-admin another's
	it('is an admin if any list says so', () => {
		expect(SM.AdminList.isAdminInAny(lists, { steam: 'steam1' } as any)).toBe(true)
		expect(SM.AdminList.isAdminInAny(lists, { steam: 'steam2' } as any)).toBe(false)
		expect(SM.AdminList.isAdminInAny(new Map([['b', listB]]), { steam: 'steam1' } as any)).toBe(false)
	})

	it('collects every group name any list defines', () => {
		expect([...SM.AdminList.collectGroupNames(lists)].sort()).toEqual(['Admins', 'Whitelist'])
	})

	it('is empty for a player on none of them', () => {
		expect(SM.AdminList.collectPlayerGroups(lists, { steam: 'nobody' } as any)).toEqual([])
		expect(SM.AdminList.isAdminInAny(lists, { steam: 'nobody' } as any)).toBe(false)
	})

	// the question the details window asks: not which lists define a group, but which put this player in it
	it('names every list that assigned a group, not just the first', () => {
		expect(SM.AdminList.collectPlayerGroupSources(lists, { steam: 'steam1', eos: 'eos1' } as any)).toEqual([
			{ group: 'Admins', lists: ['a', 'b'] },
			{ group: 'Moderator', lists: ['b'] },
			{ group: 'Whitelist', lists: ['b'] },
		])
	})

	it('reports a group held in one list alone against that list', () => {
		expect(SM.AdminList.collectPlayerGroupSources(lists, { steam: 'steam2' } as any)).toEqual([{ group: 'Whitelist', lists: ['b'] }])
	})

	it('has no sources for a player on none of them', () => {
		expect(SM.AdminList.collectPlayerGroupSources(lists, { steam: 'nobody' } as any)).toEqual([])
	})
})
