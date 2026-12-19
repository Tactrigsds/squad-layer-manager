import superjson from 'superjson'

import type * as SchemaModels from '$root/drizzle/schema.models'
import { assertNever } from '@/lib/type-guards'
import type * as Types from '@/lib/types'
import { z } from '@/lib/zod'
import * as ZodUtils from '@/lib/zod-utils'
import type * as CS from '@/models/context-shared.models'
import * as DSTR from '@/models/destruction.models'
import { type EventMeta, iterAssocLayers, iterAssocValues, type LayerAssocKind, meta } from '@/models/event-meta.models'
import * as L from '@/models/layer.models'
import * as MH from '@/models/match-history.models'
import * as SM from '@/models/squad.models'

import { type ActionSource, ActionSourceSchema, type Base, BaseSchema } from './server-events-base.models'

// The player instantiation the extractors are written against: an event reaches them either straight off the
// wire (a full SM.Player) or read back from the db (an SM.PlayerId), and every extractor must accept both.
type AnyPlayer = SM.Player | SM.PlayerId

export type MapSet = {
	type: 'MAP_SET'
	layerId: L.LayerId
	// `observed` is SLM reading the server's next layer on connect rather than anyone setting it -- see the
	// RCON_CONNECTED branch of processPendingEvent. It is not an action, and nobody is its actor.
	source?: ActionSource | { type: 'layer-queue'; itemId: string } | { type: 'observed' }
} & Base
export const MAP_SET_META = meta<MapSet>({ layers: [{ kind: 'set', get: (e) => e.layerId }] })

// Squad's own vote (AdminEnableVoting), not SLM's. Whatever it resolves to overwrites the next layer SLM set, so
// SLM stops writing the rotation for the rest of the match.
export type IngameVoteStarted = {
	type: 'INGAME_VOTE_STARTED'
	container: string
	choices: string[]
} & Base
export const INGAME_VOTE_STARTED_META = meta<IngameVoteStarted>()

// True when SLM itself caused this map set: a queue save (`layer-queue`), an app-event-attributed
// set-next (`event`, e.g. a SLM_QUEUE_UPDATED), or another internal set-next (`system`). Everything SLM did not
// set returns false -- an in-game admin (`player`), an external RCON tool (`rcon`), a layer SLM merely read off
// the server on connect (`observed`), or an unattributed one (undefined). Used to avoid reacting to our own layer
// changes (e.g. unshifting a duplicate queue item); an `observed` layer still has to be reconciled against.
export function mapSetIsSlmOriginated(source: MapSet['source']): boolean {
	if (!source) return false
	return source.type === 'layer-queue' || source.type === 'event' || source.type === 'system'
}

export type NewGame = {
	type: 'NEW_GAME'
	source: 'slm-started' | 'rcon-reconnected' | 'server-roll' | 'new-game-detected'
	layerId: L.LayerId
	// The roster the match starts with, which a replay of the match begins from. After a roll it holds the players
	// who stayed connected, with no team and no squad; when SLM could not follow the server into the match it is
	// empty. The first teams poll fills in the rest as `resync` events. Absent on matches recorded while a RESET
	// carried the roster instead, which start empty. Read rosters through eventRoster.
	state?: SM.UniqueTeams
} & Base
export const NEW_GAME_META = meta<NewGame>({
	players: [{ assocType: 'game-participant', get: (e) => e.state?.players }],
	squads: [{ get: (e) => e.state?.squads }],
	layers: [{ kind: 'played', get: (e) => e.layerId }],
})

// Whether a NEW_GAME marks a roll that happened while this server was watching, and so is a boundary that held
// actions (teamswaps) should fire on. 'slm-started' is not: it means SLM has just learned about a match that was
// already running, and treating that as a boundary applies held actions to a match mid-flight.
export function newGameIsRoll(source: NewGame['source']): boolean {
	switch (source) {
		case 'server-roll':
		case 'new-game-detected':
		case 'rcon-reconnected':
			return true
		case 'slm-started':
			return false
		default:
			assertNever(source)
	}
}

// "The roster is now exactly this", from the first teams poll after a match boundary or a same-match RCON reconnect.
export type Reset = {
	type: 'RESET'
	source: 'slm-started' | 'rcon-reconnected' | 'server-roll'
	state: SM.UniqueTeams
} & Base

export const RESET_META = meta<Reset>({
	deprecated: 'NEW_GAME.state and resync events closed by ROSTER_SYNCED',
	players: [{ assocType: 'game-participant', get: (e) => e.state.players }],
	squads: [{ get: (e) => e.state.squads }],
})

// The roster an event replaces the current one with, if any: a NEW_GAME's starting roster, or a legacy RESET's.
export function eventRoster(event: { type: string; state?: SM.UniqueTeams }): SM.UniqueTeams | undefined {
	return event.type === 'NEW_GAME' || event.type === 'RESET' ? event.state : undefined
}

// Closes the `resync` events a teams poll produced after a match boundary or an RCON reconnect. Until it lands the
// roster SLM holds is not confirmed against the server: after a roll nobody has a team yet, and after a reconnect
// anything may have changed while SLM was not watching.
export type RosterSynced = {
	type: 'ROSTER_SYNCED'
	source: 'slm-started' | 'rcon-reconnected' | 'server-roll'
} & Base
export const ROSTER_SYNCED_META = meta<RosterSynced>()

// Set on a roster change SLM did not see happen, but found when it confirmed the roster against a teams poll after a
// match boundary or an RCON reconnect (see RosterSynced). The change itself is real; its time is when SLM learned of it.
type Resync = { resync?: true }

export type RconConnected = {
	type: 'RCON_CONNECTED'
	reconnected: boolean
} & Base
export const RCON_CONNECTED_META = meta<RconConnected>()

export type RconDisconnected = {
	type: 'RCON_DISCONNECTED'
} & Base
export const RCON_DISCONNECTED_META = meta<RconDisconnected>()

export type RoundEnded = {
	type: 'ROUND_ENDED'
	outcome: MH.MatchOutcome
	action?:
		| {
				type: 'AdminChangeLayer'
				layerId: L.LayerId
				source: ActionSource
		  }
		| {
				type: 'AdminEndMatch'
				source: ActionSource
		  }
} & Base
export const ROUND_ENDED_META = meta<RoundEnded>({
	players: [{ assocType: 'player', get: (e) => (e.action?.source.type === 'player' ? e.action.source.playerIds.eos : undefined) }],
	layers: [{ kind: 'set', get: (e) => (e.action?.type === 'AdminChangeLayer' ? e.action.layerId : undefined) }],
})

