import type { ServerEventPlayerAssocType } from '$root/drizzle/enums'
import * as Arr from '@/lib/array-utils'
import * as Gen from '@/lib/generator-utils'
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import * as AppEvents from '@/models/app-events.models'
import * as CS from '@/models/context-shared.models'
import * as MH from '@/models/match-history.models'
import { t } from '@/models/messages.models'
import { applyEventTeamMutations } from '@/models/pending-events.models'
import * as SDoc from '@/models/schema-docs.models'
import * as SE from '@/models/server-events.models'
import * as SM from '@/models/squad.models'
import { baseLogger } from '@/systems/logger.client'

export type PlayerRef = string

export type Channel = SM.ChatChannelType

export type SyncedEvent = {
	// for the client this means that we're up-to-date with the server and we can start displaying the events
	type: 'SYNCED'
	time: number
}

// tells client that we should reset the state
export type InitEvent = {
	type: 'INIT'
	time: number
	serverId: string
}

export type ConnectionErrorCode = 'CONNECTION_LOST' | 'RECONNECT_FAILED'
export type ConnectionErrorEvent = {
	type: 'CONNECTION_ERROR'
	code: ConnectionErrorCode
	time: number
}

export type ReconnectedEvent = {
	type: 'CHAT_RECONNECTED'
	resumedEventId: null | number
}

export type LifecycleEvent = SyncedEvent | ConnectionErrorEvent | ReconnectedEvent | InitEvent

export type PlayerStats = {
	kills: number
	wounds: number
	deaths: number
	teamkills: number
}

export type PlayerStatsMap = Record<SM.PlayerId, PlayerStats>

export type StatsSortScope = 'players' | 'squads'

export const STAT_METRICS = ['kills', 'wounds', 'deaths', 'kd', 'wd'] as const
export type StatMetric = (typeof STAT_METRICS)[number]

// A ratio with no deaths ranks above any with deaths, as Str.formatRatio displays it as infinite.
function ratioForSort(numerator: number, deaths: number) {
	if (deaths === 0) return numerator > 0 ? Number.POSITIVE_INFINITY : 0
	return numerator / deaths
}

export function statForSort(stats: PlayerStats | undefined, metric: StatMetric): number {
	if (!stats) return 0
	switch (metric) {
		case 'kills':
		case 'wounds':
		case 'deaths':
			return stats[metric]
		case 'kd':
			return ratioForSort(stats.kills, stats.deaths)
		case 'wd':
			return ratioForSort(stats.wounds, stats.deaths)
		default:
			assertNever(metric)
	}
}

// How the historical teams view orders each team. 'squads' keeps players under their squads and orders the squads by
// their summed stats; 'players' lists a team's players in one run. 'default' is squad number, then name.
export type HistoricalTeamsSort = {
	scope: StatsSortScope
	key: 'default' | 'name' | 'time' | StatMetric
	desc: boolean
}

export const DEFAULT_HISTORICAL_TEAMS_SORT: HistoricalTeamsSort = { scope: 'squads', key: 'default', desc: false }

export function sumPlayerStats(stats: Iterable<PlayerStats>): PlayerStats {
	const sum = { kills: 0, wounds: 0, deaths: 0, teamkills: 0 }
	for (const s of stats) {
		sum.kills += s.kills
		sum.wounds += s.wounds
		sum.deaths += s.deaths
		sum.teamkills += s.teamkills
	}
	return sum
}

export type InterpolableState = {
	// the live roster: only players currently connected
	players: Map<SM.PlayerId, SM.Player>
	// everyone who has taken part in the current match, including players who have since disconnected. Reset at match
	// boundaries alongside playerStats, whose keys it is the domain of.
	recentPlayers: Map<SM.PlayerId, SM.RecentPlayer>
	// the live squads: only squads that currently exist, by uniqueId
	squads: Map<number, SM.UniqueSquad>
	// every squad instance that has existed in the current match, including disbanded ones. Same bargain as
	// recentPlayers: keyed by uniqueId, which is stable for the lifetime of an instance.
	recentSquads: Map<number, SM.RecentSquad>
	// per-match combat stats, keyed by recent player id. kept separate from the player records rather than stored on
	// them, so a player who reconnects mid-match keeps the score they built up before dropping.
	playerStats: PlayerStatsMap
	// players currently in admin camera, tracked from POSSESSED/UNPOSSESSED_ADMIN_CAMERA. kept separate from players
	// since the roster is replaced wholesale by the teams poll, which knows nothing about admin camera
	adminCamPlayerIds: SM.PlayerId[]
}

export namespace InterpolableState {
	type Collection = keyof InterpolableState

	// the collections a batch has already copied, and may therefore write in place
	const batchOwned = new WeakMap<InterpolableState, Set<Collection>>()

	/**
	 * The state to apply one batch of events to, copy-on-write. Each collection stays shared with `state` until the
	 * batch first writes it, so a collection the batch leaves alone keeps its identity, and so does every selector
	 * reading it. The entries inside are always shared: every mutation replaces a player, squad or stat line rather
	 * than writing through one.
	 *
	 * A state that never went through here (the server's, a replay's) has no previous version anyone reads, so its
	 * collections are written in place.
	 */
	export function beginBatch(state: InterpolableState): InterpolableState {
		const next = { ...state }
		batchOwned.set(next, new Set())
		return next
	}

	// `state[key]`, safe to write: copied first if this batch has not written it yet
	export function writable<K extends Collection>(state: InterpolableState, key: K): InterpolableState[K] {
		const owned = batchOwned.get(state)
		if (!owned || owned.has(key)) return state[key]
		owned.add(key)
		state[key] = copyCollection(state[key]) as InterpolableState[K]
		return state[key]
	}

	// swaps in a collection the caller built, which is the batch's own to write from then on
	export function replace<K extends Collection>(state: InterpolableState, key: K, value: InterpolableState[K]) {
		state[key] = value
		batchOwned.get(state)?.add(key)
	}

	function copyCollection(collection: InterpolableState[Collection]): InterpolableState[Collection] {
		if (collection instanceof Map) return new Map(collection as Map<unknown, unknown>) as InterpolableState[Collection]
		if (Array.isArray(collection)) return [...collection]
		return { ...collection }
	}

	// a view of the roster for applyEventTeamMutations, which copies each collection only once it is reached for
	export function writableTeams(state: InterpolableState): SM.LiveTeams {
		return {
			get players() {
				return writable(state, 'players')
			},
			get squads() {
				return writable(state, 'squads')
			},
		}
	}

	// records a player as having taken part in the current match, refreshing the ids/admin status of an existing entry.
	// A poll that reported nothing new about them -- the common case, since a details change is usually a role or a
	// squad -- leaves the entry alone rather than rebuilding it.
	export function recordRecentPlayer(state: InterpolableState, player: SM.RecentPlayer) {
		const id = SM.PlayerIds.getPlayerId(player.ids)
		const existing = state.recentPlayers.get(id)
		if (existing && SM.recentPlayerUnchanged(existing, player)) return
		writable(state, 'recentPlayers').set(id, SM.toRecentPlayer(player))
	}

	export function findRecentPlayer(state: InterpolableState, id: SM.PlayerIds.Ref) {
		return state.recentPlayers.get(SM.PlayerIds.normalizeToPlayerId(id as SM.PlayerIds.EosIdQueryOrPlayerId))
	}

	// records a squad instance as having existed in the current match, refreshing an existing entry (e.g. a rename).
	export function recordRecentSquad(state: InterpolableState, squad: SM.RecentSquad) {
		const existing = state.recentSquads.get(squad.uniqueId)
		if (
			existing &&
			existing.squadId === squad.squadId &&
			existing.squadName === squad.squadName &&
			existing.creator === squad.creator &&
			existing.teamId === squad.teamId
		) {
			return
		}
		writable(state, 'recentSquads').set(squad.uniqueId, SM.toRecentSquad(squad))
	}

	export function findRecentSquad(state: InterpolableState, uniqueSquadId: number) {
		return state.recentSquads.get(uniqueSquadId)
	}
}

// an app (audit) event wrapped for the feed. wrapped so its inner type (e.g. PLAYER_WARNED, which collides
// with the server event of the same name) doesn't clash with the SE.Event `type` discriminant.
export type AppFeedEvent = { type: 'APP_EVENT'; appEvent: AppEvents.AppEvent }

export type Event = SE.Event | AppFeedEvent

// a structured description of who a warn targeted, computed against the interpolated state so the UI can render a
// concise summary ("all admins", "everyone on Team 1", "Squad Alpha, Bravo and 3 other players") instead of a raw count
export type WarnSummary =
	| { type: 'everyone' }
	| { type: 'all-admins' }
	| { type: 'teams'; teamIds: SM.TeamId[] }
	| { type: 'squads'; squads: { uniqueId: number; squadName: string; teamId: SM.TeamId }[]; otherPlayerCount: number }
	| { type: 'players' } // no meaningful grouping; render an inline name list or a plain count

