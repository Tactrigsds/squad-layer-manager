import * as L from '@/models/layer.models'

import * as Fmt from './format'

// The emulated squad server's world: one mutable model that both protocol frontends render
// from, so RCON responses, chat-stream packets and log lines can never disagree with each
// other. High-level actions (join, chat, endMatch, ...) mutate state and emit on the sinks;
// handleCommand implements the RCON command surface over the same state.

export type WorldSinks = {
	chatPacket: (body: string) => void
	logLine: (line: string) => void
	// AdminChangeLayer travels asynchronously on a real server; the facade schedules the
	// endMatch/startNewGame transition when this fires
	layerChangeRequested?: (layer: Fmt.LayerLike) => void
	// the server ended the match of its own accord (AdminEndMatch): it drops into WaitingPostMatch and brings the
	// next world up a while later, which the facade schedules. endMatch only writes the round-end lines, so the
	// callers that sequence their own travel (the layer change above, the test harness) do not fire this.
	matchEnded?: () => void
	// a player said something. Reported separately from the chat packet it produces, because "who typed what"
	// is a different thing to observe than the wire traffic carrying it
}

export type WorldOptions = {
	serverName?: string
	maxPlayers?: number
	// injectable for deterministic scenarios
	now?: () => Date
	// disambiguates fabricated player ids across instances (see makePlayer); the sandbox passes the server id so
	// concurrent emulated servers do not collide on the shared players table
	idSalt?: string
	currentLayer?: Fmt.LayerLike
	nextLayer?: Fmt.LayerLike | null
	// when set, AdminSetNextLayer/AdminChangeLayer reject layers outside this list (for testing
	// error paths). Default: accept any layer, since the app generates from the full layer db.
	knownLayers?: string[]
}

export type EmuPlayer = Fmt.PlayerLike

const STARTING_TICKETS = 300

const DEFAULT_CURRENT: Fmt.LayerLike = {
	level: 'Harju',
	layer: 'Harju_RAAS_v1',
	factions: 'RGF+Mechanized PLA+AirAssault',
	mapDir: '/Harju/Maps/Gameplay_Layers',
}

const COMMAND_USAGE: Record<string, string> = {
	AdminWarn: 'NameOrEOSId',
	AdminKick: 'NameOrSteamId',
	AdminBan: 'NameOrSteamId',
	AdminBroadcast: 'Message',
	AdminSetNextLayer: 'LayerName Faction1+Type Faction2+Type',
	AdminChangeLayer: 'LayerName Faction1+Type Faction2+Type',
	AdminForceTeamChange: 'NameOrSteamId',
	AdminRemovePlayerFromSquad: 'PlayerName',
	AdminDemoteCommander: 'PlayerName',
	AdminDisbandSquad: 'TeamNumber = [1|2]',
	AdminRenameSquad: 'TeamNumber = [1|2]',
}

const COMMAND_INFO: Record<string, string> = {
	AdminWarn: '\nAdminWarn "<NameOrEOSId>" <WarnReason>\n\n         Warns a player from the server for being abusive.\n',
	AdminRenameSquad: '\nAdminRenameSquad <TeamNumber = [1|2]> <SquadIndex>\n\n         Renames the specified Squad\n',
	AdminChangeLayer:
		'\nAdminChangeLayer <LayerName Faction1+Type Faction2+Type>\n\n         Change the layer and travel to it immediately\n',
	AdminSetNextLayer: '\nAdminSetNextLayer <LayerName Faction1+Type Faction2+Type>\n\n         Set the next layer\n',
}

let nextControllerId = 2147400000
let nextIpOctet = 1

// Ids are derived from the name rather than drawn at random, so Player1 is the same player every time the
// emulator starts. That is what lets anything be written about a player before they connect -- an Admins.cfg
// listing them, a scenario naming their id -- and it makes a match history that outlives a restart line up.
function seedFrom(name: string): () => number {
	let state = 0x811c9dc5
	for (let i = 0; i < name.length; i++) {
		state = Math.imul(state ^ name.charCodeAt(i), 0x01000193) >>> 0
	}
	return () => {
		state ^= state << 13
		state >>>= 0
		state ^= state >> 17
		state ^= state << 5
		state >>>= 0
		return state
	}
}