export type PlayerConnected<P = SM.Player> = {
	type: 'PLAYER_CONNECTED'
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_CONNECTED_META = meta<PlayerConnected<SM.Player>>({ players: [{ assocType: 'player', get: (e) => e.player }] })

// Emitted by the teams-poll reconciler for a player RCON reports as present but who was missing from our roster
// (e.g. their PLAYER_CONNECTED landed during a round roll and was dropped). Semantically distinct from
// PLAYER_CONNECTED -- it is a roster backfill, not a fresh join -- so join-only consumers (feed card, battlemetrics,
// connection indicator, teamswap tracking) ignore it. Carries the full player so the event insert registers them.
export type PlayerReconciled<P = SM.Player> = {
	type: 'PLAYER_RECONCILED'
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_RECONCILED_META = meta<PlayerReconciled<SM.Player>>({ players: [{ assocType: 'player', get: (e) => e.player }] })

export type PlayerDisconnected<P = SM.PlayerId> = {
	type: 'PLAYER_DISCONNECTED'
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_DISCONNECTED_META = meta<PlayerDisconnected<AnyPlayer>>({ players: [{ assocType: 'player', get: (e) => e.player }] })

export type SquadCreated = {
	type: 'SQUAD_CREATED'
	squad: SM.UniqueSquad
	// present when the creation log never made it (missed/unparseable/dropped) and the squad was instead synthesized
	// from an RCON teams poll (see reconcileTeamsUpdate). membership/leadership for synthesized squads is established
	// by the join/promote events reconciled from the same poll rather than by this event.
	synthesized?: true
	// the creator, when they had not taken part in the match before it (see Seen)
	seen?: SM.RecentPlayer
} & Resync &
	Base

export const SQUAD_CREATED_META = meta<SquadCreated>({
	squads: [{ get: (e) => e.squad }],
	players: [{ assocType: 'player', get: (e) => e.seen ?? e.squad.creator }],
})

// The player a kick, ban, chat message or squad creation names, when they had not taken part in the match before it:
// a player kicked or chatting before they were given a team, or a squad's creator whose connect has not been
// recorded yet. The event's own log line supplies them. A replay records them as having taken part, which is what
// lets it name them. Only on the stored event: the enriched one names them in `player` or `creator`.
type Seen<P> = P extends SM.PlayerId ? { seen?: SM.RecentPlayer } : unknown
const seenOrPlayer = (e: SM.PlayerAssoc<'player', AnyPlayer> & { seen?: SM.RecentPlayer }) => e.seen ?? e.player

export type ChatMessage<P = SM.PlayerId> = {
	type: 'CHAT_MESSAGE'
	message: string
	channel: SM.ChatChannel
} & SM.PlayerAssoc<'player', P> &
	Seen<P> &
	Base
export const CHAT_MESSAGE_META = meta<ChatMessage<AnyPlayer>>({
	players: [{ assocType: 'player', get: seenOrPlayer }],
	squads: [{ get: (e) => (e.channel.type === 'ChatSquad' ? e.channel.uniqueId : undefined) }],
})

export type AdminBroadcast = {
	type: 'ADMIN_BROADCAST'
	message: string
	from?: SM.LogEvents.AdminBroadcast['from']
	source?: SM.LogEvents.AdminBroadcast['source']
} & Base
export const ADMIN_BROADCAST_META = meta<AdminBroadcast>()

// synthetic events from player state
export type PlayerDetailsChanged<P = SM.PlayerId> = {
	type: 'PLAYER_DETAILS_CHANGED'
	details: Pick<SM.Player, (typeof SM.PLAYER_DETAILS)[number]>
	newUsername?: string
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_DETAILS_CHANGED_META = meta<PlayerDetailsChanged<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
})

export type PlayerChangedTeam<P = SM.PlayerId> = {
	type: 'PLAYER_CHANGED_TEAM'
	newTeamId: SM.TeamId | null
	// present when an admin forced the change (parsed from the log); absent for organic switches inferred from team polling
	source?: ActionSource
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_CHANGED_TEAM_META = meta<PlayerChangedTeam<AnyPlayer>>({ players: [{ assocType: 'player', get: (e) => e.player }] })

// can originate if the player manually leaves the squad, or is removed for some other reason
export type PlayerLeftSquad<P = SM.PlayerId> = {
	type: 'PLAYER_LEFT_SQUAD'
	uniqueId: number
	// present when an admin removed the player / disbanded their squad (parsed from the log); absent for organic leaves inferred from team polling
	source?: ActionSource
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_LEFT_SQUAD_META = meta<PlayerLeftSquad<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
	squads: [{ get: (e) => e.uniqueId }],
})

// this event is redundant in terms of state transfer, as it could be inferred as the last player leaving a particular squad
export type SquadDisbanded = {
	type: 'SQUAD_DISBANDED'
	uniqueId: number
	// present when an admin disbanded the squad (parsed from the log); absent when inferred from team polling
	source?: ActionSource
} & Resync &
	Base
export const SQUAD_DISBANDED_META = meta<SquadDisbanded>({ squads: [{ get: (e) => e.uniqueId }] })

export type SquadDetailsChanged = {
	type: 'SQUAD_DETAILS_CHANGED'
	uniqueId: number
	details: {
		locked?: boolean
	}
} & Resync &
	Base
export const SQUAD_DETAILS_CHANGED_META = meta<SquadDetailsChanged>({ squads: [{ get: (e) => e.uniqueId }] })

export type SquadRenamed = {
	type: 'SQUAD_RENAMED'
	uniqueId: number
	oldSquadName: string
	newSquadName: string
	// present when an admin renamed the squad through SLM (links to an app event); absent otherwise
	source?: ActionSource
} & Base
export const SQUAD_RENAMED_META = meta<SquadRenamed>({ squads: [{ get: (e) => e.uniqueId }] })

/**
 * Player joined pre-existing squad
 */
export type PlayerJoinedSquad<P = SM.PlayerId> = {
	type: 'PLAYER_JOINED_SQUAD'
	uniqueId: number
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_JOINED_SQUAD_META = meta<PlayerJoinedSquad<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
	squads: [{ get: (e) => e.uniqueId }],
})

export type PlayerPromotedToLeader<P = SM.PlayerId> = {
	type: 'PLAYER_PROMOTED_TO_LEADER'
	uniqueId: number
} & SM.PlayerAssoc<'player', P> &
	Resync &
	Base
export const PLAYER_PROMOTED_TO_LEADER_META = meta<PlayerPromotedToLeader<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
	squads: [{ get: (e) => e.uniqueId }],
})