// a feed entry for an app event, enriched with resolved players and the collapsed server events attributed
// to it (e.g. the individual PLAYER_WARNED server events aggregated under one warnAll entry)
export type EnrichedAppEvent = {
	type: 'APP_EVENT'
	id: AppEvents.AppEventId
	time: number
	matchId: number | null
	appEvent: AppEvents.AppEvent
	// resolved from appEvent.targets against the interpolated state (best-effort)
	targetPlayers: SM.Player[]
	// resolved acting player when the actor is an in-game user (e.g. an external admin who changed the layer)
	actorPlayer?: SM.Player
	// structured grouping of the targets for the summary line (PLAYER_WARNED only; else 'players')
	warnSummary: WarnSummary
	// individual server events attributed to this app event, collapsed under it (e.g. the PLAYER_WARNED /
	// PLAYER_LEFT_SQUAD / PLAYER_CHANGED_TEAM events a bulk action fanned out into)
	collapsed: EventEnriched[]
	// unique (instance) ids of the squads this action targeted, resolved at event time from the target players' squads
	// (plus the squad a squad-typed action, e.g. disband/rename, names directly). Lets the squad feed attribute an
	// admin action to the exact squad instance rather than by flat player membership.
	targetSquadIds: number[]
}

// a chat message enriched with the resolved author and, when the author was in a squad at send time, that squad's
// unique (instance) id. Squad-channel messages are already tied to a squad via channel.uniqueId; this covers team/all
// chat so the squad feed can attribute it to the exact squad the author belonged to at that moment.
export type EnrichedChatMessage = SE.ChatMessage<SM.Player> & { authorSquadId?: number }

// a warn enriched with the resolved player and, when that player was in a squad at warn time, that squad's unique id.
export type EnrichedWarn = SE.PlayerWarned<SM.Player> & { targetSquadId?: number }

// a map set enriched with the in-game admin who performed it, when the log named one and they're still on the roster
export type EnrichedMapSet = SE.MapSet & { actorPlayer?: SM.Player }

// a round end enriched with the in-game admin who ended it, when one did
export type EnrichedRoundEnded = SE.RoundEnded & { actorPlayer?: SM.Player }

/** A feed event enriched with relevant data. Open: new members may be added without a breaking plugin API bump (see API_VERSION). */
export type EventEnriched =
	| EnrichedAppEvent
	| NoopEvent
	| EnrichedMapSet
	| SE.IngameVoteStarted
	| SE.NewGame
	| SE.Reset
	| SE.RconConnected
	| SE.RconDisconnected
	| EnrichedRoundEnded
	| SE.PlayerConnected<SM.Player>
	| SE.PlayerReconciled<SM.Player>
	| SE.PlayerDisconnected<SM.Player>
	| SE.PlayerDetailsChanged<SM.Player>
	| (SE.SquadDetailsChanged & { squad: SM.UniqueSquad; prevDetails: SE.SquadDetailsChanged['details'] })
	| (SE.SquadRenamed & { squad: SM.UniqueSquad })
	| (SE.PlayerChangedTeam<SM.Player> & { prevTeamId: SM.TeamId | null })
	| (SE.PlayerJoinedSquad<SM.Player> & { squad: SM.UniqueSquad })
	| (SE.PlayerPromotedToLeader<SM.Player> & { squad: SM.UniqueSquad })
	| (SE.PlayerPromotedToCommander<SM.Player> & { squad: SM.UniqueSquad })
	| SE.TeamsPolledUpdate
	| SE.TicketsChanged
	| SE.QueueChanged
	| SE.FlagCaptured
	| SE.FlagNeutralized
	| SE.FlagCaptureInferred
	| SE.FobRadioLostInferred
	| (SE.SquadDisbanded & { squad: SM.UniqueSquad })
	| (SE.PlayerLeftSquad<SM.Player> & { wasLeader: boolean; squad: SM.UniqueSquad })
	| (SE.SquadCreated & { creator: SM.Player; squad: SM.UniqueSquad })
	| EnrichedWarn
	| SE.PlayerBanned<SM.Player>
	| SE.PlayerKicked<SM.Player>
	| SE.PossessedAdminCamera<SM.Player>
	| SE.UnpossessedAdminCamera<SM.Player>
	| EnrichedChatMessage
	| (SE.AdminBroadcast & { player?: SM.Player })
	| SE.PlayerDied<SM.Player>
	| SE.PlayerWounded<SM.Player>
	| SE.PlayerRevived<SM.Player>
	| SE.VehicleDestroyed<SM.Player>
	| SE.VehicleDamaged<SM.Player>
	| SE.PlayerVehicleChanged<SM.Player>
	| SE.DeployableDestroyed<SM.Player>
	| SE.FobRadioDamaged<SM.Player>
	| Burst

// Why the event drew nothing. 'unresolved' is a replay that could not name the event's players (see
// reviveNoops); 'suppressed' is a configured pattern deliberately keeping it out of the feed. Readers that
// stand something in for a dropped event have to tell the two apart.
export type NoopCause = 'unresolved' | 'suppressed'

export type NoopEvent = {
	type: 'NOOP'
	reason: string
	cause: NoopCause
	id: number
	time: number
	matchId: number
	originalEvent: Event
}

// Events of one kind that repeat in a burst, such as one admin warning a list of players or one gunner hitting a
// vehicle over and over. The feed shows a burst as one entry (see createBurstGrouper). Never held in a ChatState's
// buffer: grouping happens after a feed's filters, so the buffer's readers each see every event.
export type Burst = {
	type: 'BURST'
	// the first member's, so the row keeps its identity as members join
	id: number
	time: number
	matchId: number
} & BurstMembers

type BurstableEvents = {
	PLAYER_WARNED: EnrichedWarn
	PLAYER_WOUNDED: SE.PlayerWounded<SM.Player>
	PLAYER_DIED: SE.PlayerDied<SM.Player>
	VEHICLE_DAMAGED: SE.VehicleDamaged<SM.Player>
	VEHICLE_DESTROYED: SE.VehicleDestroyed<SM.Player>
	DEPLOYABLE_DESTROYED: SE.DeployableDestroyed<SM.Player>
	FOB_RADIO_DAMAGED: SE.FobRadioDamaged<SM.Player>
}
export type BurstKind = keyof BurstableEvents
// in arrival order, always two or more
export type BurstMembers = { [K in BurstKind]: { kind: K; events: BurstableEvents[K][] } }[BurstKind]

// The other half of ServerEvent's switch (server-event.tsx): each entry decides, from the event alone, whether that
// renderer draws anything. Every `return null` in the component that depends only on the event is mirrored here, and
// the feed filters on it (see showEventInFeed) so an entry that draws nothing is never mounted. Half a busy match's
// entries are roster bookkeeping the feed does not show, and mounting them costs more than everything else on the
// client put together.
//
// Only conditions the event answers by itself belong here. ROUND_ENDED draws nothing until its match reaches
// post-game, which the event cannot know and which changes after the event is buffered, so that stays in the
// component.
const RENDERS_IN_FEED = {
	CHAT_MESSAGE: (event) => event.player.teamId !== null,
	ADMIN_BROADCAST: () => true,
	PLAYER_CONNECTED: () => true,
	// roster backfill from the teams poll -- state only, never surfaced
	PLAYER_RECONCILED: () => false,
	PLAYER_DISCONNECTED: () => true,
	POSSESSED_ADMIN_CAMERA: () => true,
	UNPOSSESSED_ADMIN_CAMERA: () => true,
	PLAYER_KICKED: () => true,
	SQUAD_CREATED: () => true,
	PLAYER_BANNED: () => true,
	PLAYER_WARNED: () => true,
	BURST: () => true,
	// an audit-only MAP_SET repeats the layer its QUEUE_UPDATED already named
	APP_EVENT: (event) => !(event.appEvent.type === 'MAP_SET' && event.appEvent.reason === 'queue-updated'),
	NEW_GAME: () => true,
	// reseeds the roster for a boundary NEW_GAME has already announced
	RESET: () => false,
	ROUND_ENDED: () => true,
	PLAYER_DETAILS_CHANGED: () => false,
	// the only detail with a line of its own is the lock, and only when it actually changed
	SQUAD_DETAILS_CHANGED: (event) => event.details.locked !== undefined && event.details.locked !== event.prevDetails.locked,
	SQUAD_RENAMED: () => true,
	PLAYER_CHANGED_TEAM: () => true,
	PLAYER_LEFT_SQUAD: () => true,
	SQUAD_DISBANDED: () => true,
	PLAYER_JOINED_SQUAD: () => true,
	PLAYER_PROMOTED_TO_LEADER: () => true,
	PLAYER_PROMOTED_TO_COMMANDER: () => true,
	TEAMS_POLLED_UPDATE: () => false,
	// drawn by the scoreline and Match History instead
	TICKETS_CHANGED: () => false,
	// drawn by the population chart instead
	QUEUE_CHANGED: () => false,
	FLAG_CAPTURED: () => true,
	FLAG_NEUTRALIZED: () => true,
	FLAG_CAPTURE_INFERRED: () => true,
	FOB_RADIO_LOST_INFERRED: () => true,
	PLAYER_DIED: () => true,
	PLAYER_WOUNDED: () => true,
	PLAYER_REVIVED: () => true,
	VEHICLE_DESTROYED: () => true,
	VEHICLE_DAMAGED: () => true,
	PLAYER_VEHICLE_CHANGED: (event) => event.from !== null || event.to !== null,
	DEPLOYABLE_DESTROYED: () => true,
	FOB_RADIO_DAMAGED: () => true,
	MAP_SET: () => true,
	INGAME_VOTE_STARTED: (event) => event.container === 'Vote_NextLayer',
	RCON_CONNECTED: () => true,
	RCON_DISCONNECTED: () => true,
	NOOP: () => false,
} satisfies { [T in EventEnriched['type']]: (event: Extract<EventEnriched, { type: T }>) => boolean }