// A salt disambiguates the derivation so two emulator instances that both connect "Player1" mint different ids:
// their fabricated players would otherwise collide on the shared `players` table, which is keyed by eos id, not
// server. Within one instance (one salt) the ids stay stable, so the name-is-the-player property still holds.
function saltedSeed(kind: string, name: string, salt?: string): () => number {
	return seedFrom(salt ? `${salt}\0${kind}:${name}` : `${kind}:${name}`)
}

// 17 digits, as steam ids are, in the range the emulator drew from before
export function steamIdForName(name: string, salt?: string): string {
	const next = saltedSeed('steam', name, salt)
	let digits = String(1 + (next() % 9))
	while (digits.length < 10) digits += String(next() % 10)
	return `7656119${digits}`
}

// 32 hex characters, the leading `0002` an eos id carries
export function eosIdForName(name: string, salt?: string): string {
	const next = saltedSeed('eos', name, salt)
	let hex = ''
	while (hex.length < 28) hex += (next() % 16).toString(16)
	return `0002${hex}`
}

export function makePlayer(opts: Partial<EmuPlayer> & { name: string }, salt?: string): EmuPlayer {
	return {
		// keyed on an explicit steam id where there is one: an account has one of each, so two names given the same
		// steam id are the same player and must not come out as two eos ids
		eos: opts.eos ?? eosIdForName(opts.steam ?? opts.name, salt),
		steam: opts.steam ?? steamIdForName(opts.name, salt),
		name: opts.name,
		teamId: opts.teamId ?? null,
		squadId: opts.squadId ?? null,
		isLeader: opts.isLeader ?? false,
		role: opts.role ?? 'USA_Rifleman_01',
		partyId: opts.partyId ?? null,
		vehicle: opts.vehicle ?? null,
		controllerId: opts.controllerId ?? `BP_PlayerController_C_${nextControllerId++}`,
		ip: opts.ip ?? `198.51.100.${((nextIpOctet++ - 1) % 254) + 1}`,
		port: opts.port ?? 50000 + Math.floor(Math.random() * 10000),
	}
}

export type EmuSquad = {
	teamId: number
	squadId: number
	name: string
	locked: boolean
	creator: EmuPlayer
}

export class World {
	serverName: string
	maxPlayers: number
	// salt for fabricated player ids, so concurrent instances don't collide (see makePlayer); undefined = unsalted
	idSalt: string | undefined
	teams: Fmt.TeamLike[] = []
	// team 1's then team 2's, as ListSquads prints them. A death costs the victim's team one.
	tickets: [number, number] = [STARTING_TICKETS, STARTING_TICKETS]
	currentLayer: Fmt.LayerLike
	nextLayer: Fmt.LayerLike | null
	knownLayers: Set<string> | null
	players = new Map<string, EmuPlayer>()
	disconnected: EmuPlayer[] = []
	squads: EmuSquad[] = []
	matchStartedAt: Date | null = null
	publicQueue = 0
	publicQueueLimit = 25
	// eos ids AdminKick refuses, as the real server refuses Squad's developers
	unkickable = new Set<string>()
	fogOfWar: 'on' | 'off' = 'on'
	// A roll reassigns players to the other team index. This is what SLM's team model assumes: it
	// norms team ids to sides A/B keyed on the match ordinal's parity, so a player's side is only
	// stable across matches if their raw team flips with it. Teamswaps queued for the next map
	// depend on it -- without the swap the app finds them already on the side they asked for.
	swapTeamsOnRoll = true
	// A roll travels everyone at once and the server sorts them onto their new teams over the next
	// few seconds: the first ListPlayers across the boundary reports most of them team-less ("N/A")
	// and the next one has them placed. Anything held across a roll has to survive that gap, so it is
	// modelled here rather than assumed away. The first-listed player stays placed, as on a real
	// server -- a snapshot with nobody on a team at all is purely transitional, and the app waits for
	// the next poll rather than adopting it as the new match's roster.
	sortTeamsLateOnRoll = true

	// eos id -> the team the roll is about to place them on, applied on the poll after the boundary
	#pendingRollSort: Map<string, number> | null = null

	#sinks: WorldSinks
	#now: () => Date
	#chainId = 100