// The leader of a squad renamed to SM.COMMAND_SQUAD_NAME, which is the only sign the game gives of a commander.
// `uniqueId` is the command squad's.
export type PlayerPromotedToCommander<P = SM.PlayerId> = {
	type: 'PLAYER_PROMOTED_TO_COMMANDER'
	uniqueId: number
} & SM.PlayerAssoc<'player', P> &
	Base
export const PLAYER_PROMOTED_TO_COMMANDER_META = meta<PlayerPromotedToCommander<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
	squads: [{ get: (e) => e.uniqueId }],
})

export type TeamsPolledUpdate = {
	type: 'TEAMS_POLLED_UPDATE'
} & Base

export const TEAMS_POLLED_UPDATE_META = meta<TeamsPolledUpdate>()

// Each team's tickets as a teams poll read them from ListSquads, emitted when either changes.
export type TicketsChanged = {
	type: 'TICKETS_CHANGED'
	team1Tickets: number
	team2Tickets: number
} & Base

export const TICKETS_CHANGED_META = meta<TicketsChanged>()

// The players waiting in the server's join queues, as ShowServerInfo last reported them, emitted when either changes.
export type QueueChanged = {
	type: 'QUEUE_CHANGED'
	publicQueue: number
	reservedQueue: number
} & Base

export const QUEUE_CHANGED_META = meta<QueueChanged>()
// `flagName` is the capture zone's display name, which is not unique within a layer: RAAS repeats names across lanes
export type FlagCaptured = {
	type: 'FLAG_CAPTURED'
	flagName: string
	teamId: SM.TeamId
} & Base
export const FLAG_CAPTURED_META = meta<FlagCaptured>()

export type FlagNeutralized = {
	type: 'FLAG_NEUTRALIZED'
	flagName: string
	teamId: SM.TeamId
	previousTeamId: SM.TeamId
} & Base
export const FLAG_NEUTRALIZED_META = meta<FlagNeutralized>()

// A capture the ticket ledger worked out from the team's ticket gain, on a server that sends no capture lines. It
// happened since the poll before the one at `time`. `fromOpponent` when the opponent held the flag, rather than nobody
// or the capturing team itself before losing it to neutral.
export type FlagCaptureInferred = {
	type: 'FLAG_CAPTURE_INFERRED'
	teamId: SM.TeamId
	fromOpponent: boolean
} & Base
export const FLAG_CAPTURE_INFERRED_META = meta<FlagCaptureInferred>()

// A FOB radio of the team's that the ticket ledger worked out was lost from the team's tickets, with no damage logged
// that would name it, as when it is dug down with shovels. It happened since the poll before the one at `time`.
export type FobRadioLostInferred = {
	type: 'FOB_RADIO_LOST_INFERRED'
	teamId: SM.TeamId
} & Base
export const FOB_RADIO_LOST_INFERRED_META = meta<FobRadioLostInferred>()

export type PlayerKicked<P = SM.PlayerId> = {
	type: 'PLAYER_KICKED'
	reason?: string
	source?: ActionSource
} & SM.PlayerAssoc<'player', P> &
	Seen<P> &
	Base
export const PLAYER_KICKED_META = meta<PlayerKicked<AnyPlayer>>({ players: [{ assocType: 'player', get: seenOrPlayer }] })

export type PossessedAdminCamera<P = SM.PlayerId> = {
	type: 'POSSESSED_ADMIN_CAMERA'
} & SM.PlayerAssoc<'player', P> &
	Base
export const POSSESSED_ADMIN_CAMERA_META = meta<PossessedAdminCamera<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
})

export type UnpossessedAdminCamera<P = SM.PlayerId> = {
	type: 'UNPOSSESSED_ADMIN_CAMERA'
} & SM.PlayerAssoc<'player', P> &
	Base
export const UNPOSSESSED_ADMIN_CAMERA_META = meta<UnpossessedAdminCamera<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
})

export type PlayerBanned<P = SM.PlayerId> = { type: 'PLAYER_BANNED'; interval: string } & SM.PlayerAssoc<'player', P> & Seen<P> & Base
export const PLAYER_BANNED_META = meta<PlayerBanned<AnyPlayer>>({ players: [{ assocType: 'player', get: seenOrPlayer }] })

export type PlayerWarned<P = SM.PlayerId> = { type: 'PLAYER_WARNED'; reason: string; source?: ActionSource } & SM.PlayerAssoc<'player', P> &
	Base
export const PLAYER_WARNED_META = meta<PlayerWarned<AnyPlayer>>({ players: [{ assocType: 'player', get: (e) => e.player }] })

export type PlayerDied<P = SM.PlayerId> = {
	type: 'PLAYER_DIED'
	damage: number
	deathVariant: SM.LogEvents.DeathVariant
	// the `caused by` blueprint, null when logged as `caused by nullptr`. For a death from wounds it is the victim's own
	// soldier pawn, not a weapon
	damageSource: string | null
	variant: PlayerWoundedOrDiedVariant
} & SM.PlayerAssoc<'victim', P> &
	// absent when the log names no attacker (a bot, or `from nullptr`) or the attacker had left
	Partial<SM.PlayerAssoc<'attacker', P>> &
	Base

export const PLAYER_DIED_META = meta<PlayerDied<AnyPlayer>>({
	players: [
		{ assocType: 'victim', get: (e) => e.victim },
		{ assocType: 'attacker', get: (e) => e.attacker },
	],
})

export type PlayerWoundedOrDiedVariant = 'normal' | 'suicide' | 'teamkill'

export type PlayerWounded<P = SM.PlayerId> = {
	type: 'PLAYER_WOUNDED'
	damage: number
	// the `caused by` blueprint, null when logged as `caused by nullptr`
	damageSource: string | null
	variant: PlayerWoundedOrDiedVariant
} & SM.PlayerAssoc<'victim', P> &
	// absent when the log names no attacker (a bot, or `from nullptr`) or the attacker had left
	Partial<SM.PlayerAssoc<'attacker', P>> &
	Base

export const PLAYER_WOUNDED_META = meta<PlayerWounded<AnyPlayer>>({
	players: [
		{ assocType: 'victim', get: (e) => e.victim },
		{ assocType: 'attacker', get: (e) => e.attacker },
	],
})