/**
 * Wire form for a batch of enriched events.
 *
 * Enrichment embeds a whole player object per event, so a busy match sends the same ~160 people several thousand
 * times: two thirds of the payload, and that many objects for the client to allocate. Interpolation hands the same
 * object to every event that mentions a player until something about them changes, so hoisting them into a shared
 * table keyed on object identity -- a Map lookup per field, never a structural comparison -- collapses most of it.
 *
 * Which fields hold one is fixed per event type (FIELDS below), so encoding touches those and nothing else rather
 * than walking each event. Decoding hands the client back the same sharing, so a player is one object there too.
 */
export namespace Wire {
	type Fields = {
		// keys holding a single SM.Player, or nothing
		players?: readonly string[]
		// keys holding an SM.Player[]
		playerLists?: readonly string[]
		// keys holding a single SM.UniqueSquad
		squads?: readonly string[]
		// keys holding an SM.UniqueTeams, i.e. a roster of both
		rosters?: readonly string[]
		// keys holding an EventEnriched[], encoded recursively
		nested?: readonly string[]
	}

	// Exhaustive over the union so a new event type has to declare what it embeds, even if that is nothing.
	// Exported for the history results revival of NOOPed events, which puts players back on the same fields.
	export const FIELDS = {
		CHAT_MESSAGE: { players: ['player'] },
		ADMIN_BROADCAST: { players: ['player'] },
		PLAYER_CONNECTED: { players: ['player'] },
		PLAYER_RECONCILED: { players: ['player'] },
		PLAYER_DISCONNECTED: { players: ['player'] },
		PLAYER_DETAILS_CHANGED: { players: ['player'] },
		PLAYER_CHANGED_TEAM: { players: ['player'] },
		PLAYER_WARNED: { players: ['player'] },
		PLAYER_BANNED: { players: ['player'] },
		PLAYER_KICKED: { players: ['player'] },
		POSSESSED_ADMIN_CAMERA: { players: ['player'] },
		UNPOSSESSED_ADMIN_CAMERA: { players: ['player'] },
		PLAYER_JOINED_SQUAD: { players: ['player'], squads: ['squad'] },
		PLAYER_LEFT_SQUAD: { players: ['player'], squads: ['squad'] },
		PLAYER_PROMOTED_TO_LEADER: { players: ['player'], squads: ['squad'] },
		PLAYER_PROMOTED_TO_COMMANDER: { players: ['player'], squads: ['squad'] },
		SQUAD_CREATED: { players: ['creator'], squads: ['squad'] },
		SQUAD_DISBANDED: { squads: ['squad'] },
		SQUAD_DETAILS_CHANGED: { squads: ['squad'] },
		SQUAD_RENAMED: { squads: ['squad'] },
		PLAYER_DIED: { players: ['victim', 'attacker'] },
		PLAYER_WOUNDED: { players: ['victim', 'attacker'] },
		PLAYER_REVIVED: { players: ['reviver', 'revived'] },
		VEHICLE_DESTROYED: { players: ['attacker'], playerLists: ['crew'] },
		VEHICLE_DAMAGED: { players: ['attacker'] },
		PLAYER_VEHICLE_CHANGED: { players: ['player'] },
		DEPLOYABLE_DESTROYED: { players: ['attacker'] },
		FOB_RADIO_DAMAGED: { players: ['attacker'] },
		MAP_SET: { players: ['actorPlayer'] },
		ROUND_ENDED: { players: ['actorPlayer'] },
		APP_EVENT: { players: ['actorPlayer'], playerLists: ['targetPlayers'], nested: ['collapsed'] },
		BURST: { nested: ['events'] },
		NEW_GAME: { rosters: ['state'] },
		RESET: { rosters: ['state'] },
		TEAMS_POLLED_UPDATE: {},
		TICKETS_CHANGED: {},
		QUEUE_CHANGED: {},
		FLAG_CAPTURED: {},
		FLAG_NEUTRALIZED: {},
		FLAG_CAPTURE_INFERRED: {},
		FOB_RADIO_LOST_INFERRED: {},
		INGAME_VOTE_STARTED: {},
		RCON_CONNECTED: {},
		RCON_DISCONNECTED: {},
		NOOP: {},
	} satisfies Record<EventEnriched['type'], Fields>

	// an event type with nothing to hoist crosses the wire untouched, so a match's several hundred teams polls cost
	// neither a copy on the way out nor one on the way back
	const HOISTS = new Set(
		Object.entries(FIELDS)
			.filter(([, f]) => Object.keys(f).length > 0)
			.map(([type]) => type),
	)

	export type Batch = {
		players: SM.Player[]
		squads: SM.UniqueSquad[]
		// each event with the fields FIELDS names replaced by an index into the tables above. Opaque: decode is the
		// only thing that reads them.
		events: readonly unknown[]
	}

	type Interner<T> = (value: T) => number

	function interner<T extends object>(table: T[]): Interner<T> {
		const indices = new Map<T, number>()
		return (value) => {
			let index = indices.get(value)
			if (index === undefined) {
				index = table.push(value) - 1
				indices.set(value, index)
			}
			return index
		}
	}

	export function encode(events: readonly EventEnriched[]): Batch {
		const players: SM.Player[] = []
		const squads: SM.UniqueSquad[] = []
		const internPlayer = interner(players)
		const internSquad = interner(squads)

		function encodeEvent(event: EventEnriched): unknown {
			if (!HOISTS.has(event.type)) return event
			const fields: Fields = FIELDS[event.type]
			const out = { ...event } as Record<string, any>
			for (const key of fields.players ?? []) if (out[key]) out[key] = internPlayer(out[key])
			for (const key of fields.playerLists ?? []) if (out[key]) out[key] = out[key].map(internPlayer)
			for (const key of fields.squads ?? []) if (out[key]) out[key] = internSquad(out[key])
			for (const key of fields.rosters ?? []) {
				if (!out[key]) continue
				out[key] = { ...out[key], players: out[key].players.map(internPlayer), squads: out[key].squads.map(internSquad) }
			}
			for (const key of fields.nested ?? []) if (out[key]) out[key] = out[key].map(encodeEvent)
			return out
		}

		return { players, squads, events: events.map(encodeEvent) }
	}

	export function decode(batch: Batch): EventEnriched[] {
		const { players, squads } = batch

		function decodeEvent(encoded: unknown): EventEnriched {
			const event = encoded as EventEnriched
			if (!HOISTS.has(event.type)) return event
			const fields: Fields = FIELDS[event.type]
			const out = { ...event } as Record<string, any>
			for (const key of fields.players ?? []) if (typeof out[key] === 'number') out[key] = players[out[key]]
			for (const key of fields.playerLists ?? []) if (out[key]) out[key] = out[key].map((i: number) => players[i])
			for (const key of fields.squads ?? []) if (typeof out[key] === 'number') out[key] = squads[out[key]]
			for (const key of fields.rosters ?? []) {
				if (!out[key]) continue
				out[key] = {
					...out[key],
					players: out[key].players.map((i: number) => players[i]),
					squads: out[key].squads.map((i: number) => squads[i]),
				}
			}
			for (const key of fields.nested ?? []) if (out[key]) out[key] = out[key].map(decodeEvent)
			return out as EventEnriched
		}

		return batch.events.map(decodeEvent)
	}
}

export type ChatState = {
	// the current match's entries: a NEW_GAME drops every entry from another match
	eventBuffer: EventEnriched[]

	// bumped whenever eventBuffer changes other than by appending, so a reader that has already scanned a prefix of
	// it can tell whether that prefix still holds (see createBufferFilter)
	bufferEpoch: number

	// the state of the chat as of the last event
	interpolatedState: InterpolableState

	connectionError: ConnectionErrorEvent | null

	synced: boolean

	// the match of the latest RCON_CONNECTED that was not a reconnect. SLM missed whatever that match did before it,
	// so the match's per-player combat stats are incomplete.
	freshConnectionMatchId: number | null

	// the latest match's scoreline, counted an event at a time as the buffer fills
	combatTally: { matchId: number; stats: MH.MatchCombatStats } | null

	// the latest match's tickets, as its last TICKETS_CHANGED reported them
	liveTickets: { matchId: number; tickets: SM.Tickets } | null
}

export function getInitialInterpolatedState(): InterpolableState {
	return {
		players: new Map(),
		recentPlayers: new Map(),
		squads: new Map(),
		recentSquads: new Map(),
		playerStats: {},
		adminCamPlayerIds: [],
	}
}

export function getInitialChatState(): ChatState {
	return {
		interpolatedState: getInitialInterpolatedState(),
		eventBuffer: [],
		bufferEpoch: 0,
		synced: false,
		connectionError: null,
		freshConnectionMatchId: null,
		combatTally: null,
		liveTickets: null,
	}
}

// the epoch carries on across a reset, so a reader holding the old buffer's epoch can't mistake the new one for it
function resetChatState(state: ChatState) {
	const bufferEpoch = state.bufferEpoch + 1
	Object.assign(state, getInitialChatState())
	state.bufferEpoch = bufferEpoch
}

const chatLog: CS.Log = { ...CS.init(), log: baseLogger.child({ name: 'chat' }) }

