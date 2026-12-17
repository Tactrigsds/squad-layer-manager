import { z } from '@/lib/zod'

// this file exists so that most modules don't have to depend on a full module import of the schema. tree shaking probably would have taken care of it anyway but not in dev mode I guess :shrug:

// this is APPEND ONLY, so that we don't mix up the existing enum indexes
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
	'LAYER_CHANGED',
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
])

export type ServerEventType = z.infer<typeof SERVER_EVENT_TYPE>

// application (audit-log) events. APPEND ONLY.
export const APP_EVENT_TYPE = z.enum([
	'PLAYER_WARNED',
	'SQUAD_DISBANDED',
	'PLAYER_REMOVED_FROM_SQUAD',
	'TEAM_CHANGE_FORCED',
	'PLAYER_KILLED',
	'SQUAD_RENAMED',
	'COMMANDER_DEMOTED',
	'FOG_OF_WAR_TOGGLED',
	'MATCH_ENDED',
	'VOTE_STARTED',
	'VOTE_ENDED',
	'VOTE_ABORTED',
	'QUEUE_UPDATED',
	'SETTINGS_UPDATED',
	'SERVER_REGISTRY_CHANGED',
	'FILTER_CHANGED',
	'FILTER_CONTRIBUTOR_CHANGED',
	'ROTATION_CHANGED',
	'ROTATION_CONTRIBUTOR_CHANGED',
	'USER_ACCOUNT_CHANGED',
	'PLAYER_FLAGS_UPDATED',
	'APP_STARTED',
	'APP_RESTARTED',
	'PERMISSION_DENIED',
	'MAP_SET',
	'BROADCAST_SENT',
	'PLAYER_TIMED_OUT',
	'TIMEOUT_CANCELLED',
	'TEAMSWAPS_UPDATED',
	'SWITCH_REQUESTS_FULFILLED',
	'PLAYER_KICKED',
	'BACKUP_CREATED',
	'LAYER_REQUEST_ADDED',
	'LAYER_REQUEST_REMOVED',
	'LAYER_REQUEST_CONSUMED',
	'PLUGIN_EVENT',
	'PLUGIN_DATA_PURGED',
	'PLUGIN_SETTINGS_UPDATED',
	'SCHEDULED_JOB_SUCCESS',
	'SCHEDULED_JOB_FAILED',
	'SCHEDULED_JOB_CANCELLED',
	'MATCH_LAYERS_RECONCILED',
	'ANNOUNCEMENT_SENT',
	'PLAYER_NOTE_ADDED',
	'RCON_COMMAND_RUN',
	'FILTER_BROKEN',
	'LAYER_GENERATED_WITHOUT_FILTERS',
	'LAYER_GENERATOR_FAILED',
])
export type AppEventType = z.infer<typeof APP_EVENT_TYPE>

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