export type PlayerRevived<P = SM.PlayerId> = {
	type: 'PLAYER_REVIVED'
} & SM.PlayerAssoc<'reviver', P> &
	SM.PlayerAssoc<'revived', P> &
	Base

export const PLAYER_REVIVED_META = meta<PlayerRevived<AnyPlayer>>({
	players: [
		{ assocType: 'reviver', get: (e) => e.reviver },
		{ assocType: 'revived', get: (e) => e.revived },
	],
})

// The vehicle or deployable a destroyed or radio-damaged event is about. `targetType` is the vehicle's class from the
// layer data (MBT, LOGI_WHEELED, ...) or a DSTR.DeployableType, and null for a vehicle blueprint the layer data does
// not know.
export type TargetActor = {
	// blueprint without `_C`, as weapons are spelled (BP_M60T_WPMC)
	className: string
	instanceId: number
	targetType: string | null
}

// Against a vehicle, 'suicide' is its own crew finishing it (a crash, usually). Null when nobody is credited, or
// the side that owned it is unknown.
export type DestroyedVariant = PlayerWoundedOrDiedVariant | null

export type VehicleDestroyed<P = SM.PlayerId> = {
	type: 'VEHICLE_DESTROYED'
	vehicle: TargetActor
	// the side that fielded it: from the layer's units, or failing that its crew
	teamId: SM.TeamId | null
	cause: DSTR.Cause
	damageType: string | null
	// null when the vehicle finished itself (see DSTR.Destruction)
	weapon: string | null
	variant: DestroyedVariant
	// whoever was aboard when it went
	crew: P[]
} & Partial<SM.PlayerAssoc<'attacker', P>> &
	Base

export const VEHICLE_DESTROYED_META = meta<VehicleDestroyed<AnyPlayer>>({
	players: [
		{ assocType: 'attacker', get: (e) => e.attacker },
		{ assocType: 'victim', get: (e) => e.crew },
	],
})

// One player's hit on a vehicle, for every hit that is not the vehicle burning, cooking off or crashing. Hits on a
// vehicle already destroyed are left out.
export type VehicleDamaged<P = SM.PlayerId> = {
	type: 'VEHICLE_DAMAGED'
	vehicle: TargetActor
	// the side that fielded it, found as for VEHICLE_DESTROYED
	teamId: SM.TeamId | null
	// the health the hit took, after armour
	damage: number
	damageType: string | null
	// null when the causer is a crewed vehicle SLM could not match to its occupant
	weapon: string | null
	variant: DestroyedVariant
} & SM.PlayerAssoc<'attacker', P> &
	Base

export const VEHICLE_DAMAGED_META = meta<VehicleDamaged<AnyPlayer>>({
	players: [{ assocType: 'attacker', get: (e) => e.attacker }],
})

export type DeployableDestroyed<P = SM.PlayerId> = {
	type: 'DEPLOYABLE_DESTROYED'
	deployable: TargetActor
	// read off a faction named in the blueprint, so null for the many that name none (mines, ladders, razorwire)
	teamId: SM.TeamId | null
	cause: DSTR.Cause
	damageType: string | null
	weapon: string | null
	variant: DestroyedVariant
} & Partial<SM.PlayerAssoc<'attacker', P>> &
	Base

export const DEPLOYABLE_DESTROYED_META = meta<DeployableDestroyed<AnyPlayer>>({
	players: [{ assocType: 'attacker', get: (e) => e.attacker }],
})

// An attack on a FOB radio, reported when it starts and again when it takes the radio to its minimum health (see
// destruction.models.ts for why a radio is never destroyed, and why this is not one event per hit).
export type FobRadioDamaged<P = SM.PlayerId> = {
	type: 'FOB_RADIO_DAMAGED'
	radio: TargetActor
	// read off a faction named in the blueprint, as for a deployable
	teamId: SM.TeamId | null
	damageType: string | null
	weapon: string | null
	variant: DestroyedVariant
	// null on a hit recorded before every hit carried its damage
	damage: number | null
	health: number
	bottomedOut: boolean
} & Partial<SM.PlayerAssoc<'attacker', P>> &
	Base

export const FOB_RADIO_DAMAGED_META = meta<FobRadioDamaged<AnyPlayer>>({
	players: [{ assocType: 'attacker', get: (e) => e.attacker }],
})

// A seat a player sits in. Every seat is a pawn of its own: the vehicle's actor for its own seats, else a turret,
// periscope or passenger pawn on the vehicle.
export type VehicleSeat = {
	// the vehicle's blueprint without `_C`, as TargetActor spells it
	className: string
	// the vehicle's actor instance. Null for a turret seat whose vehicle SLM cannot place (see DSTR.vehicleOfPawn).
	instanceId: number | null
	targetType: string | null
	seat: number
	// the seat's pawn blueprint without `_C`
	pawn: string
}

// A player getting into a vehicle (`from` null), out of one (`to` null), or moving to another of its seats.
export type PlayerVehicleChanged<P = SM.PlayerId> = {
	type: 'PLAYER_VEHICLE_CHANGED'
	from: VehicleSeat | null
	to: VehicleSeat | null
} & SM.PlayerAssoc<'player', P> &
	Base

export const PLAYER_VEHICLE_CHANGED_META = meta<PlayerVehicleChanged<AnyPlayer>>({
	players: [{ assocType: 'player', get: (e) => e.player }],
})

export type TargetedEvent<P = SM.PlayerId> = VehicleDestroyed<P> | VehicleDamaged<P> | DeployableDestroyed<P> | FobRadioDamaged<P>

export function targetOf(event: TargetedEvent<any>): TargetActor {
	switch (event.type) {
		case 'VEHICLE_DESTROYED':
		case 'VEHICLE_DAMAGED':
			return event.vehicle
		case 'DEPLOYABLE_DESTROYED':
			return event.deployable
		case 'FOB_RADIO_DAMAGED':
			return event.radio
		default:
			assertNever(event)
	}
}

export function isTargetedEvent<E extends { type: string }>(event: E): event is Extract<E, { type: TargetedEvent['type'] }> {
	switch (event.type) {
		case 'VEHICLE_DESTROYED':
		case 'VEHICLE_DAMAGED':
		case 'DEPLOYABLE_DESTROYED':
		case 'FOB_RADIO_DAMAGED':
			return true
		default:
			return false
	}
}