export function handleEvent(state: ChatState, event: Event | LifecycleEvent, opts?: InterpolationOptions) {
	if (event.type === 'INIT') {
		resetChatState(state)
		return
	}
	if (event.type === 'SYNCED') {
		state.synced = true
		return
	}
	if (event.type === 'CONNECTION_ERROR') {
		state.connectionError = event
		return
	}
	if (event.type === 'CHAT_RECONNECTED') {
		state.connectionError = null
		const lastEvent = state.eventBuffer[state.eventBuffer.length - 1]
		if (!lastEvent || event.resumedEventId === lastEvent.id) {
			state.synced = false
			return
		}
		if (event.resumedEventId !== null) {
			throw new Error(`resumed from the wrong event id!`)
		}
		resetChatState(state)
		return
	}

	if (event.type === 'APP_EVENT') {
		const entry = enrichAppEvent(state.interpolatedState, event.appEvent)
		const reactedTo = AppEvents.reactedToServerEventId(event.appEvent)
		if (reactedTo !== undefined) {
			const index = state.eventBuffer.findLastIndex((buffered) => buffered.type !== 'APP_EVENT' && buffered.id === reactedTo)
			if (index !== -1) {
				entry.collapsed.push(...state.eventBuffer.splice(index, 1))
				state.bufferEpoch++
			}
		}
		state.eventBuffer.push(entry)
		return
	}

	const enriched = interpolateEvent(state.interpolatedState, event, opts)
	if (enriched.type === 'NEW_GAME') {
		dropOtherMatches(state, enriched.matchId)
	} else if (enriched.type === 'RCON_CONNECTED' && !enriched.reconnected) {
		state.freshConnectionMatchId = enriched.matchId
	} else if (enriched.type === 'PLAYER_DIED' || enriched.type === 'PLAYER_WOUNDED') {
		const tally = state.combatTally?.matchId === enriched.matchId ? state.combatTally : null
		const stats = MH.addCombatEvent(tally?.stats ?? MH.EMPTY_COMBAT_STATS, enriched)
		if (stats !== tally?.stats) state.combatTally = { matchId: enriched.matchId, stats }
	} else if (enriched.type === 'TICKETS_CHANGED') {
		state.liveTickets = { matchId: enriched.matchId, tickets: [enriched.team1Tickets, enriched.team2Tickets] }
	}
	// collapse any server event attributed to an app event (source={type:'event'}) into that app event's entry, so a
	// bulk action renders as one expandable summary. Falls back to a standalone entry if the app event isn't buffered.
	const src = (enriched as { source?: { type: string; id?: AppEvents.AppEventId } }).source
	if (src?.type === 'event' && src.id !== undefined) {
		const attributedTo = src.id
		const appEntry = findAppEntry(state.eventBuffer, attributedTo)
		if (appEntry) {
			appEntry.collapsed.push(enriched)
			state.bufferEpoch++
			return
		}
	}
	state.eventBuffer.push(enriched)
}

// The live buffer only ever holds the current match: every reader of it wants that match alone, and a past match is
// read from its history. A NEW_GAME's own match can have entries ahead of it, such as the RCON_CONNECTED that found it.
function dropOtherMatches(state: ChatState, matchId: number) {
	const kept = state.eventBuffer.filter((entry) => entry.matchId === matchId)
	if (kept.length !== state.eventBuffer.length) {
		state.eventBuffer = kept
		state.bufferEpoch++
	}
	if (state.freshConnectionMatchId !== matchId) state.freshConnectionMatchId = null
	if (state.combatTally && state.combatTally.matchId !== matchId) state.combatTally = null
	if (state.liveTickets && state.liveTickets.matchId !== matchId) state.liveTickets = null
}

// searched from the end: the app event a server event is attributed to is almost always among the latest entries
function findAppEntry(buffer: EventEnriched[], id: AppEvents.AppEventId): EnrichedAppEvent | undefined {
	for (let i = buffer.length - 1; i >= 0; i--) {
		const entry = buffer[i]
		if (entry.type === 'APP_EVENT' && entry.id === id) return entry
	}
	return undefined
}

// Interleaves app events into a stream of server events for replay through handleEvent. The server events keep the
// order they were given in (their id order, which is the order they were interpolated in -- their recorded times are
// log timestamps and are not monotonic, so sorting the whole lot by time desynchronizes the roster interpolation).
// An app event is placed before the first server event it precedes in time, and always before any server event
// attributed to it, since handleEvent can only collapse an attributed server event onto an entry already in the buffer.
export function mergeAppEvents(serverEvents: SE.Event[], appEvents: AppEvents.AppEvent[]): (SE.Event | AppFeedEvent)[] {
	const pending = [...appEvents].sort((a, b) => a.time - b.time)
	const pendingIndex = new Map<AppEvents.AppEventId, number>()
	for (let i = pending.length - 1; i >= 0; i--) pendingIndex.set(pending[i].id, i)
	const merged: (SE.Event | AppFeedEvent)[] = []
	let next = 0
	for (const event of serverEvents) {
		const source = (event as { source?: { type: string; id?: AppEvents.AppEventId } }).source
		const attributedTo = source?.type === 'event' ? source.id : undefined
		let until = next
		while (until < pending.length && pending[until].time <= event.time) until++
		if (attributedTo !== undefined) {
			const attributionIndex = pendingIndex.get(attributedTo) ?? -1
			if (attributionIndex >= until) until = attributionIndex + 1
		}
		for (; next < until; next++) merged.push({ type: 'APP_EVENT', appEvent: pending[next] })
		merged.push(event)
	}
	for (; next < pending.length; next++) merged.push({ type: 'APP_EVENT', appEvent: pending[next] })
	return merged
}

// the id of the most recent server event in the buffer (skips app events, which have string ids and no
// numeric resume cursor). used to resume the chat stream on reconnect.
export function lastServerEventId(buffer: EventEnriched[]): number | undefined {
	for (let i = buffer.length - 1; i >= 0; i--) {
		const id = buffer[i].id
		if (typeof id === 'number') return id
	}
	return undefined
}

// The server events in a feed, in the order they happened. The buffer collapses server events attributed to an SLM
// action under that action's APP_EVENT entry, so those are pulled back out, and the sort restores chronology across
// that unfolding (server event ids are monotonic).
export function serverEventsInOrder(entries: readonly EventEnriched[]): EventEnriched[] {
	const flat: EventEnriched[] = []
	for (const entry of entries) {
		if (entry.type === 'APP_EVENT') flat.push(...entry.collapsed)
		else flat.push(entry)
	}
	return flat.sort((a, b) => a.time - b.time || (typeof a.id === 'number' && typeof b.id === 'number' ? a.id - b.id : 0))
}

const NO_ENTRIES: EventEnriched[] = []

/**
 * A filter over a live buffer that scans only the entries appended since its previous call. It rescans from the start
 * when the buffer changed some other way (see ChatState.bufferEpoch) or when any of `deps` changed, since `keep` is
 * assumed to close over them. The result keeps its identity until an entry is kept or dropped. With `groupBursts`, the
 * kept entries are folded into bursts as groupBursts does.
 */
export function createBufferFilter(opts: { groupBursts?: boolean } = {}) {
	let buffer: EventEnriched[] | null = null
	let epoch = -1
	let scanned = 0
	let lastDeps: readonly unknown[] = []
	let result = NO_ENTRIES
	let append = opts.groupBursts ? createBurstGrouper() : pushEntry
	return (state: ChatState, keep: (entry: EventEnriched) => boolean, deps: readonly unknown[]): EventEnriched[] => {
		if (
			state.eventBuffer !== buffer ||
			state.bufferEpoch !== epoch ||
			state.eventBuffer.length < scanned ||
			deps.length !== lastDeps.length ||
			deps.some((dep, i) => dep !== lastDeps[i])
		) {
			buffer = state.eventBuffer
			epoch = state.bufferEpoch
			lastDeps = deps
			scanned = 0
			result = NO_ENTRIES
			if (opts.groupBursts) append = createBurstGrouper()
		}
		const entries = state.eventBuffer
		let next: EventEnriched[] | null = null
		for (; scanned < entries.length; scanned++) {
			if (!keep(entries[scanned])) continue
			next ??= result.slice()
			append(next, entries[scanned])
		}
		if (next) result = next
		return result
	}
}

function pushEntry(out: EventEnriched[], entry: EventEnriched) {
	out.push(entry)
}

// how long after a burst's latest member another event can still join it
export const BURST_WINDOW_MS = 5_000

// Events with equal keys join one burst: one kind, from one actor, and alike in everything their burst's row shows
// once for all of them. Null for an event that never joins a burst. NUL separates the parts because none of them can
// contain it, so no two sets of parts spell the same key.
function burstKey(event: EventEnriched): string | null {
	switch (event.type) {
		case 'PLAYER_WARNED':
			return `${event.matchId}\u0000${event.type}\u0000${actionSourceKey(event.source)}\u0000${event.reason}`
		case 'PLAYER_WOUNDED':
		case 'PLAYER_DIED':
			// a suicide has no victims to list, and a death from wounds lands whenever its victim gives up
			if (!event.attacker || event.variant === 'suicide' || (event.type === 'PLAYER_DIED' && event.deathVariant === 'diedOfWounds')) {
				return null
			}
			return `${event.matchId}\u0000${event.type}\u0000${SM.PlayerIds.getPlayerId(event.attacker.ids)}\u0000${event.variant}\u0000${event.damageSource}`
		case 'VEHICLE_DAMAGED':
			return `${event.matchId}\u0000${event.type}\u0000${SM.PlayerIds.getPlayerId(event.attacker.ids)}\u0000${event.variant}\u0000${event.weapon}\u0000${event.vehicle.instanceId}`
		case 'FOB_RADIO_DAMAGED':
			// taking a radio down to minimum health gets a line of its own
			if (!event.attacker || event.bottomedOut) return null
			return `${event.matchId}\u0000${event.type}\u0000${SM.PlayerIds.getPlayerId(event.attacker.ids)}\u0000${event.variant}\u0000${event.weapon}\u0000${event.radio.instanceId}`
		case 'VEHICLE_DESTROYED':
		case 'DEPLOYABLE_DESTROYED':
			// a vehicle's crew finishing it is a crash, one at a time
			if (!event.attacker || event.variant === 'suicide') return null
			return `${event.matchId}\u0000${event.type}\u0000${SM.PlayerIds.getPlayerId(event.attacker.ids)}\u0000${event.variant}\u0000${event.cause}\u0000${event.weapon}`
		default:
			return null
	}
}