	constructor(sinks: WorldSinks, opts: WorldOptions = {}) {
		this.#sinks = sinks
		this.#now = opts.now ?? (() => new Date())
		this.serverName = opts.serverName ?? 'SLM Emulated Squad Server'
		this.maxPlayers = opts.maxPlayers ?? 100
		this.idSalt = opts.idSalt
		this.currentLayer = opts.currentLayer ?? { ...DEFAULT_CURRENT }
		this.nextLayer =
			opts.nextLayer !== undefined
				? opts.nextLayer
				: {
						level: 'Sumari Bala',
						layer: 'Sumari_Seed_v1',
						factions: 'RGF VDV',
						mapDir: '/Game/Maps/Sumari/Gameplay_Layers',
					}
		this.knownLayers = opts.knownLayers ? new Set(opts.knownLayers) : null
		this.#resolveTeams()
	}

	// the two teams are whatever the current layer's factions are. The names come from the app's own
	// faction data, so a squad created here names a faction the app can actually resolve.
	#resolveTeams() {
		const [t1, t2] = this.currentLayer.factions.split(/\s+/)
		this.teams = [1, 2].map((id) => {
			const token = id === 1 ? t1 : t2
			const [factionId, unit] = (token ?? '').split('+')
			const configs = Object.values(L.StaticFactionunitConfigs).filter((c) => c.factionID === factionId)
			const config =
				configs.find((c) => (unit ? c.unitObjectName.endsWith(unit) : c.unitObjectName.includes('CombinedArms'))) ?? configs[0]
			return {
				id,
				name: config?.displayName ?? `Team ${id}`,
				factionName: config?.factionName ?? `Team ${id}`,
			}
		})
	}

	// each logical action gets one chainID, like a real server frame
	#log(...lines: string[]) {
		const header = Fmt.logHeader(this.#now(), (this.#chainId = (this.#chainId + 1) % 1000))
		for (const line of lines) this.#sinks.logLine(`${header}${line}`)
	}

	#chat(body: string) {
		this.#sinks.chatPacket(body)
	}

	playerList(): EmuPlayer[] {
		return [...this.players.values()]
	}

	playerIdOf(p: EmuPlayer): number {
		return this.playerList().indexOf(p)
	}

	findPlayer(nameOrEosId: string): EmuPlayer | null {
		const q = nameOrEosId.trim()
		for (const p of this.players.values()) {
			if (p.eos === q || p.name.trim() === q) return p
		}
		return null
	}

	findSquad(teamId: number, squadId: number): EmuSquad | null {
		return this.squads.find((s) => s.teamId === teamId && s.squadId === squadId) ?? null
	}

	// ---------- high-level actions (the scenario-driving API) ----------

	connectPlayer(p: EmuPlayer): EmuPlayer {
		if (p.teamId === null) {
			const count = (id: number) => this.playerList().filter((x) => x.teamId === id).length
			p.teamId = count(1) <= count(2) ? 1 : 2
		}
		this.players.set(p.eos, p)
		// one chainID for the whole join chain, like the real server frame
		this.#log(Fmt.logPlayerConnected(p, this.currentLayer), Fmt.logJoinSucceeded(p), Fmt.logAddedToTeam(p, p.teamId))
		return p
	}

	disconnectPlayer(p: EmuPlayer) {
		this.players.delete(p.eos)
		if (p.squadId !== null) this.#dropFromSquad(p)
		this.#recordDisconnected(p)
		this.#log(Fmt.logPlayerDisconnected(p))
	}

	// ListPlayers shows only the most recent RECENTLY_DISCONNECTED_SHOWN, so nothing older is kept
	#recordDisconnected(p: EmuPlayer) {
		this.disconnected.push(p)
		if (this.disconnected.length > Fmt.RECENTLY_DISCONNECTED_SHOWN) this.disconnected.shift()
	}

	chat(p: EmuPlayer, channel: Fmt.ChatChannel, message: string) {
		this.#chat(Fmt.chatMessage(channel, p, message))
	}

	createSquad(p: EmuPlayer, name: string): EmuSquad {
		// leaving the old one first, or it is left registered with nobody in it and consumers reading ListSquads
		// against ListPlayers see a squad that cannot exist
		if (p.squadId !== null) this.#dropFromSquad(p)
		const teamId = p.teamId ?? 1
		const squadId = Math.max(0, ...this.squads.filter((s) => s.teamId === teamId).map((s) => s.squadId)) + 1
		const squad: EmuSquad = { teamId, squadId, name, locked: false, creator: p }
		this.squads.push(squad)
		p.squadId = squadId
		p.isLeader = true
		// the game names the faction here, not the unit
		const factionName = this.teams.find((t) => t.id === teamId)!.factionName
		this.#chat(Fmt.squadCreatedBody(p, squadId, name, factionName))
		this.#log(`LogSquad: ${Fmt.squadCreatedBody(p, squadId, name, factionName)}`)
		return squad
	}

	// A squad belongs to a team, so crossing takes the player out of theirs, exactly as the server does when an
	// admin forces the change.
	setTeam(p: EmuPlayer, teamId: number) {
		if (p.teamId === teamId) return
		// before the move: a squad is found by the team its member is on, so reassigning first would leave the old
		// one registered with nobody in it -- a pair ListPlayers and ListSquads disagree about, which the app rejects
		this.#dropFromSquad(p)
		p.teamId = teamId
		this.#log(Fmt.logForcedTeamChange(p, this.playerIdOf(p)))
	}

	// another player joins an existing squad. The creator is already in it (createSquad puts them there).
	joinSquad(p: EmuPlayer, squad: EmuSquad): EmuPlayer {
		if (p.squadId !== null) this.#dropFromSquad(p)
		p.teamId = squad.teamId
		p.squadId = squad.squadId
		p.isLeader = false
		return p
	}

	leaveSquad(p: EmuPlayer) {
		this.#dropFromSquad(p)
	}

	squadMembers(squad: { teamId: number; squadId: number }): EmuPlayer[] {
		return this.playerList().filter((p) => p.teamId === squad.teamId && p.squadId === squad.squadId)
	}

	captureFlag(teamId: 1 | 2, flagName: string) {
		this.#log(`LogSquad: ${Fmt.flagCapturedBody(flagName, teamId)}`)
	}

	placeRadio(teamId: 1 | 2) {
		this.#log(Fmt.logRadioPlaced(teamId))
	}

	neutralizeFlag(teamId: 1 | 2, flagName: string) {
		this.#log(`LogSquad: ${Fmt.flagNeutralizedBody(flagName, teamId, teamId === 1 ? 2 : 1)}`)
	}

	possessAdminCam(p: EmuPlayer) {
		this.#chat(Fmt.possessedAdminCamBody(p))
	}

	unpossessAdminCam(p: EmuPlayer) {
		this.#chat(Fmt.unpossessedAdminCamBody(p))
	}

	woundPlayer(victim: EmuPlayer, attacker: EmuPlayer, weapon = 'BP_M4_M68') {
		this.#log(Fmt.logWound(victim, attacker, 60, weapon))
	}

	revivePlayer(revived: EmuPlayer, reviver: EmuPlayer) {
		this.#log(Fmt.logRevive(reviver, revived))
	}

	killPlayer(victim: EmuPlayer, attacker: EmuPlayer | null, weapon = 'BP_M4_M68') {
		if (victim.teamId === 1 || victim.teamId === 2) this.tickets[victim.teamId - 1] = Math.max(0, this.tickets[victim.teamId - 1] - 1)
		this.#log(Fmt.logDie(victim, attacker, 100, weapon))
	}

	// `unnamed`: the death line names no attacker, as it does once the attacker has left
	bleedOutPlayer(victim: EmuPlayer, attacker: EmuPlayer, weapon = 'BP_M4_M68', unnamed = false) {
		this.woundPlayer(victim, attacker, weapon)
		if (victim.teamId === 1 || victim.teamId === 2) this.tickets[victim.teamId - 1] = Math.max(0, this.tickets[victim.teamId - 1] - 1)
		this.#log(Fmt.logDie(victim, unnamed ? null : attacker, -300, `BP_Soldier_${victim.role}_C_${this.#nextInstanceId--}`))
	}

	// descending, as the engine hands them out
	#nextInstanceId = 2147400000

	// A vehicle taken from full health to destroyed in one hit, with its crew boarding first and bailing after, the
	// way a real destruction reads. The health line names the first crew member, as the game does for a crewed one.
	destroyVehicle(attacker: EmuPlayer, blueprint: string, crew: EmuPlayer[], weapon = 'BP_RPG7_Tandem_Heat_Proj2') {
		const actor = `${blueprint}_C_${this.#nextInstanceId--}`
		const causer = `${weapon}_C_${this.#nextInstanceId--}`
		if (crew.length > 0) this.#log(...crew.map((p, seat) => Fmt.logVehicleEntered(p, actor, seat)))
		this.#log(
			Fmt.logVehicleDamageApplied(actor, 1050, 'BP_HAT_DamageType_C'),
			Fmt.logVehicleHealth(crew[0]?.name.trim() ?? actor, 1050, causer, attacker, -50),
			...crew.map((p, seat) => Fmt.logVehicleExited(p, actor, seat)),
		)
	}

	// the vehicle of each blueprint that players board, with the pawn of each seat taken so far
	#boardedVehicles = new Map<string, { actor: string; pawns: Map<number, string> }>()
	// the pawn each boarded player is in
	#boardedPawns = new Map<EmuPlayer, string>()

	// A player gets into a seat of the vehicle of that blueprint. Seat 0 is the vehicle's own pawn, and any other
	// seat a turret pawn spawned after it. A player already aboard leaves their seat in the same tick, as a move
	// between seats reads in the real log.
	board(player: EmuPlayer, blueprint: string, seat: number) {
		let vehicle = this.#boardedVehicles.get(blueprint)
		if (!vehicle) {
			vehicle = { actor: `${blueprint}_C_${this.#nextInstanceId--}`, pawns: new Map() }
			this.#boardedVehicles.set(blueprint, vehicle)
		}
		let pawn = seat === 0 ? vehicle.actor : vehicle.pawns.get(seat)
		if (!pawn) {
			pawn = `${blueprint}_Turret_C_${this.#nextInstanceId--}`
			vehicle.pawns.set(seat, pawn)
		}
		const previous = this.#boardedPawns.get(player)
		this.#boardedPawns.set(player, pawn)
		this.#log(
			...(previous ? [Fmt.logVehicleExited(player, previous, seat)] : []),
			Fmt.logVehicleEntered(player, pawn, seat, `${blueprint}_C`),
		)
	}

	// false when the player is not in a vehicle
	getOut(player: EmuPlayer): boolean {
		const pawn = this.#boardedPawns.get(player)
		if (!pawn) return false
		this.#boardedPawns.delete(player)
		this.#log(Fmt.logVehicleExited(player, pawn, 0))
		return true
	}

	// the vehicle of each blueprint that damageVehicle is wearing down, until it is destroyed
	#damagedVehicles = new Map<string, { actor: string; health: number }>()

	// One hit on an empty vehicle of the blueprint, so successive calls wear the same vehicle down until it is
	// destroyed, after which the next call starts on a new one.
	damageVehicle(attacker: EmuPlayer, blueprint: string, damage: number, weapon = 'BP_RPG7_Tandem_Heat_Proj2') {
		let vehicle = this.#damagedVehicles.get(blueprint)
		if (!vehicle) {
			vehicle = { actor: `${blueprint}_C_${this.#nextInstanceId--}`, health: 1000 }
			this.#damagedVehicles.set(blueprint, vehicle)
		}
		vehicle.health -= damage
		if (vehicle.health <= 0) this.#damagedVehicles.delete(blueprint)
		const causer = `${weapon}_C_${this.#nextInstanceId--}`
		this.#log(
			Fmt.logVehicleDamageApplied(vehicle.actor, damage, 'BP_HAT_DamageType_C'),
			Fmt.logVehicleHealth(vehicle.actor, damage, causer, attacker, vehicle.health),
		)
		return vehicle.health
	}

	destroyDeployable(attacker: EmuPlayer, blueprint: string, weapon = 'BP_M67Frag') {
		const actor = `${blueprint}_C_${this.#nextInstanceId--}`
		const causer = `${weapon}_C_${this.#nextInstanceId--}`
		this.#log(
			Fmt.logDeployableDamageApplied(actor, 500, 'BP_Fragmentation_DamageType_C'),
			Fmt.logDeployableHealth(actor, 500, causer, attacker, 0),
		)
	}

	// an attack on a radio: `hits` hits of 50, then one taking it down to the minimum health radios stop at
	damageRadio(attacker: EmuPlayer, blueprint: string, hits = 1, weapon = 'BP_RPG7_Tandem_Heat_Proj2') {
		const actor = `${blueprint}_C_${this.#nextInstanceId--}`
		const causer = `${weapon}_C_${this.#nextInstanceId--}`
		const minHealth = 24
		let health = 300
		for (let i = 0; i < hits; i++) {
			if (health - 50 <= minHealth) break
			health -= 50
			this.#log(
				Fmt.logDeployableDamageApplied(actor, 5000, 'BP_HAT_DamageType_C'),
				Fmt.logDeployableHealth(actor, 50, causer, attacker, health),
			)
		}
		this.#log(
			Fmt.logDeployableDamageApplied(actor, 22600, 'BP_HAT_DamageType_C'),
			Fmt.logDeployableHealth(actor, 226, causer, attacker, minHealth),
		)
	}

	// a player spawning in, as they do at the start of a match and after each death
	restartPlayer(p: EmuPlayer) {
		this.#log(Fmt.logPlayerRestarted(p))
	}

	// lines no parser rule matches, which a real server writes far more of than events
	logUnparsed(...lines: string[]) {
		this.#log(...lines)
	}

	reportTickRate(rate: number) {
		this.#log(Fmt.logTickRate(rate))
	}

	endMatch(opts?: { winnerTeamId?: number; source?: string }) {
		const winner = this.teams.find((t) => t.id === (opts?.winnerTeamId ?? 1))!
		const loser = this.teams.find((t) => t.id !== winner.id)!
		this.tickets[loser.id - 1] = 0
		const lines = [
			Fmt.logRoundEnded(),
			Fmt.logRoundDecided('won', winner, winner.name, this.tickets[winner.id - 1], this.currentLayer),
			Fmt.logRoundDecided('lost', loser, loser.name, 0, this.currentLayer),
		]
		if (opts?.source) lines.push(Fmt.logMatchEnded(opts.source))
		this.#log(...lines)
	}

	// One stage of a vote: the map and gamemode first, then each team's faction. The first choice wins, so a
	// scenario knows what it is voting for. The map stage sets the next layer itself and writes no map-set line
	// doing it, which is the whole reason SLM cannot see the pick coming.
	startIngameVote(stage: 'layer' | 'faction', choices: string[]) {
		const container = stage === 'layer' ? 'Vote_NextLayer' : 'Vote_Faction_0'
		this.#log(...Fmt.logVoteStarted(container, choices))
		if (stage === 'layer' && choices[0]) this.nextLayer = this.#toLayerLike(choices[0])
	}

	// Replaces the next layer and writes no map-set line, as a real server sometimes does when it falls back on its own
	// rotation. `layerText` is the argument AdminSetNextLayer would take.
	replaceNextLayerUnlogged(layerText: string) {
		this.nextLayer = this.#toLayerLike(layerText)
	}

	// AdminSetNextLayer run from an in-game admin's console, which logs the admin as the command's source
	setNextLayerAsAdmin(admin: EmuPlayer, layerText: string) {
		this.nextLayer = this.#toLayerLike(layerText)
		this.#log(Fmt.logMapSet(layerText, Fmt.playerSource(admin)))
	}

	startNewGame(layer?: Fmt.LayerLike) {
		if (layer) this.nextLayer = layer
		const target = this.nextLayer ?? this.currentLayer

		// the real sequence: the server travels through a transition map, then brings up the destination.
		// The app watches for the transition to know a roll has begun and which layer it expects.
		this.#log(Fmt.logSeamlessTravel(target))
		this.#log(Fmt.logTransitionWorld())
		this.#log(Fmt.logStartLoadingDestination(target))

		this.currentLayer = target
		this.nextLayer = null
		// the new layer brings new factions, so the teams are new too
		this.#resolveTeams()
		this.tickets = [STARTING_TICKETS, STARTING_TICKETS]
		this.matchStartedAt = this.#now()
		for (const p of this.players.values()) {
			p.squadId = null
			p.isLeader = false
			if (this.swapTeamsOnRoll && p.teamId !== null) p.teamId = p.teamId === 1 ? 2 : 1
		}
		if (this.sortTeamsLateOnRoll) {
			const pending = new Map<string, number>()
			for (const p of this.playerList().slice(1)) {
				if (p.teamId === null) continue
				pending.set(p.eos, p.teamId)
				p.teamId = null
			}
			this.#pendingRollSort = pending.size > 0 ? pending : null
		}
		this.squads = []
		this.#log(Fmt.logNewGame(this.currentLayer))
	}

	#applyPendingRollSort() {
		if (!this.#pendingRollSort) return
		for (const [eos, teamId] of this.#pendingRollSort) {
			const p = this.players.get(eos)
			if (p && p.teamId === null) p.teamId = teamId
		}
		this.#pendingRollSort = null
	}

	#dropFromSquad(p: EmuPlayer) {
		const squad = p.squadId !== null && p.teamId !== null ? this.findSquad(p.teamId, p.squadId) : null
		const wasLeader = p.isLeader
		p.squadId = null
		p.isLeader = false
		if (!squad) return
		const remaining = this.squadMembers(squad)
		if (remaining.length === 0) {
			this.squads = this.squads.filter((s) => s !== squad)
			return
		}
		// the game hands the squad to someone still in it. A leaderless squad is a pair ListPlayers and ListSquads
		// disagree about, which the app rejects and refetches until it gives up on the server.
		if (wasLeader) remaining[0].isLeader = true
	}

	// ---------- RCON command surface ----------

	// returns the response body; empty string mirrors the real server's silence on unknown commands
	handleCommand(body: string): string {
		const [verb] = body.trim().split(/\s+/, 1)
		const rest = body.trim().slice(verb.length).trim()

		switch (verb) {
			case 'ShowServerInfo':
				return Fmt.showServerInfo({
					serverName: this.serverName,
					maxPlayers: this.maxPlayers,
					playerCount: this.players.size,
					publicQueue: this.publicQueue,
					publicQueueLimit: this.publicQueueLimit,
					gameMode: this.currentLayer.layer.split('_')[1] ?? 'RAAS',
					mapName: this.currentLayer.layer,
					playTimeSec: Math.max(
						0,
						Math.floor((this.#now().getTime() - (this.matchStartedAt?.getTime() ?? this.#now().getTime())) / 1000),
					),
					nextLayer: this.nextLayer,
				})
			case 'ShowCurrentMap':
				return Fmt.showCurrentMap(this.currentLayer)
			case 'ShowNextMap':
				return Fmt.showNextMap(this.nextLayer)
			case 'ListPlayers': {
				const body = Fmt.listPlayers(this.playerList(), this.disconnected)
				this.#applyPendingRollSort()
				return body
			}
			case 'ListSquads':
				return Fmt.listSquads(
					this.teams,
					this.squads.map((s) => ({
						teamId: s.teamId,
						squadId: s.squadId,
						name: s.name,
						size: this.squadMembers(s).length,
						locked: s.locked,
						creatorName: s.creator.name,
						creatorEos: s.creator.eos,
						creatorSteam: s.creator.steam,
					})),
					this.tickets,
				)
			case 'AdminListDisconnectedPlayers':
				return Fmt.listDisconnectedPlayers()
			case 'ShowCommandInfo':
				return COMMAND_INFO[rest] ?? ''
			case 'AdminBroadcast': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE[verb], verb)
				this.#log(Fmt.logBroadcast(rest))
				return `Message broadcasted <${rest}>`
			}
			case 'AdminWarn': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE[verb], verb)
				const match = rest.match(/^"([^"]+)"\s*(.*)$/s) ?? rest.match(/^(\S+)\s*(.*)$/s)
				if (!match) return Fmt.missingArgument(COMMAND_USAGE[verb], verb)
				const [, target, reason] = match
				const p = this.findPlayer(target)
				if (!p) {
					const msg = `Could not find player ${target}`
					this.#chat(msg)
					return msg
				}
				const bodyStr = Fmt.playerWarnedBody(p.name, reason)
				this.#chat(bodyStr)
				this.#log(Fmt.logPlayerWarned(p.name, reason))
				return bodyStr
			}
			case 'AdminSetNextLayer': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE[verb], verb)
				const layerName = rest.split(/\s+/)[0]
				if (this.knownLayers && !this.knownLayers.has(layerName)) {
					return `ERROR: Unable to set next layer : layer Not Found : ${layerName}`
				}
				this.nextLayer = this.#toLayerLike(rest)
				this.#log(Fmt.logMapSet(rest))
				return `Set next layer to ${rest}`
			}
			case 'AdminChangeLayer': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE[verb], verb)
				const layerName = rest.split(/\s+/)[0]
				if (this.knownLayers && !this.knownLayers.has(layerName)) {
					return `ERROR: Unable to change layer : layer Not Found : ${layerName}`
				}
				this.#log(Fmt.logLayerChanged(rest))
				this.#sinks.layerChangeRequested?.(this.#toLayerLike(rest))
				return `Change layer to ${rest}`
			}
			case 'AdminForceTeamChange': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE[verb], verb)
				const p = this.findPlayer(rest.replace(/^"|"$/g, ''))
				if (!p) return `Could not find player ${rest}`
				const playerId = this.playerIdOf(p)
				// a player the roll has not sorted yet is still travelling: there is no team to move them off,
				// so the command reports success and changes nothing
				if (p.teamId === null) return `Forced team change for player ${playerId}. ${p.name}`
				this.setTeam(p, p.teamId === 1 ? 2 : 1)
				return `Forced team change for player ${playerId}. ${p.name}`
			}
			case 'AdminKick': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE[verb], verb)
				const match = rest.match(/^"([^"]+)"\s*(.*)$/s) ?? rest.match(/^(\S+)\s*(.*)$/s)
				const [, target, reason] = match!
				const p = this.findPlayer(target)
				if (!p) return `Could not find player ${target}`
				const playerId = this.playerIdOf(p)
				// stand-in wording: the real server's reply for a protected player has not been captured
				if (this.unkickable.has(p.eos)) return `Failed to kick player ${playerId}. ${p.name}`
				this.#log(Fmt.logKickingPlayer(p, reason || 'Kicked by admin'), Fmt.logPlayerKicked(p, playerId))
				this.players.delete(p.eos)
				this.#recordDisconnected(p)
				this.#log(Fmt.logPlayerDisconnected(p))
				return `Kicked player ${playerId}. ${p.name}`
			}
			case 'AdminDisbandSquad': {
				const [teamStr, squadStr] = rest.split(/\s+/)
				if (!teamStr || !squadStr) return Fmt.missingArgument(COMMAND_USAGE.AdminDisbandSquad, verb)
				const squad = this.findSquad(Number(teamStr), Number(squadStr))
				if (!squad) return `Could not find squad ${squadStr} on team ${teamStr}`
				for (const p of this.playerList()) {
					if (p.teamId === squad.teamId && p.squadId === squad.squadId) {
						p.squadId = null
						p.isLeader = false
					}
				}
				this.squads = this.squads.filter((s) => s !== squad)
				this.#log(Fmt.logSquadDisbanded(squad.squadId, squad.teamId, squad.name))
				return `Disbanded squad ${squad.squadId} on team ${squad.teamId}`
			}
			case 'AdminRenameSquad': {
				const [teamStr, squadStr] = rest.split(/\s+/)
				if (!teamStr || !squadStr) return Fmt.missingArgument(COMMAND_USAGE.AdminRenameSquad, verb)
				const squad = this.findSquad(Number(teamStr), Number(squadStr))
				if (!squad) return `Could not find squad ${squadStr} on team ${teamStr}`
				const oldName = squad.name
				squad.name = `Squad ${squad.squadId}`
				const line = Fmt.squadRenamedBody(squad.squadId, squad.teamId, oldName, squad.name)
				this.#chat(line)
				this.#log(Fmt.logSquadRenamed(squad.squadId, squad.teamId, oldName, squad.name))
				// the real server duplicates the rename line in the command response
				return `${line}\n${line}`
			}
			case 'AdminRemovePlayerFromSquad': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE.AdminRemovePlayerFromSquad, verb)
				const p = this.findPlayer(rest.replace(/^"|"$/g, ''))
				if (!p) return `Could not find player ${rest}`
				this.#dropFromSquad(p)
				this.#log(Fmt.logRemovedFromSquad(p))
				return `Player ${p.name.trim()} was removed from squad`
			}
			case 'AdminDemoteCommander': {
				if (!rest) return Fmt.missingArgument(COMMAND_USAGE.AdminDemoteCommander, verb)
				return ''
			}
			case 'AdminEndMatch': {
				this.endMatch({ source: Fmt.RCON_SOURCE })
				this.#sinks.matchEnded?.()
				return ''
			}
			case 'AdminSetFogOfWar': {
				if (rest === 'on' || rest === 'off') this.fogOfWar = rest
				return ''
			}
			default:
				return ''
		}
	}

	// Like a real server, a command that names no factions gets the layer's default factions, bare as in `USA GFI`.
	// A layer missing from the layer data takes its level from the first segment of its name.
	#toLayerLike(cmdArgs: string): Fmt.LayerLike {
		const [layer, f1, f2] = cmdArgs.split(/\s+/)
		const config = L.getLayerConfig(layer)
		const level = config?.Map ?? layer.split('_')[0]
		const defaultFactions = config?.teams.map((team) => team.defaultFaction).join(' ') ?? 'USA GFI'
		return {
			level,
			layer,
			factions: f1 && f2 ? `${f1} ${f2}` : defaultFactions,
			mapDir: `/Game/Maps/${level}/Gameplay_Layers`,
		}
	}
}