export type SyntheticEvent<P = SM.PlayerId> =
	| PlayerDetailsChanged<P>
	| PlayerChangedTeam<P>
	| PlayerLeftSquad<P>
	| SquadDisbanded
	| SquadDetailsChanged
	// | SquadCreated
	| PlayerJoinedSquad<P>
	| PlayerPromotedToLeader<P>
	| TeamsPolledUpdate
	| TicketsChanged
	| QueueChanged

/** Open: new members may be added without a breaking plugin API bump (see API_VERSION). */
export type Event<P = SM.PlayerId> =
	| MapSet
	| FlagCaptured
	| FlagNeutralized
	| FlagCaptureInferred
	| FobRadioLostInferred
	| IngameVoteStarted
	| NewGame
	| Reset
	| RosterSynced
	| RconConnected
	| RconDisconnected
	| RoundEnded
	| PlayerConnected<SM.Player>
	| PlayerReconciled<SM.Player>
	| PlayerDisconnected<P>
	| SquadCreated
	| ChatMessage<P>
	| AdminBroadcast
	// from rcon
	| PossessedAdminCamera<P>
	| UnpossessedAdminCamera<P>
	| PlayerKicked<P>
	| PlayerBanned<P>
	| PlayerWarned<P>
	| PlayerDied<P>
	| PlayerWounded<P>
	| PlayerRevived<P>
	| VehicleDestroyed<P>
	| VehicleDamaged<P>
	| PlayerVehicleChanged<P>
	| DeployableDestroyed<P>
	| FobRadioDamaged<P>
	// synthetic
	| PlayerDetailsChanged<P>
	| PlayerChangedTeam<P>
	| PlayerLeftSquad<P>
	| SquadDisbanded
	| SquadDetailsChanged
	| SquadRenamed
	| PlayerJoinedSquad<P>
	| PlayerPromotedToLeader<P>
	| PlayerPromotedToCommander<P>
	| TeamsPolledUpdate
	| TicketsChanged
	| QueueChanged

// An event before it has been written to the db. `id` is serverEvents.id, allocated by the insert, so it only
// exists once the row does -- see the createEvent hook in pending-events.models.ts.
export type NewEvent = Types.DistributiveOmit<Event, 'id'>

// ---- persisted form (serverEvents.data), validated on read by fromEventRow.
//
// These mirror the types above at their default instantiation -- `Event`, i.e. P = SM.PlayerId -- which is exactly
// the shape that reaches the db (`Event<P>` pins PLAYER_CONNECTED / PLAYER_RECONCILED to a full SM.Player regardless
// of P). The types stay hand-written rather than inferred from these schemas because they're generic over P and zod
// can't express that; `assertEventSchemaMatchesType` below is what keeps the two from drifting.
//
// layerId reads through L.LayerIdSchema, which takes stored text in any format that ever wrote it and keeps a layer
// since retired from the layer data as a text id, so history never vanishes from the feed because a layer was
// removed. Rows are written through withStoredLayerIds, so the db holds canonical text and never a dense id.

const event = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
	z.object({ ...BaseSchema.shape, type: ZodUtils.internedLiteral(type), ...shape })

const MapSetSourceSchema = z.discriminatedUnion('type', [
	...ActionSourceSchema.options,
	z.object({ type: ZodUtils.internedLiteral('layer-queue'), itemId: z.string() }),
	z.object({ type: ZodUtils.internedLiteral('observed') }),
])