function actionSourceKey(source: SE.PlayerWarned['source']): string {
	if (!source) return 'none'
	switch (source.type) {
		case 'player':
			return `player:${SM.PlayerIds.getPlayerId(source.playerIds)}`
		case 'event':
			return `event:${source.id}`
		default:
			return source.type
	}
}

/**
 * Folds bursts into a feed's entries as they are appended in order: an event joins the burst of the latest entry
 * with its key when it lands within BURST_WINDOW_MS of that entry's latest member. Joining replaces the entry with
 * a new object in place, because the feed rebuilds a row only when its entry changes.
 */
export function createBurstGrouper() {
	// per key, where its latest entry sits in the output and when that entry's latest member happened
	const open = new Map<string, { index: number; lastTime: number }>()
	return (out: EventEnriched[], entry: EventEnriched) => {
		const key = burstKey(entry)
		if (key === null) {
			out.push(entry)
			return
		}
		const prev = open.get(key)
		if (prev && entry.time - prev.lastTime <= BURST_WINDOW_MS) {
			out[prev.index] = joinBurst(out[prev.index], entry)
			prev.lastTime = Math.max(prev.lastTime, entry.time)
			return
		}
		open.set(key, { index: out.length, lastTime: entry.time })
		out.push(entry)
	}
}

/** A feed's entries, in order, with their bursts folded (see createBurstGrouper). */
export function groupBursts(entries: readonly EventEnriched[]): EventEnriched[] {
	const out: EventEnriched[] = []
	const append = createBurstGrouper()
	for (const entry of entries) append(out, entry)
	return out
}

// `head` and `member` share a burst key, so they are of one kind
function joinBurst(head: EventEnriched, member: EventEnriched): Burst {
	if (head.type === 'BURST') return { ...head, events: [...head.events, member] } as Burst
	return { type: 'BURST', id: head.id as number, time: head.time, matchId: head.matchId, kind: head.type, events: [head, member] } as Burst
}

// the unique (instance) id of the squad a player is in per the interpolated state, or undefined if squadless
function playerSquadUniqueId(state: InterpolableState, player: SM.Player): number | undefined {
	if (player.squadId === null || player.teamId === null) return undefined
	return SM.findSquadForPlayer(state.squads, player)?.uniqueId
}

// resolves an eos id against the live roster, falling back to everyone who has taken part in this match. The fallback
// is what names the target of an action that removed them (a kick, a dropped teamswap) instead of printing their id.
function resolvePlayer(state: InterpolableState, playerId: SM.PlayerId): SM.Player | undefined {
	const live = state.players.get(playerId)
	if (live) return live
	const recent = InterpolableState.findRecentPlayer(state, { eos: playerId })
	return recent ? SM.fromRecentPlayer(recent) : undefined
}

function enrichAppEvent(state: InterpolableState, appEvent: AppEvents.AppEvent): EnrichedAppEvent {
	const targetPlayers = AppEvents.involvedPlayerIds(appEvent)
		.map((id) => resolvePlayer(state, id))
		.filter((p): p is SM.Player => !!p)
	const actorPlayer = appEvent.actor.type === 'ingame-user' ? resolvePlayer(state, appEvent.actor.playerId) : undefined

	const targetSquadIds = new Set<number>()
	// squad-typed actions name an in-game squad + team directly; resolve to the live instance (it still exists when the
	// action is recorded, as the resulting server events arrive afterwards)
	if (appEvent.type === 'SQUAD_DISBANDED' || appEvent.type === 'SQUAD_RENAMED') {
		const squad = SM.findSquadForPlayer(state.squads, { squadId: appEvent.squadId, teamId: appEvent.teamId })
		if (squad) targetSquadIds.add(squad.uniqueId)
	}
	for (const player of targetPlayers) {
		const uniqueId = playerSquadUniqueId(state, player)
		if (uniqueId !== undefined) targetSquadIds.add(uniqueId)
	}

	return {
		type: 'APP_EVENT',
		id: appEvent.id,
		time: appEvent.time,
		matchId: appEvent.matchId,
		appEvent,
		targetPlayers,
		actorPlayer,
		warnSummary: appEvent.type === 'PLAYER_WARNED' ? summarizeWarnTargets(state, targetPlayers) : { type: 'players' },
		collapsed: [],
		targetSquadIds: [...targetSquadIds],
	}
}

// naming this many squads or fewer beats any broader description of the same target set; past it the squad list is
// longer and less informative than "the entire server" / "both teams"
const SQUAD_SUMMARY_PREEMPT_LIMIT = 2

// classifies who a warn targeted against the current interpolated state, most-specific first. The renderer still
// prefers naming players directly for small sets; this drives the summary for larger ones.
function summarizeWarnTargets(state: InterpolableState, targets: SM.Player[]): WarnSummary {
	if (targets.length === 0) return { type: 'players' }
	const idOf = (p: SM.Player) => SM.PlayerIds.getPlayerId(p.ids)
	const targetIds = new Set(targets.map(idOf))
	// materialized once: this runs per warn, and every check below is a whole-roster pass anyway
	const players = [...state.players.values()]

	// squads warned in full, plus however many loose players remain
	const fullSquads: { uniqueId: number; squadName: string; teamId: SM.TeamId }[] = []
	let coveredBySquads = 0
	for (const squad of state.squads.values()) {
		const members = players.filter((p) => p.squadId === squad.squadId && p.teamId === squad.teamId)
		if (members.length > 0 && members.every((p) => targetIds.has(idOf(p)))) {
			fullSquads.push({ uniqueId: squad.uniqueId, squadName: squad.squadName, teamId: squad.teamId })
			coveredBySquads += members.length
		}
	}
	const squadSummary: WarnSummary | undefined =
		fullSquads.length > 0
			? { type: 'squads', squads: fullSquads, otherPlayerCount: Math.max(0, targets.length - coveredBySquads) }
			: undefined

	// a warn aimed at a squad stays described as that squad even when the squad happens to be the whole server or a
	// whole team, which is what a near-empty server makes of every squad warn. Requires the squads to account for
	// every target exactly, so a broader set that merely contains a full squad still gets the broader description.
	if (squadSummary && fullSquads.length <= SQUAD_SUMMARY_PREEMPT_LIMIT && coveredBySquads === targets.length) {
		return squadSummary
	}

	// everyone currently on the server
	if (players.length > 0 && players.every((p) => targetIds.has(idOf(p)))) return { type: 'everyone' }

	// exactly the set of admins present
	const admins = players.filter((p) => p.isAdmin)
	if (admins.length > 0 && targets.length === admins.length && admins.every((p) => targetIds.has(idOf(p)))) {
		return { type: 'all-admins' }
	}

	// one or both teams warned in full, with no targets outside those teams
	const fullTeams: SM.TeamId[] = []
	for (const teamId of [1, 2] as SM.TeamId[]) {
		const teamPlayers = players.filter((p) => p.teamId === teamId)
		if (teamPlayers.length > 0 && teamPlayers.every((p) => targetIds.has(idOf(p)))) fullTeams.push(teamId)
	}
	if (fullTeams.length > 0 && targets.every((p) => p.teamId !== null && fullTeams.includes(p.teamId))) {
		return { type: 'teams', teamIds: fullTeams }
	}

	return squadSummary ?? { type: 'players' }
}

const compiledPatternMap = new WeakMap<string[], RegExp[]>()

const SuppressionSchema = z.string().refine((s) => new RegExp(s))

export const ChatConfigSchema = z.object({
	warnSuppressionPatterns: z
		.array(SuppressionSchema)
		.prefault([])
		.meta(
			SDoc.of({
				label: t('Warn Suppression Patterns'),
				description: t(
					"Regular expressions matched against a warn's text. A warn matching any of them is left out of the live chat feed; it is still delivered in-game. Use it to keep routine SLM notifications from burying real chat.",
				),
			}),
		),
	broadcastSuppressionPatterns: z
		.array(SuppressionSchema)
		.prefault([])
		.meta(
			SDoc.of({
				label: t('Broadcast Suppression Patterns'),
				description: t(
					"Regular expressions matched against a broadcast's text. A broadcast matching any of them is left out of the live chat feed; it is still sent in-game. Only applies to broadcasts SLM cannot attribute to a player, so one an admin sent with an in-game command is never hidden.",
				),
			}),
		),
})

function testPatterns(patterns: string[], text: string): boolean {
	if (patterns.length === 0) return false
	let compiled = compiledPatternMap.get(patterns)
	if (!compiled) {
		compiled = patterns.map((p) => new RegExp(p))
		compiledPatternMap.set(patterns, compiled)
	}
	return compiled.some((pattern) => pattern.test(text))
}

export type InterpolationOptions = {
	warnSuppressionPatterns?: string[]
	broadcastSuppressionPatterns?: string[]
}

