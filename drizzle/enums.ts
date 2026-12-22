import { z } from '@/lib/zod'

// this file exists so that most modules don't have to depend on a full module import of the schema. tree shaking probably would have taken care of it anyway but not in dev mode I guess :shrug:

// stored as text, so order does not matter. Remove a type only once no stored row holds it.
export const SERVER_EVENT_TYPE = z.enum([
	'NEW_GAME',
	'ROUND_ENDED',
	'PLAYER_CONNECTED',
	'PLAYER_DISCONNECTED',
	// a player RCON reported as present but who was missing from our roster, backfilled by the teams-poll
	// reconciler (see reconcileTeamsUpdate). Distinct from PLAYER_CONNECTED, which means an actual join.
	'PLAYER_RECONCILED',
	'SQUAD_CREATED',
	'CHAT_MESSAGE',
	'ADMIN_BROADCAST',
	'POSSESSED_ADMIN_CAMERA',
	'UNPOSSESSED_ADMIN_CAMERA',
	'PLAYER_KICKED',
	'PLAYER_BANNED',
	'PLAYER_WARNED',
	'PLAYER_DETAILS_CHANGED',
	'PLAYER_CHANGED_TEAM',
	'PLAYER_LEFT_SQUAD',
	'SQUAD_DISBANDED',
	'PLAYER_JOINED_SQUAD',
	'PLAYER_PROMOTED_TO_LEADER',
	'RESET',
	'PLAYER_DIED',
	'PLAYER_WOUNDED',
	'MAP_SET',
	'RCON_CONNECTED',
	'RCON_DISCONNECTED',
	'SQUAD_DETAILS_CHANGED',
	'SQUAD_RENAMED',
	'TEAMS_POLLED_UPDATE',
	'INGAME_VOTE_STARTED',
	'VEHICLE_DESTROYED',
	'DEPLOYABLE_DESTROYED',
	'FOB_RADIO_DAMAGED',
	'TICKETS_CHANGED',
	'QUEUE_CHANGED',
	'PLAYER_REVIVED',
	'VEHICLE_DAMAGED',
	'PLAYER_VEHICLE_CHANGED',
	'PLAYER_PROMOTED_TO_COMMANDER',
	'FLAG_CAPTURED',
	'FLAG_NEUTRALIZED',
	'FLAG_CAPTURE_INFERRED',
	'FOB_RADIO_LOST_INFERRED',
	'ROSTER_SYNCED',
])

export type ServerEventType = z.infer<typeof SERVER_EVENT_TYPE>

// application (audit-log) events. APPEND ONLY.
export const APP_EVENT_TYPE = z.enum([
	'SLM_PLAYER_WARNED',
	'SLM_SQUAD_DISBANDED',
	'SLM_PLAYER_REMOVED_FROM_SQUAD',
	'SLM_TEAM_CHANGE_FORCED',
	'SLM_PLAYER_KILLED',
	'SLM_SQUAD_RENAMED',
	'SLM_COMMANDER_DEMOTED',
	'SLM_FOG_OF_WAR_TOGGLED',
	'SLM_MATCH_ENDED',
	'SLM_VOTE_STARTED',
	'SLM_VOTE_ENDED',
	'SLM_VOTE_ABORTED',
	'SLM_QUEUE_UPDATED',
	'SLM_SETTINGS_UPDATED',
	'SLM_SERVER_REGISTRY_CHANGED',
	'SLM_FILTER_CHANGED',
	'SLM_FILTER_CONTRIBUTOR_CHANGED',
	'SLM_ROTATION_CHANGED',
	'SLM_ROTATION_CONTRIBUTOR_CHANGED',
	'SLM_USER_ACCOUNT_CHANGED',
	'SLM_PLAYER_FLAGS_UPDATED',
	'SLM_APP_STARTED',
	'SLM_APP_RESTARTED',
	'SLM_PERMISSION_DENIED',
	'SLM_MAP_SET',
	'SLM_BROADCAST_SENT',
	'SLM_TIMEOUT_CANCELLED',
	'SLM_TEAMSWAPS_UPDATED',
	'SLM_SWITCH_REQUESTS_FULFILLED',
	'SLM_PLAYER_KICKED',
	'SLM_BACKUP_CREATED',
	'SLM_LAYER_REQUEST_ADDED',
	'SLM_LAYER_REQUEST_REMOVED',
	'SLM_LAYER_REQUEST_CONSUMED',
	'SLM_PLUGIN_EVENT',
	'SLM_PLUGIN_DATA_PURGED',
	'SLM_PLUGIN_SETTINGS_UPDATED',
	'SLM_SCHEDULED_JOB_SUCCESS',
	'SLM_SCHEDULED_JOB_FAILED',
	'SLM_SCHEDULED_JOB_CANCELLED',
	'SLM_MATCH_LAYERS_RECONCILED',
	'SLM_ANNOUNCEMENT_SENT',
	'SLM_PLAYER_NOTE_ADDED',
	'SLM_RCON_COMMAND_RUN',
	'SLM_FILTER_BROKEN',
	'SLM_LAYER_GENERATED_WITHOUT_FILTERS',
	'SLM_LAYER_GENERATOR_FAILED',
	'SLM_API_TOKEN_CHANGED',
	'SLM_OAUTH_GRANT_CHANGED',
])
export type AppEventType = z.infer<typeof APP_EVENT_TYPE>

// The history page searches both families by type name, so no name may name an event in both. Every app event type
// carries the SLM_ prefix, and no server event type may.
type Holds<T extends true> = T
type _AppEventTypesPrefixed = Holds<[AppEventType] extends [`SLM_${string}`] ? true : false>
type _ServerEventTypesUnprefixed = Holds<[Extract<ServerEventType, `SLM_${string}`>] extends [never] ? true : false>

export const APP_EVENT_ACTOR_TYPE = z.enum(['slm-user', 'ingame-user', 'system', 'plugin'])
export type AppEventActorType = z.infer<typeof APP_EVENT_ACTOR_TYPE>

export const SERVER_EVENT_PLAYER_ASSOC_TYPE = z.enum([
	'player', // default
	'attacker',
	'victim',
	'game-participant', // participants will be part of a NEW_GAME or INIT, and they are treated as a collection during serialization/deserialization
	'reviver',
	'revived',
])

export type ServerEventPlayerAssocType = z.infer<typeof SERVER_EVENT_PLAYER_ASSOC_TYPE>

// what an adminIncidents row is (see admin-incidents.models.ts)
export const ADMIN_INCIDENT_KIND = z.enum(['warn', 'squad-warn', 'message', 'kick', 'timeout', 'kill', 'remove-from-squad', 'demote'])
export type AdminIncidentKind = z.infer<typeof ADMIN_INCIDENT_KIND>