export const MapSetSchema = event('MAP_SET', { layerId: L.LayerIdSchema, source: MapSetSourceSchema.optional() })
export const IngameVoteStartedSchema = event('INGAME_VOTE_STARTED', {
	container: z.string(),
	choices: z.array(z.string()),
})
export const NewGameSchema = event('NEW_GAME', {
	source: ZodUtils.internedEnum(['slm-started', 'rcon-reconnected', 'server-roll', 'new-game-detected']),
	layerId: L.LayerIdSchema,
	state: SM.UniqueTeamsSchema.optional(),
})
export const ResetSchema = event('RESET', {
	source: ZodUtils.internedEnum(['slm-started', 'rcon-reconnected', 'server-roll']),
	state: SM.UniqueTeamsSchema,
})
export const RosterSyncedSchema = event('ROSTER_SYNCED', {
	source: ZodUtils.internedEnum(['slm-started', 'rcon-reconnected', 'server-roll']),
})
const resync = { resync: z.literal(true).optional() }
export const RconConnectedSchema = event('RCON_CONNECTED', { reconnected: z.boolean() })
export const RconDisconnectedSchema = event('RCON_DISCONNECTED', {})
export const RoundEndedSchema = event('ROUND_ENDED', {
	outcome: MH.MatchOutcomeSchema,
	action: z
		.discriminatedUnion('type', [
			z.object({ type: ZodUtils.internedLiteral('AdminChangeLayer'), layerId: L.LayerIdSchema, source: ActionSourceSchema }),
			z.object({ type: ZodUtils.internedLiteral('AdminEndMatch'), source: ActionSourceSchema }),
		])
		.optional(),
})
export const PlayerConnectedSchema = event('PLAYER_CONNECTED', { player: SM.PlayerSchema, ...resync })
export const PlayerReconciledSchema = event('PLAYER_RECONCILED', { player: SM.PlayerSchema, ...resync })
export const PlayerDisconnectedSchema = event('PLAYER_DISCONNECTED', { player: SM.PlayerIdSchema, ...resync })
export const SquadCreatedSchema = event('SQUAD_CREATED', {
	squad: SM.UniqueSquadSchema,
	synthesized: z.literal(true).optional(),
	seen: SM.RecentPlayerSchema.optional(),
	...resync,
})
export const ChatMessageSchema = event('CHAT_MESSAGE', {
	message: z.string(),
	channel: SM.ChatChannelSchema,
	player: SM.PlayerIdSchema,
	seen: SM.RecentPlayerSchema.optional(),
})
export const AdminBroadcastSchema = event('ADMIN_BROADCAST', {
	message: z.string(),
	from: z.union([z.literal('RCON'), z.literal('unknown'), SM.PlayerIds.Schema]).optional(),
	source: SM.LogEvents.ActionSourceSchema.optional(),
})
export const PossessedAdminCameraSchema = event('POSSESSED_ADMIN_CAMERA', { player: SM.PlayerIdSchema })
export const UnpossessedAdminCameraSchema = event('UNPOSSESSED_ADMIN_CAMERA', { player: SM.PlayerIdSchema })
export const PlayerKickedSchema = event('PLAYER_KICKED', {
	reason: z.string().optional(),
	source: ActionSourceSchema.optional(),
	player: SM.PlayerIdSchema,
	seen: SM.RecentPlayerSchema.optional(),
})
export const PlayerBannedSchema = event('PLAYER_BANNED', {
	interval: z.string(),
	player: SM.PlayerIdSchema,
	seen: SM.RecentPlayerSchema.optional(),
})
export const PlayerWarnedSchema = event('PLAYER_WARNED', {
	reason: z.string(),
	source: ActionSourceSchema.optional(),
	player: SM.PlayerIdSchema,
})
const PlayerWoundedOrDiedVariantSchema = ZodUtils.internedEnum(['normal', 'suicide', 'teamkill'])
const woundedOrDiedShape = {
	damage: z.number(),
	damageSource: z.string().nullable(),
	variant: PlayerWoundedOrDiedVariantSchema,
	victim: SM.PlayerIdSchema,
	attacker: SM.PlayerIdSchema.optional(),
}
export const PlayerDiedSchema = event('PLAYER_DIED', {
	...woundedOrDiedShape,
	deathVariant: ZodUtils.internedEnum(SM.LogEvents.DeathVariantSchema.options),
})
export const PlayerWoundedSchema = event('PLAYER_WOUNDED', woundedOrDiedShape)
export const PlayerRevivedSchema = event('PLAYER_REVIVED', { reviver: SM.PlayerIdSchema, revived: SM.PlayerIdSchema })
const TargetActorSchema = z.object({ className: z.string(), instanceId: z.number(), targetType: z.string().nullable() })
const destroyedShape = {
	teamId: SM.TeamIdSchema.nullable(),
	cause: ZodUtils.internedEnum(DSTR.CAUSES),
	damageType: z.string().nullable(),
	weapon: z.string().nullable(),
	variant: PlayerWoundedOrDiedVariantSchema.nullable(),
	attacker: SM.PlayerIdSchema.optional(),
}
export const VehicleDestroyedSchema = event('VEHICLE_DESTROYED', {
	...destroyedShape,
	vehicle: TargetActorSchema,
	crew: z.array(SM.PlayerIdSchema),
})
const VehicleSeatSchema = z.object({
	className: z.string(),
	instanceId: z.number().nullable(),
	targetType: z.string().nullable(),
	seat: z.number(),
	pawn: z.string(),
})
export const PlayerVehicleChangedSchema = event('PLAYER_VEHICLE_CHANGED', {
	from: VehicleSeatSchema.nullable(),
	to: VehicleSeatSchema.nullable(),
	player: SM.PlayerIdSchema,
})
export const VehicleDamagedSchema = event('VEHICLE_DAMAGED', {
	vehicle: TargetActorSchema,
	teamId: SM.TeamIdSchema.nullable(),
	damage: z.number(),
	damageType: z.string().nullable(),
	weapon: z.string().nullable(),
	variant: PlayerWoundedOrDiedVariantSchema.nullable(),
	attacker: SM.PlayerIdSchema,
})
export const DeployableDestroyedSchema = event('DEPLOYABLE_DESTROYED', { ...destroyedShape, deployable: TargetActorSchema })
export const FobRadioDamagedSchema = event('FOB_RADIO_DAMAGED', {
	radio: TargetActorSchema,
	teamId: SM.TeamIdSchema.nullable(),
	damageType: z.string().nullable(),
	weapon: z.string().nullable(),
	variant: PlayerWoundedOrDiedVariantSchema.nullable(),
	attacker: SM.PlayerIdSchema.optional(),
	damage: z.number().nullable().default(null),
	health: z.number(),
	bottomedOut: z.boolean(),
})
export const PlayerDetailsChangedSchema = event('PLAYER_DETAILS_CHANGED', {
	details: SM.PlayerSchema.pick({ role: true, isAdmin: true, partyId: true, vehicle: true }),
	newUsername: z.string().optional(),
	player: SM.PlayerIdSchema,
	...resync,
})
export const PlayerChangedTeamSchema = event('PLAYER_CHANGED_TEAM', {
	newTeamId: SM.TeamIdSchema.nullable(),
	source: ActionSourceSchema.optional(),
	player: SM.PlayerIdSchema,
	...resync,
})
export const PlayerLeftSquadSchema = event('PLAYER_LEFT_SQUAD', {
	uniqueId: z.number(),
	source: ActionSourceSchema.optional(),
	player: SM.PlayerIdSchema,
	...resync,
})
export const SquadDisbandedSchema = event('SQUAD_DISBANDED', { uniqueId: z.number(), source: ActionSourceSchema.optional(), ...resync })
export const SquadDetailsChangedSchema = event('SQUAD_DETAILS_CHANGED', {
	uniqueId: z.number(),
	details: z.object({ locked: z.boolean().optional() }),
	...resync,
})
export const SquadRenamedSchema = event('SQUAD_RENAMED', {
	uniqueId: z.number(),
	oldSquadName: z.string(),
	newSquadName: z.string(),
	source: ActionSourceSchema.optional(),
})
export const PlayerJoinedSquadSchema = event('PLAYER_JOINED_SQUAD', { uniqueId: z.number(), player: SM.PlayerIdSchema, ...resync })
export const PlayerPromotedToLeaderSchema = event('PLAYER_PROMOTED_TO_LEADER', {
	uniqueId: z.number(),
	player: SM.PlayerIdSchema,
	...resync,
})
export const PlayerPromotedToCommanderSchema = event('PLAYER_PROMOTED_TO_COMMANDER', {
	uniqueId: z.number(),
	player: SM.PlayerIdSchema,
})
export const TeamsPolledUpdateSchema = event('TEAMS_POLLED_UPDATE', {})
export const TicketsChangedSchema = event('TICKETS_CHANGED', { team1Tickets: z.number(), team2Tickets: z.number() })
export const QueueChangedSchema = event('QUEUE_CHANGED', { publicQueue: z.number(), reservedQueue: z.number() })
export const FlagCapturedSchema = event('FLAG_CAPTURED', { flagName: z.string(), teamId: SM.TeamIdSchema })
export const FlagCaptureInferredSchema = event('FLAG_CAPTURE_INFERRED', { teamId: SM.TeamIdSchema, fromOpponent: z.boolean() })
export const FobRadioLostInferredSchema = event('FOB_RADIO_LOST_INFERRED', { teamId: SM.TeamIdSchema })
export const FlagNeutralizedSchema = event('FLAG_NEUTRALIZED', {
	flagName: z.string(),
	teamId: SM.TeamIdSchema,
	previousTeamId: SM.TeamIdSchema,
})