export function interpolateEvent(state: InterpolableState, event: SE.Event, opts?: InterpolationOptions): EventEnriched {
	switch (event.type) {
		case 'MAP_SET':
		case 'NEW_GAME':
		case 'RESET': {
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			if (event.type === 'MAP_SET') {
				const source = event.source
				return {
					...event,
					actorPlayer: source?.type === 'player' ? state.players.get(SM.PlayerIds.getPlayerId(source.playerIds)) : undefined,
				}
			}
			if (event.type === 'NEW_GAME') {
				// a match boundary restarts participation: only whoever is on the roster right now counts as recent,
				// and last match's scores go with it. NEW_GAME is the only boundary -- a RESET reseeds the roster for
				// a boundary NEW_GAME already announced, but is ALSO emitted on a same-match rcon reconnect
				// (source 'rcon-reconnected'), where wiping would cost the match its scores so far.
				const recentPlayers = new Map<SM.PlayerId, SM.RecentPlayer>()
				for (const [id, player] of state.players) recentPlayers.set(id, SM.toRecentPlayer(player))
				const recentSquads = new Map<number, SM.RecentSquad>()
				for (const [id, squad] of state.squads) recentSquads.set(id, SM.toRecentSquad(squad))
				InterpolableState.replace(state, 'playerStats', {})
				InterpolableState.replace(state, 'recentPlayers', recentPlayers)
				InterpolableState.replace(state, 'recentSquads', recentSquads)
			} else if (event.type === 'RESET') {
				// RESET restates the roster from scratch and carries no admin camera information, so anyone we thought
				// was in admin camera is no longer known to be
				if (state.adminCamPlayerIds.length > 0) state.adminCamPlayerIds = []
				// the reseeded roster may name players and squads we haven't seen participate yet
				for (const player of state.players.values()) InterpolableState.recordRecentPlayer(state, player)
				for (const squad of state.squads.values()) InterpolableState.recordRecentSquad(state, squad)
			}
			return event
		}

		case 'RCON_CONNECTED':
		case 'RCON_DISCONNECTED':
		case 'TEAMS_POLLED_UPDATE':
		case 'TICKETS_CHANGED':
		case 'QUEUE_CHANGED':
		case 'FLAG_CAPTURED':
		case 'FLAG_NEUTRALIZED':
		case 'FLAG_CAPTURE_INFERRED':
		case 'FOB_RADIO_LOST_INFERRED':
		case 'INGAME_VOTE_STARTED': {
			if (event.type === 'INGAME_VOTE_STARTED' && event.container !== 'Vote_NextLayer')
				return noop("Skipping INGAME_VOTE_STARTED that doesn't have container Vote_NextLayer")
			// enrichment adds nothing to these, and nothing downstream writes through a feed entry, so the event is
			// its own enriched form -- a copy per teams poll is several hundred objects a match for no difference
			return event
		}

		case 'ROUND_ENDED': {
			const source = event.action?.source
			return {
				...event,
				actorPlayer: source?.type === 'player' ? state.players.get(SM.PlayerIds.getPlayerId(source.playerIds)) : undefined,
			}
		}

		case 'PLAYER_CONNECTED': {
			if (state.players.has(SM.PlayerIds.getPlayerId(event.player.ids))) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player.ids)} connected but was already in the player list`)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			InterpolableState.recordRecentPlayer(state, event.player)
			// the event already carries the whole player; enrichment has nothing to add
			return event
		}

		// roster backfill from the teams poll -- adds the player to client state like a connect, but is not
		// rendered in the feed (see isRenderableInFeed / ServerEvent).
		case 'PLAYER_RECONCILED': {
			const playerId = SM.PlayerIds.getPlayerId(event.player.ids)
			const known = state.players.get(playerId)
			if (known) {
				// Already on the roster, so this is the poll correcting what only it can know. A player who arrived on
				// the log stream carries no role and no admin-list membership: the log does not report either, and this
				// is what fills them in. Replaced rather than written through: feed entries emitted earlier hold this
				// object, and they describe the roster as it was when they happened.
				if (
					known.role === event.player.role &&
					known.isAdmin === event.player.isAdmin &&
					Arr.shallowEquals(known.adminGroups ?? [], event.player.adminGroups ?? [])
				) {
					return { ...event, player: known }
				}
				const corrected = { ...known, role: event.player.role, isAdmin: event.player.isAdmin, adminGroups: event.player.adminGroups }
				InterpolableState.writable(state, 'players').set(playerId, corrected)
				InterpolableState.recordRecentPlayer(state, corrected)
				return { ...event, player: corrected }
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			InterpolableState.recordRecentPlayer(state, event.player)
			return { ...event, player: event.player }
		}

		case 'PLAYER_DISCONNECTED': {
			const player = state.players.get(event.player)
			if (!player) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} disconnected but was not found in the player list`)
			}
			dropFromAdminCam(state, event.player)
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, player }
		}

		case 'PLAYER_DETAILS_CHANGED': {
			if (!state.players.has(event.player)) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} had details changed but was not found in the player list`)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			const changed = state.players.get(event.player)!
			InterpolableState.recordRecentPlayer(state, changed)
			return { ...event, player: changed }
		}

		case 'SQUAD_DETAILS_CHANGED': {
			const prev = state.squads.get(event.uniqueId)
			if (!prev) {
				return noop(`Squad ${event.uniqueId} had details changed but was not found in the squad list`)
			}
			const prevDetails: SE.SquadDetailsChanged['details'] = { locked: prev.locked }
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, squad: state.squads.get(event.uniqueId)!, prevDetails }
		}

		case 'SQUAD_RENAMED': {
			if (!state.squads.has(event.uniqueId)) {
				return noop(`Squad ${event.uniqueId} was renamed but was not found in the squad list`)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			const renamed = state.squads.get(event.uniqueId)!
			InterpolableState.recordRecentSquad(state, renamed)
			return { ...event, squad: renamed }
		}

		case 'PLAYER_CHANGED_TEAM': {
			const before = state.players.get(event.player)
			if (!before) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} joined squad but was not found in the player list`)
			}
			const prevTeamId = before.teamId
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, player: state.players.get(event.player)!, prevTeamId }
		}

		case 'PLAYER_JOINED_SQUAD': {
			const joiner = state.players.get(event.player)
			if (!joiner) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} joined squad but was not found in the player list`)
			}
			const squad = state.squads.get(event.uniqueId)
			if (!squad) {
				return noop(`Squad ${event.uniqueId} not found`)
			}
			if (SM.Squads.idsEqual(joiner, squad)) {
				return noop(
					`Player ${SM.PlayerIds.prettyPrint(event.player)} joined squad but was already in it ${
						event.player === squad.creator ? '(is creator)' : ''
					}`,
				)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, player: state.players.get(event.player)!, squad }
		}

		case 'PLAYER_PROMOTED_TO_LEADER': {
			const squad = state.squads.get(event.uniqueId)
			if (!squad) {
				return noop(`Squad ${event.uniqueId} not found for PLAYER_PROMOTED_TO_LEADER`)
			}
			const promoted = state.players.get(event.player)
			if (!promoted || promoted.squadId !== squad.squadId || promoted.teamId !== squad.teamId) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} promoted to leader but was not found in the player list`)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, player: state.players.get(event.player)!, squad }
		}

		case 'PLAYER_PROMOTED_TO_COMMANDER': {
			const squad = state.squads.get(event.uniqueId)
			if (!squad) return noop(`Squad ${event.uniqueId} not found for PLAYER_PROMOTED_TO_COMMANDER`)
			const promoted = state.players.get(event.player)
			if (!promoted) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} promoted to commander but was not found in the player list`)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, player: state.players.get(event.player)!, squad }
		}

		case 'SQUAD_DISBANDED': {
			const squad = state.squads.get(event.uniqueId)
			if (!squad) {
				return noop(`Squad ${event.uniqueId} disbanded but was not found in the squad list`)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, squad }
		}

		case 'PLAYER_LEFT_SQUAD': {
			const leaver = state.players.get(event.player)
			if (!leaver) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} left squad but was not found in the player list`)
			}
			const wasLeader = leaver.isLeader
			const squad = state.squads.get(event.uniqueId)
			if (!squad) {
				return noop(`Squad ${event.uniqueId} not found for PLAYER_LEFT_SQUAD`)
			}
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			return { ...event, player: state.players.get(event.player)!, wasLeader, squad }
		}

		case 'SQUAD_CREATED': {
			if (state.squads.has(event.squad.uniqueId)) {
				return noop(`Squad ${event.squad.uniqueId} already exists`)
			}
			const squad: SM.UniqueSquad = event.squad
			// Track the squad even when its creator isn't on the roster yet. SQUAD_CREATED (parsed from the log
			// stream) races the creator's PLAYER_CONNECTED (reconciled from the teams poll), so it can arrive first;
			// dropping the squad here would strand every later PLAYER_JOINED_SQUAD referencing it (squad-not-found),
			// leaving its members stuck as Unassigned. applyEventTeamMutations tracks it regardless and only skips
			// establishing membership when the creator is unknown.
			applyEventTeamMutations(chatLog, InterpolableState.writableTeams(state), event)
			InterpolableState.recordRecentSquad(state, squad)
			const creator = state.players.get(event.squad.creator)
			if (!creator) {
				return noop(
					`Squad ${SM.Squads.printKey(squad)} "${event.squad.squadName}" created by unknown player ${SM.PlayerIds.prettyPrint(
						squad.creator,
					)}`,
				)
			}
			if (creator.teamId !== squad.teamId) {
				return noop(
					`Creator ${SM.PlayerIds.prettyPrint(creator.ids)} is not in the same team as the squad they created ${SM.Squads.printKey(
						squad,
					)}`,
				)
			}
			return { ...event, creator }
		}

		case 'PLAYER_WARNED': {
			if (testPatterns(opts?.warnSuppressionPatterns ?? [], event.reason)) {
				return noop(`Warn reason ${event.reason} matches warn suppression pattern`, 'suppressed')
			}
			const player = state.players.get(event.player)
			if (!player) {
				return noop(
					`Player ${SM.PlayerIds.prettyPrint(
						event.player,
					)} was involved in ${event.type} but was not found in the interpolated player list`,
				)
			}
			return { ...event, player, targetSquadId: playerSquadUniqueId(state, player) }
		}

		case 'PLAYER_BANNED':
		case 'PLAYER_KICKED':
		case 'POSSESSED_ADMIN_CAMERA':
		case 'UNPOSSESSED_ADMIN_CAMERA': {
			const player = state.players.get(event.player)
			if (!player) {
				return noop(
					`Player ${SM.PlayerIds.prettyPrint(
						event.player,
					)} was involved in ${event.type} but was not found in the interpolated player list`,
				)
			}
			if (event.type === 'PLAYER_KICKED') {
				return { ...event, player, reason: event.reason?.replace('Kicked from the server: ', '').trim() }
			}
			if (event.type === 'POSSESSED_ADMIN_CAMERA' && !state.adminCamPlayerIds.includes(event.player)) {
				state.adminCamPlayerIds = [...state.adminCamPlayerIds, event.player]
			}
			if (event.type === 'UNPOSSESSED_ADMIN_CAMERA') dropFromAdminCam(state, event.player)
			return { ...event, player }
		}

		case 'CHAT_MESSAGE': {
			const player = state.players.get(event.player)
			if (!player) {
				return noop(
					`Player ${SM.PlayerIds.prettyPrint(
						event.player,
					)} was involved in ${event.type} but was not found in the interpolated player list`,
				)
			}
			return { ...event, player, authorSquadId: playerSquadUniqueId(state, player) }
		}

		case 'ADMIN_BROADCAST': {
			if (event.from) {
				if (event.from === 'RCON' || event.from === 'unknown') {
					if (testPatterns(opts?.broadcastSuppressionPatterns ?? [], event.message)) {
						return noop(`Broadcast message ${event.message} matches broadcast suppression pattern`, 'suppressed')
					}
					return { ...event, player: undefined } as SE.AdminBroadcast & { player: undefined }
				}
				const player = state.players.get(SM.PlayerIds.getPlayerId(event.from))
				if (!player) {
					return noop(
						`Player ${SM.PlayerIds.prettyPrint(
							event.from,
						)} was involved in ${event.type} but was not found in the interpolated player list`,
					)
				}
				return { ...event, player } as SE.AdminBroadcast & { player: SM.Player }
			} else if (event.source) {
				if (event.source.type === 'player') {
					const player = state.players.get(SM.PlayerIds.getPlayerId(event.source.playerIds))
					if (!player) {
						return noop(
							`Player ${SM.PlayerIds.prettyPrint(
								event.source,
							)} was involved in ${event.type} but was not found in the interpolated player list`,
						)
					}
					return { ...event, player } as SE.AdminBroadcast & { player: SM.Player }
				}
				// nobody in-game sent it: an external rcon tool, or SLM itself. An SLM broadcast carries the app
				// event that sent it and collapses under that entry rather than rendering here (see handleEvent).
				return { ...event } as SE.AdminBroadcast
			} else {
				throw new Error(`AdminBroadcast event must have either from or source property`)
			}
		}

		case 'PLAYER_DIED':
		case 'PLAYER_WOUNDED': {
			const victim = state.players.get(event.victim)
			if (!victim) {
				return noop(
					`Victim ${SM.PlayerIds.prettyPrint(
						event.victim,
					)} was involved in ${event.type} but was not found in the interpolated player list`,
				)
			}
			let attacker: SM.Player | undefined
			if (event.attacker !== undefined) {
				attacker = state.players.get(event.attacker)
				if (!attacker) {
					return noop(
						`Attacker ${SM.PlayerIds.prettyPrint(
							event.attacker,
						)} was involved in ${event.type} but was not found in the interpolated player list`,
					)
				}
			}
			if (event.type === 'PLAYER_DIED') bumpPlayerStat(state, SM.PlayerIds.getPlayerId(victim.ids), 'deaths')
			if (attacker) {
				const attackerId = SM.PlayerIds.getPlayerId(attacker.ids)
				if (event.type === 'PLAYER_DIED') {
					if (event.variant === 'normal') bumpPlayerStat(state, attackerId, 'kills')
					else if (event.variant === 'teamkill') bumpPlayerStat(state, attackerId, 'teamkills')
				} else if (event.variant === 'normal') {
					bumpPlayerStat(state, attackerId, 'wounds')
				}
			}
			return { ...event, victim, attacker }
		}

		case 'PLAYER_REVIVED': {
			const reviver = state.players.get(event.reviver)
			if (!reviver) {
				return noop(`Reviver ${SM.PlayerIds.prettyPrint(event.reviver)} of ${event.type} was not found in the interpolated player list`)
			}
			const revived = state.players.get(event.revived)
			if (!revived) {
				return noop(`Revived ${SM.PlayerIds.prettyPrint(event.revived)} of ${event.type} was not found in the interpolated player list`)
			}
			return { ...event, reviver, revived }
		}

		case 'VEHICLE_DAMAGED': {
			const attacker = state.players.get(event.attacker)
			if (!attacker) {
				return noop(
					`Attacker ${SM.PlayerIds.prettyPrint(event.attacker)} of ${event.type} was not found in the interpolated player list`,
				)
			}
			return { ...event, attacker }
		}

		// Nothing is lost to a missing crew member, so only an attacker who cannot be named drops the event, as a
		// kill with an unknown attacker does.
		case 'VEHICLE_DESTROYED':
		case 'DEPLOYABLE_DESTROYED':
		case 'FOB_RADIO_DAMAGED': {
			let attacker: SM.Player | undefined
			if (event.attacker !== undefined) {
				attacker = state.players.get(event.attacker)
				if (!attacker) {
					return noop(
						`Attacker ${SM.PlayerIds.prettyPrint(event.attacker)} of ${event.type} was not found in the interpolated player list`,
					)
				}
			}
			if (event.type !== 'VEHICLE_DESTROYED') return { ...event, attacker }
			const crew = event.crew.map((id) => state.players.get(id)).filter((p): p is SM.Player => p !== undefined)
			return { ...event, attacker, crew }
		}

		case 'PLAYER_VEHICLE_CHANGED': {
			const player = state.players.get(event.player)
			if (!player) {
				return noop(`Player ${SM.PlayerIds.prettyPrint(event.player)} of ${event.type} was not found in the interpolated player list`)
			}
			return { ...event, player }
		}

		default:
			assertNever(event)
	}
	function noop(reason: string, cause: NoopCause = 'unresolved') {
		return {
			type: 'NOOP' as const,
			reason,
			cause,
			id: event.id,
			time: event.time,
			matchId: event.matchId,
			originalEvent: event,
		}
	}
}

// stat objects are replaced rather than mutated so InterpolableState.beginBatch can shallow-copy the map
function bumpPlayerStat(state: InterpolableState, playerId: SM.PlayerId, key: keyof PlayerStats) {
	const stats = InterpolableState.writable(state, 'playerStats')
	const prev = stats[playerId] ?? { kills: 0, wounds: 0, deaths: 0, teamkills: 0 }
	stats[playerId] = { ...prev, [key]: prev[key] + 1 }
}

// admin camera membership is replaced rather than edited, so it needs no copy-on-write
function dropFromAdminCam(state: InterpolableState, playerId: SM.PlayerId) {
	if (state.adminCamPlayerIds.includes(playerId)) state.adminCamPlayerIds = state.adminCamPlayerIds.filter((id) => id !== playerId)
}

export type PrimaryFilterState =
	| null
	| {
			type: 'player'
			id: SM.PlayerId
	  }
	| {
			type: 'squad'
			id: number
	  }

export const SECONDARY_FILTER_STATE = z.enum(['ALL', 'DEFAULT', 'CHAT', 'SLM_EVENTS', 'ADMIN', 'KILLFEED', 'VEHICLES'])
export type SecondaryFilterState = z.infer<typeof SECONDARY_FILTER_STATE>

export type ChatViewOptionsStore = {
	primaryFilter: PrimaryFilterState
	setPrimaryFilter(primary: PrimaryFilterState): void
	secondaryFilter: SecondaryFilterState
	setSecondaryFilter(secondary: SecondaryFilterState): void
}

// match boundaries and rcon connectivity anchor the feed in time, so they're shown under every filter. MAP_SET is
// deliberately not one of them: a layer being set is an administrative event, not a marker the other feeds need
export function isPinnedSystemEvent(event: EventEnriched): boolean {
	switch (event.type) {
		case 'NEW_GAME':
		case 'RESET':
		case 'ROUND_ENDED':
		case 'RCON_CONNECTED':
		case 'RCON_DISCONNECTED':
			return true
		default:
			return false
	}
}

// broadcasts show whoever sent them: an in-game admin, an external rcon tool, or SLM itself (which arrives as the
// BROADCAST_SENT app event, with the raw server event collapsed under it)
function isBroadcastEvent(event: EventEnriched): boolean {
	if (event.type === 'ADMIN_BROADCAST') return true
	return event.type === 'APP_EVENT' && event.appEvent.type === 'BROADCAST_SENT'
}