export const EventSchema = z.discriminatedUnion('type', [
	MapSetSchema,
	IngameVoteStartedSchema,
	NewGameSchema,
	ResetSchema,
	RosterSyncedSchema,
	RconConnectedSchema,
	RconDisconnectedSchema,
	RoundEndedSchema,
	PlayerConnectedSchema,
	PlayerReconciledSchema,
	PlayerDisconnectedSchema,
	SquadCreatedSchema,
	ChatMessageSchema,
	AdminBroadcastSchema,
	PossessedAdminCameraSchema,
	UnpossessedAdminCameraSchema,
	PlayerKickedSchema,
	PlayerBannedSchema,
	PlayerWarnedSchema,
	PlayerDiedSchema,
	PlayerWoundedSchema,
	PlayerRevivedSchema,
	VehicleDestroyedSchema,
	VehicleDamagedSchema,
	PlayerVehicleChangedSchema,
	DeployableDestroyedSchema,
	FobRadioDamagedSchema,
	PlayerDetailsChangedSchema,
	PlayerChangedTeamSchema,
	PlayerLeftSquadSchema,
	SquadDisbandedSchema,
	SquadDetailsChangedSchema,
	SquadRenamedSchema,
	PlayerJoinedSquadSchema,
	PlayerPromotedToLeaderSchema,
	PlayerPromotedToCommanderSchema,
	TeamsPolledUpdateSchema,
	TicketsChangedSchema,
	QueueChangedSchema,
	FlagCapturedSchema,
	FlagNeutralizedSchema,
	FlagCaptureInferredSchema,
	FobRadioLostInferredSchema,
])

// The schemas above and the `Event` union have to describe the same shape, but neither can be derived from the
// other (the types are generic over P; zod can't be). These two assertions are what enforce that: add a field to a
// type without adding it to its schema (or vice versa) and one of them stops compiling. Type-level only, no runtime.
type Assignable<A extends B, B> = A
type _SchemaSatisfiesType = Assignable<z.infer<typeof EventSchema>, Event>
type _TypeSatisfiesSchema = Assignable<Event, z.infer<typeof EventSchema>>

export const EVENT_META = {
	MAP_SET: MAP_SET_META,
	INGAME_VOTE_STARTED: INGAME_VOTE_STARTED_META,
	NEW_GAME: NEW_GAME_META,
	RESET: RESET_META,
	ROSTER_SYNCED: ROSTER_SYNCED_META,
	RCON_CONNECTED: RCON_CONNECTED_META,
	RCON_DISCONNECTED: RCON_DISCONNECTED_META,
	ROUND_ENDED: ROUND_ENDED_META,
	PLAYER_CONNECTED: PLAYER_CONNECTED_META,
	PLAYER_RECONCILED: PLAYER_RECONCILED_META,
	PLAYER_DISCONNECTED: PLAYER_DISCONNECTED_META,
	SQUAD_CREATED: SQUAD_CREATED_META,
	CHAT_MESSAGE: CHAT_MESSAGE_META,
	ADMIN_BROADCAST: ADMIN_BROADCAST_META,
	PLAYER_DETAILS_CHANGED: PLAYER_DETAILS_CHANGED_META,
	PLAYER_CHANGED_TEAM: PLAYER_CHANGED_TEAM_META,
	PLAYER_LEFT_SQUAD: PLAYER_LEFT_SQUAD_META,
	SQUAD_DISBANDED: SQUAD_DISBANDED_META,
	SQUAD_DETAILS_CHANGED: SQUAD_DETAILS_CHANGED_META,
	SQUAD_RENAMED: SQUAD_RENAMED_META,
	PLAYER_JOINED_SQUAD: PLAYER_JOINED_SQUAD_META,
	PLAYER_PROMOTED_TO_LEADER: PLAYER_PROMOTED_TO_LEADER_META,
	PLAYER_PROMOTED_TO_COMMANDER: PLAYER_PROMOTED_TO_COMMANDER_META,
	PLAYER_KICKED: PLAYER_KICKED_META,
	POSSESSED_ADMIN_CAMERA: POSSESSED_ADMIN_CAMERA_META,
	UNPOSSESSED_ADMIN_CAMERA: UNPOSSESSED_ADMIN_CAMERA_META,
	PLAYER_BANNED: PLAYER_BANNED_META,
	PLAYER_WARNED: PLAYER_WARNED_META,
	PLAYER_DIED: PLAYER_DIED_META,
	PLAYER_WOUNDED: PLAYER_WOUNDED_META,
	PLAYER_REVIVED: PLAYER_REVIVED_META,
	VEHICLE_DESTROYED: VEHICLE_DESTROYED_META,
	VEHICLE_DAMAGED: VEHICLE_DAMAGED_META,
	PLAYER_VEHICLE_CHANGED: PLAYER_VEHICLE_CHANGED_META,
	DEPLOYABLE_DESTROYED: DEPLOYABLE_DESTROYED_META,
	FOB_RADIO_DAMAGED: FOB_RADIO_DAMAGED_META,
	TEAMS_POLLED_UPDATE: TEAMS_POLLED_UPDATE_META,
	TICKETS_CHANGED: TICKETS_CHANGED_META,
	QUEUE_CHANGED: QUEUE_CHANGED_META,
	FLAG_CAPTURED: FLAG_CAPTURED_META,
	FLAG_NEUTRALIZED: FLAG_NEUTRALIZED_META,
	FLAG_CAPTURE_INFERRED: FLAG_CAPTURE_INFERRED_META,
	FOB_RADIO_LOST_INFERRED: FOB_RADIO_LOST_INFERRED_META,
	// checked per key rather than against one widened EventMeta, so a declaration whose extractor reads a field
	// its own event does not have fails here
} satisfies { [K in Event['type']]: EventMeta<Extract<Event<AnyPlayer>, { type: K }>> }

// Reconstructs an event from a row and validates the payload blob against its schema. Returns null (rather than
// throwing) for rows that don't parse, mirroring AppEvents.fromRow: the table is append-only and accumulates
// old-shaped rows across schema changes, and one bad row shouldn't break a whole match's feed. Callers filter nulls.
//
// Note the stakes differ from the app-event audit log: server events are replayed to rebuild match state, so a
// dropped RESET/PLAYER_CONNECTED silently skews a roster rather than just hiding a line. That's the argument for
// keeping these schemas permissive about fields the data never guaranteed (see `adminGroups`) instead of tightening
// them and dropping history. Anything dropped here is logged by the callers.
export type EventRowParseResult = { code: 'ok'; event: Event } | { code: 'err:unparseable'; error: string }

export function parseEventRow(row: SchemaModels.ServerEvent): EventRowParseResult {
	let payload: unknown
	try {
		payload = superjson.deserialize(row.data as any, { inPlace: true })
	} catch (err) {
		return { code: 'err:unparseable', error: `payload did not deserialize: ${String(err)}` }
	}
	if (row.type === 'PLAYER_DIED' || row.type === 'PLAYER_WOUNDED') upgradeWoundedOrDiedPayload(row.type, payload as LegacyWoundedOrDied)
	const candidate = {
		...(payload as object),
		id: row.id,
		type: row.type,
		time: row.time.getTime(),
		matchId: row.matchId,
	}
	const parsed = EventSchema.safeParse(candidate)
	return parsed.success
		? { code: 'ok', event: parsed.data as Event }
		: { code: 'err:unparseable', error: ZodUtils.summarizeIssues(parsed.error) }
}

type LegacyWoundedOrDied = {
	weapon?: string | null
	damageSource?: string | null
	damage?: number
	deathVariant?: SM.LogEvents.DeathVariant
}

// Rows written before damageSource and deathVariant existed carry `weapon`, and a death from wounds logged its damage
// unsigned, as 300. Archived matches keep that shape in their blobs, so the upgrade happens on read rather than in a
// migration. Mutates in place: the payload was just deserialized for this call.
function upgradeWoundedOrDiedPayload(type: 'PLAYER_DIED' | 'PLAYER_WOUNDED', payload: LegacyWoundedOrDied) {
	if (!('weapon' in payload)) return
	payload.damageSource = payload.weapon ?? null
	delete payload.weapon
	if (type !== 'PLAYER_DIED') return
	// a death from wounds names the victim's soldier pawn as its cause, where a 300-damage kill names a weapon
	if (-(payload.damage ?? 0) === SM.LogEvents.DIED_OF_WOUNDS_DAMAGE && payload.damageSource?.startsWith('BP_Soldier')) {
		payload.damage = SM.LogEvents.DIED_OF_WOUNDS_DAMAGE
		payload.deathVariant = 'diedOfWounds'
	} else {
		payload.deathVariant = 'killed'
	}
}

export function fromEventRow(row: SchemaModels.ServerEvent): Event | null {
	const res = parseEventRow(row)
	return res.code === 'ok' ? res.event : null
}

// The batch counterpart to fromEventRow, for the usual case of reading a match's events. Drops are always logged
// with the offending row ids and parse errors: an unparseable row here means replayed state silently disagrees with
// what actually happened, which is worth a look even though it can't be allowed to break the read.
export function fromEventRows(ctx: CS.Log, rows: SchemaModels.ServerEvent[]): Event[] {
	const events: Event[] = []
	const dropped: { id: number; type: string; error: string }[] = []
	for (const row of rows) {
		const res = parseEventRow(row)
		if (res.code === 'ok') events.push(res.event)
		else dropped.push({ id: row.id, type: row.type, error: res.error })
	}
	if (dropped.length > 0) {
		ctx.log.warn({ dropped }, 'dropped %d unparseable server-event row(s)', dropped.length)
	}
	return events
}

// The registry is keyed by event type, so reading it with an event narrowed only to the union gives a union of
// metas whose extractors cannot be called directly. Widening happens here, once: every declaration above is
// checked against its own event type, which is where a mistake would otherwise go unnoticed.
function metaOf(event: Event<AnyPlayer>): EventMeta<Event<AnyPlayer>> {
	return EVENT_META[event.type] as EventMeta<Event<AnyPlayer>>
}

export function* iterAssocLayerIds(event: Event<AnyPlayer>): Generator<readonly [L.LayerId, LayerAssocKind]> {
	yield* iterAssocLayers(metaOf(event), event)
}

// The event as it is persisted: every layer id as canonical text, which is all a dense id can be written as. Covers
// exactly the event types whose metas name layers.
export function withStoredLayerIds<E extends NewEvent>(event: E): E {
	switch (event.type) {
		case 'MAP_SET':
		case 'NEW_GAME':
			return { ...event, layerId: L.toLayerText(event.layerId) }
		case 'ROUND_ENDED':
			return event.action?.type === 'AdminChangeLayer'
				? { ...event, action: { ...event.action, layerId: L.toLayerText(event.action.layerId) } }
				: event
		default:
			return event
	}
}

export function* iterAssocPlayers(event: Event<SM.PlayerId | SM.Player>) {
	for (const playerMeta of metaOf(event).players) {
		for (const player of iterAssocValues(playerMeta.get(event))) {
			yield [player, playerMeta.assocType] as const
		}
	}
}

export function* iterAssocPlayerIds(event: Event<SM.Player | SM.PlayerId>) {
	for (const [player, assocType] of iterAssocPlayers(event)) {
		if (typeof player === 'object') {
			yield [SM.PlayerIds.getPlayerId(player.ids), assocType] as const
		} else {
			yield [player, assocType] as const
		}
	}
}

// ctx is null on display-only paths (client selectors) that have no logger; persistence paths must pass one so a
// dropped squad object is never silent (its squads row would never be written, and every later event referencing
// its uniqueId would fail its FK).
export function* iterAssocUniqueSquads(ctx: CS.Log | null, event: Event): Generator<SM.UniqueSquad | number> {
	for (const squadMeta of metaOf(event).squads) {
		for (const squad of iterAssocValues(squadMeta.get(event))) {
			if (typeof squad === 'number') {
				yield squad
				continue
			}
			const parseRes = SM.UniqueSquadSchema.safeParse(squad)
			if (!parseRes.success) {
				ctx?.log.error(
					{ err: parseRes.error, value: squad },
					'iterAssocUniqueSquads: dropping squad that failed UniqueSquadSchema parse (event %d %s)',
					event.id,
					event.type,
				)
				continue
			}
			yield parseRes.data
		}
	}
}

export function* iterAssocSquadUniqueIds(ctx: CS.Log | null, event: Event): Generator<number> {
	for (const squad of iterAssocUniqueSquads(ctx, event)) {
		if (typeof squad === 'object') {
			yield squad.uniqueId
		} else {
			yield squad
		}
	}
}