// in-game and SLM-initiated alike: raw warns and the app events they collapse under
function isWarnEvent(event: EventEnriched): boolean {
	if (event.type === 'PLAYER_WARNED') return true
	return event.type === 'APP_EVENT' && event.appEvent.type === 'PLAYER_WARNED'
}

function isKillfeedEvent(event: EventEnriched): event is SE.PlayerDied<SM.Player> | SE.PlayerWounded<SM.Player> {
	return event.type === 'PLAYER_DIED' || event.type === 'PLAYER_WOUNDED'
}

// admin actions observed in-game/over rcon. their SLM-initiated counterparts arrive as app events instead
function isAdminActionEvent(event: EventEnriched): boolean {
	switch (event.type) {
		case 'PLAYER_KICKED':
		case 'PLAYER_BANNED':
		case 'POSSESSED_ADMIN_CAMERA':
		case 'UNPOSSESSED_ADMIN_CAMERA':
			return true
		default:
			return false
	}
}

export type SecondaryFilterContext = {
	// only read when selectedOnly is set
	selectedPlayerIds?: ReadonlySet<SM.PlayerId>
	// ANDed on top of filterState rather than a filterState of its own, so it composes with any of them
	selectedOnly?: boolean
}

function matchesFilterState(event: EventEnriched, filterState: SecondaryFilterState): boolean {
	// a burst's members share every property a filter reads
	if (event.type === 'BURST') return matchesFilterState(event.events[0], filterState)
	switch (filterState) {
		case 'ALL':
			return true
		case 'DEFAULT':
			if (isKillfeedEvent(event) && event.variant !== 'teamkill') return false
			if (event.type === 'PLAYER_REVIVED' || event.type === 'VEHICLE_DAMAGED' || event.type === 'PLAYER_VEHICLE_CHANGED') return false
			if (SE.isTargetedEvent(event) && event.variant !== 'teamkill') return false
			if (event.type === 'PLAYER_JOINED_SQUAD' || event.type === 'PLAYER_LEFT_SQUAD') return false
			return true
		case 'CHAT':
			return event.type === 'CHAT_MESSAGE' || isBroadcastEvent(event)
		case 'SLM_EVENTS':
			return event.type === 'APP_EVENT' || event.type === 'MAP_SET'
		case 'ADMIN':
			if (isWarnEvent(event)) return false
			if (event.type === 'APP_EVENT' || event.type === 'MAP_SET') return true
			if (event.type === 'CHAT_MESSAGE') return event.channel.type === 'ChatAdmin'
			if (isBroadcastEvent(event)) return true
			if (event.type === 'PLAYER_CONNECTED' || event.type === 'PLAYER_DISCONNECTED') return event.player.isAdmin
			return isAdminActionEvent(event)
		case 'KILLFEED':
			return isKillfeedEvent(event) || event.type === 'PLAYER_REVIVED' || SE.isTargetedEvent(event)
		case 'VEHICLES':
			return SE.isTargetedEvent(event) || event.type === 'PLAYER_VEHICLE_CHANGED'
		default:
			assertNever(filterState)
	}
}

export function showEventInFeed(event: EventEnriched, filterState: SecondaryFilterState, ctx?: SecondaryFilterContext): boolean {
	// ahead of the pinned check: a RESET is pinned by kind but draws nothing
	if (!isRenderableInFeed(event)) return false
	if (isPinnedSystemEvent(event)) return true
	if (!matchesFilterState(event, filterState)) return false
	if (ctx?.selectedOnly) {
		const selected = ctx.selectedPlayerIds
		if (!selected || selected.size === 0) return false
		return hasAnyAssocPlayer(event, selected)
	}
	return true
}

// Whether the feed renderer draws anything for this event; see RENDERS_IN_FEED. showEventInFeed already applies it,
// so this is for callers that filter by something else and still have to drop invisible entries -- one that injects
// separators between events would otherwise emit a leading separator or two markers in a row.
export function isRenderableInFeed(event: EventEnriched): boolean {
	return (RENDERS_IN_FEED[event.type] as (event: EventEnriched) => boolean)(event)
}

// the raw server-event assoc types, plus 'actor' for the admin who took an app event's action
export type AssocPlayerType = ServerEventPlayerAssocType | 'actor'

export function* iterAssocPlayers(
	event: EventEnriched,
	playerId?: SM.PlayerId,
): Generator<readonly [SM.Player | SM.PlayerId, AssocPlayerType]> {
	if (event.type === 'NOOP') return
	if (event.type === 'BURST') {
		for (const member of event.events) yield* iterAssocPlayers(member, playerId)
		return
	}
	if (event.type === 'APP_EVENT') {
		for (const player of event.targetPlayers) {
			if (!playerId || SM.PlayerIds.getPlayerId(player.ids) === playerId) yield [player, 'player'] as const
		}
		if (event.actorPlayer && (!playerId || SM.PlayerIds.getPlayerId(event.actorPlayer.ids) === playerId)) {
			yield [event.actorPlayer, 'actor'] as const
		}
		for (const collapsed of event.collapsed) {
			yield* iterAssocPlayers(collapsed, playerId)
		}
		return
	}
	for (const [player, assocType] of SE.iterAssocPlayers(event)) {
		const id = typeof player === 'string' ? player : SM.PlayerIds.getPlayerId(player.ids)
		if (!playerId || id === playerId) yield [player, assocType] as const
	}
}

export function hasAssocPlayer(event: EventEnriched, playerId: SM.PlayerId): boolean {
	return Gen.hasValues(iterAssocPlayers(event, playerId))
}

export function hasAnyAssocPlayer(event: EventEnriched, playerIds: ReadonlySet<SM.PlayerId>): boolean {
	for (const [player] of iterAssocPlayers(event)) {
		const id = typeof player === 'string' ? player : SM.PlayerIds.getPlayerId(player.ids)
		if (playerIds.has(id)) return true
	}
	return false
}

// squad-association equivalent of iterAssocPlayers: handles the enriched-only event variants (which have no entry in
// SE.EVENT_META) before delegating to the raw server-event iterator.
export function* iterAssocSquadUniqueIds(event: EventEnriched): Generator<number> {
	if (event.type === 'NOOP') return
	if (event.type === 'BURST') {
		for (const member of event.events) yield* iterAssocSquadUniqueIds(member)
		return
	}
	if (event.type === 'APP_EVENT') {
		if (event.warnSummary.type === 'squads') {
			for (const squad of event.warnSummary.squads) yield squad.uniqueId
		}
		for (const collapsed of event.collapsed) yield* iterAssocSquadUniqueIds(collapsed)
		return
	}
	yield* SE.iterAssocSquadUniqueIds(null, event as SE.Event)
}

export function hasAssocSquad(event: EventEnriched, uniqueSquadId: number): boolean {
	return Gen.some(iterAssocSquadUniqueIds(event), (id) => id === uniqueSquadId)
}

// does this event belong in a specific squad instance's detail feed?
// Beyond the events directly associated with the squad (creation, joins/leaves, renames, squad-channel chat), the feed
// also surfaces team/all chat authored by squad members, warns targeting them, and admin actions (disband, remove from
// squad, kick, force team change, ...) that targeted squad members. Those broadened events are attributed by the squad
// unique (instance) id resolved at event time (authorSquadId / targetSquadId / targetSquadIds), so events from a prior
// squad that reused the same in-game id never leak into a later instance. When `squadMessagesOnly` is set, member chat
// outside the squad channel is excluded (warns, admin actions and squad lifecycle events still show).
export function isSquadFeedEvent(event: EventEnriched, uniqueSquadId: number, squadMessagesOnly: boolean): boolean {
	if (hasAssocSquad(event, uniqueSquadId)) return true

	switch (event.type) {
		case 'CHAT_MESSAGE':
			return !squadMessagesOnly && event.authorSquadId === uniqueSquadId
		case 'PLAYER_WARNED':
			return event.targetSquadId === uniqueSquadId
		case 'BURST':
			return event.events.some((member) => isSquadFeedEvent(member, uniqueSquadId, squadMessagesOnly))
		case 'APP_EVENT':
			return event.targetSquadIds.includes(uniqueSquadId)
		default:
			return false
	}
}

export function findLastPlayerInstance(events: EventEnriched[], playerId: SM.PlayerId): SM.Player | undefined {
	for (const event of Arr.revIter(events)) {
		for (const [player] of iterAssocPlayers(event, playerId)) {
			if (typeof player === 'object') return player
		}
	}
}

export function getPlayerRelatedEvents(events: EventEnriched[], playerId: SM.PlayerId): EventEnriched[] {
	return events.filter((event) => hasAssocPlayer(event, playerId))
}

/**
 * The storage event ids a feed entry stands for: its own, plus the ids of the entries replay folded into it.
 *
 * Replay restructures the buffer rather than just enriching it -- a server event attributed to an app event
 * collapses under that app event, a burst of matching warns merges into one entry -- so an event that matched a
 * query is not necessarily a top-level entry afterwards. This maps a hit back to the row that actually shows it.
 * Driven by Wire.FIELDS, whose `nested` already names every field holding folded-in entries.
 */
export function* iterContainedEventIds(event: EventEnriched): Generator<number> {
	if (typeof event.id === 'number') yield event.id
	const fields = (Wire.FIELDS as Record<string, { nested?: readonly string[] }>)[event.type]
	for (const key of fields?.nested ?? []) {
		const nested = (event as unknown as Record<string, EventEnriched[] | undefined>)[key]
		for (const child of nested ?? []) yield* iterContainedEventIds(child)
	}
}
