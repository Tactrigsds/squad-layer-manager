import superjson from 'superjson'

import type * as Enums from '$root/drizzle/enums'
import type * as SchemaModels from '$root/drizzle/schema.models'
import { createId } from '@/lib/id'
import * as Obj from '@/lib/object-utils'
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import * as ZodUtils from '@/lib/zod-utils'
import * as AMS from '@/models/admin-message-shorthands.models'
import type * as CS from '@/models/context-shared.models'
import * as EM from '@/models/event-meta.models'
import type * as F from '@/models/filter.models'
import * as LGEN from '@/models/layer-generation.models'
import * as LL from '@/models/layer-list.models'
import * as L from '@/models/layer.models'
import type * as MH from '@/models/match-history.models'
import * as Msgs from '@/models/messages.models'
import * as SLL from '@/models/shared-layer-list.models'
import * as SM from '@/models/squad.models'
import * as TSW from '@/models/teamswaps.models'
import * as USR from '@/models/users.models'
import * as V from '@/models/vote.models'

// Application events are SLM's audit log: they record actions SLM (or one of its users) takes.
// A server event's `source` can link back to the app event that caused it (see server-events-base ActionSource),
// which lets a messy set of server events (e.g. a warnAll's N PLAYER_WARNED events) be aggregated into one
// digestible entry. App events with a `serverId`/`matchId` also flow into the server activity feed; global
// ones (settings/filters/users) are audit-only.

export type AppEventId = string

// allocated synchronously so a server event can reference it before it's persisted -- see the expectations
// mechanism in pending-events.models.ts (arming happens before the RCON command is issued)
export function createAppEventId(): AppEventId {
	return createId(16)
}

// who initiated the action
export const ActorSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('slm-user'), userId: USR.UserIdSchema }), // web/orpc operator
	z.object({ type: z.literal('ingame-user'), playerId: SM.PlayerIdSchema }), // chat-command sender (eos)
	z.object({ type: z.literal('system') }), // automated: roll, schedule, startup
	z.object({ type: z.literal('plugin'), pluginId: z.string() }), // a plugin acting on its own initiative
])
export type Actor = z.infer<typeof ActorSchema>

// the envelope every app event carries. spread into each event schema so the union stays a discriminatedUnion.
// most of it is reconstructed from typed columns on read (see fromRow); the payload blob is what the schemas guard.
const baseShape = {
	id: z.string(),
	time: z.number(),
	actor: ActorSchema,
	// the server this action targets; null for global actions (settings/filters/users)
	serverId: z.string().nullable(),
	// feed replay/join key; null for global (never enters a server activity feed)
	matchId: z.number().nullable(),
	// provenance: the app event that caused this one. Today the only chain written is SLM_QUEUE_UPDATED -> SLM_MAP_SET, and
	// nothing reads it back -- no query, join or UI walks it -- so don't lean on it to make an event reachable.
	causeId: z.string().nullable(),
	// the SLM process (otel service.instance.id) that emitted this event; stamped at persist time. null on events
	// created before this was introduced.
	instanceId: z.string().nullable(),
}
export type Base = z.infer<z.ZodObject<typeof baseShape>>

// ---- discriminated payloads, one per action. types are inferred from the schemas so persisted data can be
// validated on read (see fromRow) with the type as the single source of truth. ----

const event = <T extends Enums.AppEventType, S extends z.ZodRawShape>(type: T, shape: S) =>
	z.object({ ...baseShape, type: z.literal(type), ...shape })

// an action's reason snapshotted at action time (template + variable values; see AMS.AppliedReason), so
// renaming/deleting the preset or editing message variables later doesn't corrupt history. The delivered text
// is AMS.renderAppliedReason(reason) -- re-renderable, e.g. with a substituted remaining timeout duration.
const AppliedActionReasonSchema = AMS.AppliedReasonSchema
export type AppliedActionReason = AMS.AppliedReason

// on every admin action against players: whether whoever took the action meant it to count against them (see
// admin-incidents.models.ts)
const countedShape = { counted: z.boolean() }

// Who a warn was aimed at. The targets alone cannot say, since a squad warn and a warn to players picked one by one
// both name several players. `leaderId` is the squad leader when the warn was sent. Absent on warns recorded before
// this was introduced.
export const WarnScopeSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('players') }),
	z.object({
		type: z.literal('squad'),
		teamId: SM.TeamIdSchema,
		squadId: z.number(),
		squadName: z.string(),
		leaderId: SM.PlayerIdSchema.nullable(),
	}),
	z.object({ type: z.literal('admins') }),
])
export type WarnScope = z.infer<typeof WarnScopeSchema>

export const PlayerWarnedSchema = event('SLM_PLAYER_WARNED', {
	...countedShape,
	message: z.string(),
	// the players this warn action targeted (eos ids)
	targets: z.array(SM.PlayerIdSchema),
	// set when the message came from a message shorthand
	reasonLabel: z.string().optional(),
	scope: WarnScopeSchema.optional(),
})
export type PlayerWarned = z.infer<typeof PlayerWarnedSchema>

export const SquadDisbandedSchema = event('SLM_SQUAD_DISBANDED', {
	teamId: SM.TeamIdSchema,
	// in-game squad id (not the unique/db id)
	squadId: z.number(),
	squadName: z.string(),
	// the players who were in the squad when it was disbanded (eos ids)
	members: z.array(SM.PlayerIdSchema),
	reason: AppliedActionReasonSchema.optional(),
})
export type SquadDisbanded = z.infer<typeof SquadDisbandedSchema>

export const PlayerRemovedFromSquadSchema = event('SLM_PLAYER_REMOVED_FROM_SQUAD', {
	...countedShape,
	targets: z.array(SM.PlayerIdSchema),
	reason: AppliedActionReasonSchema.optional(),
})
export type PlayerRemovedFromSquad = z.infer<typeof PlayerRemovedFromSquadSchema>

export const TeamChangeForcedSchema = event('SLM_TEAM_CHANGE_FORCED', { targets: z.array(SM.PlayerIdSchema) })
export type TeamChangeForced = z.infer<typeof TeamChangeForcedSchema>

// an admin killing players via a double forced team-switch. reason is the optional message shown to the players.
export const PlayerKilledSchema = event('SLM_PLAYER_KILLED', {
	...countedShape,
	targets: z.array(SM.PlayerIdSchema),
	reason: z.string().optional(),
	// set when the reason came from a message shorthand
	reasonLabel: z.string().optional(),
})
export type PlayerKilled = z.infer<typeof PlayerKilledSchema>

export const SquadRenamedSchema = event('SLM_SQUAD_RENAMED', {
	teamId: SM.TeamIdSchema,
	squadId: z.number(),
	// the squad's name at the time of the action (the rename resets it to the game default)
	squadName: z.string(),
})
export type SquadRenamed = z.infer<typeof SquadRenamedSchema>

// pure-audit actions with no attributable server event
export const CommanderDemotedSchema = event('SLM_COMMANDER_DEMOTED', {
	...countedShape,
	target: SM.PlayerIdSchema,
	reason: AppliedActionReasonSchema.optional(),
})
export type CommanderDemoted = z.infer<typeof CommanderDemotedSchema>

export const FogOfWarToggledSchema = event('SLM_FOG_OF_WAR_TOGGLED', { enabled: z.boolean() })
export type FogOfWarToggled = z.infer<typeof FogOfWarToggledSchema>

// freeform broadcast from the gui
export const BroadcastSentSchema = event('SLM_BROADCAST_SENT', {
	message: z.string(),
	// set when the message came from a configured broadcast preset
	presetLabel: z.string().optional(),
})
export type BroadcastSent = z.infer<typeof BroadcastSentSchema>

// a raw rcon command typed into the server console. error is set when the command got no response.
export const RconCommandRunSchema = event('SLM_RCON_COMMAND_RUN', {
	command: z.string(),
	error: z.string().optional(),
})
export type RconCommandRun = z.infer<typeof RconCommandRunSchema>

// the player is re-kicked on join from any SLM server until expiresAt. Enforcement kicks attribute their
// PLAYER_KICKED server events to the kick that set the timeout, with no app event of their own.
export const KickTimeoutSchema = z.object({
	timeoutId: z.string(),
	durationMs: z.number(),
	expiresAt: z.number(),
})
export type KickTimeout = z.infer<typeof KickTimeoutSchema>

// the players are removed from the server. Without a timeout they may rejoin immediately. A kick with a timeout
// names exactly one target.
export const PlayerKickedSchema = event('SLM_PLAYER_KICKED', {
	...countedShape,
	targets: z.array(SM.PlayerIdSchema),
	// snapshot of the applied reason; custom reasons have no label
	reason: AppliedActionReasonSchema.optional(),
	timeout: KickTimeoutSchema.optional(),
})
export type PlayerKicked = z.infer<typeof PlayerKickedSchema>

export const TimeoutCancelledSchema = event('SLM_TIMEOUT_CANCELLED', {
	target: SM.PlayerIdSchema,
	timeoutId: z.string(),
})
export type TimeoutCancelled = z.infer<typeof TimeoutCancelledSchema>

export const MatchEndedSchema = event('SLM_MATCH_ENDED', {})
export type MatchEnded = z.infer<typeof MatchEndedSchema>

// What a vote event is about, by kind. A layer vote decides between the layers of a queue item. A simple vote decides
// between text choices and never touches the queue. Each event names the choices, so one event answers a history
// query about the vote on its own. Rows recorded before simple votes existed carry the layer fields at the top level,
// and read as layer votes (see upgradeVotePayload).
const layerVoteShape = {
	kind: z.literal('layer'),
	// absent on events recorded before this was introduced
	itemId: LL.ItemIdSchema.optional(),
	// the layers players could vote for. snapshotted because the queue item is edited in place as the vote resolves.
	choices: z.array(L.LayerIdSchema).optional(),
	// what players saw for each choice, in order: its text, or the layer as the vote's display props spelled it out
	labels: z.array(z.string()).optional(),
}
const simpleVoteShape = { kind: z.literal('simple'), voteId: z.string(), choices: z.array(z.string()) }

// the voters, on every vote event so a query can pair it with the event's other facts. absent on events recorded before
// this was introduced.
const voterTypeShape = { voterType: V.VOTER_TYPE.optional() }

export const VoteStartedSchema = event('SLM_VOTE_STARTED', {
	vote: z.discriminatedUnion('kind', [z.object(layerVoteShape), z.object(simpleVoteShape)]),
	choiceCount: z.number(),
	durationMs: z.number().optional(),
	...voterTypeShape,
})
export type VoteStarted = z.infer<typeof VoteStartedSchema>

export const VoteEndedSchema = event('SLM_VOTE_ENDED', {
	vote: z.discriminatedUnion('kind', [
		z.object({
			...layerVoteShape,
			winnerLayerId: L.LayerIdSchema.nullable(),
			// what players saw for the winning choice
			winnerLabel: z.string().optional(),
			// the final count per choice, in the order the choices were offered. stored by layer (not by queue item id,
			// which means nothing once the item is gone) so the result is readable on its own.
			tally: z.array(z.object({ layerId: L.LayerIdSchema, votes: z.number() })).optional(),
		}),
		z.object({
			...simpleVoteShape,
			// null when too few votes were cast to decide it
			winner: z.string().nullable(),
			tally: z.array(z.object({ choice: z.string(), votes: z.number() })),
		}),
	]),
	reason: z.enum(['vote-timeout', 'ended-early']),
	totalVotes: z.number().optional(),
	// share of the players on the server who voted
	turnoutPercentage: z.number().optional(),
	...voterTypeShape,
})
export type VoteEnded = z.infer<typeof VoteEndedSchema>

export const VoteAbortedSchema = event('SLM_VOTE_ABORTED', {
	vote: z.discriminatedUnion('kind', [z.object(layerVoteShape), z.object(simpleVoteShape)]),
	...voterTypeShape,
})
export type VoteAborted = z.infer<typeof VoteAbortedSchema>

// what every vote event says about its vote, whatever happened to it
function voteFacts(e: VoteStarted | VoteEnded | VoteAborted): EM.VoteFacts {
	const choices = e.vote.kind === 'layer' ? e.vote.labels : e.vote.choices
	return { kind: e.vote.kind, voterType: e.voterType, choices }
}

const VOTE_EVENT_TYPES: ReadonlySet<string> = new Set(['SLM_VOTE_STARTED', 'SLM_VOTE_ENDED', 'SLM_VOTE_ABORTED'])
const LAYER_VOTE_FIELDS = ['itemId', 'choices', 'winnerLayerId', 'tally'] as const

// A vote event recorded before simple votes existed, which kept a layer vote's fields at the top level, in the shape
// the schemas read now. Done on read rather than by a migration, so the audit log keeps what was written.
function upgradeVotePayload(type: string, payload: object): object {
	if (!VOTE_EVENT_TYPES.has(type) || 'vote' in payload) return payload
	const rest: Record<string, unknown> = { ...payload }
	const vote: Record<string, unknown> = { kind: 'layer' }
	for (const field of LAYER_VOTE_FIELDS) {
		if (!(field in rest)) continue
		vote[field] = rest[field]
		delete rest[field]
	}
	return { ...rest, vote }
}

// A layer artifact update taught the engine layers it did not previously recognise, and the matches recorded
// against them were re-resolved. Recorded because it changes what a layer-filtered search over history returns.
export const MatchLayersReconciledSchema = event('SLM_MATCH_LAYERS_RECONCILED', {
	// the artifact whose arrival triggered the pass
	layerDataHash: z.string(),
	matchesUpdated: z.number(),
	// the ids that became resolvable, with what they resolved to. RAW: ids are rewritten to the resolved id;
	// an id that was already canonical only gains its parts.
	resolved: z.array(z.object({ from: z.string(), to: z.string(), matches: z.number() })),
	// how many matches still have no resolvable layer after the pass
	unresolvedRemaining: z.number(),
})
export type MatchLayersReconciled = z.infer<typeof MatchLayersReconciledSchema>

// SLM process lifecycle. SLM_APP_STARTED fires on every boot (system actor); SLM_APP_RESTARTED is the intentional
// restart-slm admin action recorded before shutdown (slm-user actor).
// the SLM build that was running. absent on events recorded before this was introduced.
const versionShape = { version: z.string().optional() }

export const AppStartedSchema = event('SLM_APP_STARTED', versionShape)
export type AppStarted = z.infer<typeof AppStartedSchema>

export const AppRestartedSchema = event('SLM_APP_RESTARTED', versionShape)
export type AppRestarted = z.infer<typeof AppRestartedSchema>

// a notice shown to every web user and warned to every in-game admin, sent over the control socket (see
// announcements.server.ts)
export const AnnouncementSentSchema = event('SLM_ANNOUNCEMENT_SENT', {
	message: z.string(),
	expiresAt: z.number(),
})
export type AnnouncementSent = z.infer<typeof AnnouncementSentSchema>

// a mutation the caller was refused. audit-only: it answers who tried to do what they may not
export const PermissionDeniedSchema = event('SLM_PERMISSION_DENIED', {
	// the rpc procedure, as its router path
	procedure: z.string(),
	failures: z.array(z.string()),
})
export type PermissionDenied = z.infer<typeof PermissionDeniedSchema>

// a periodic database backup (see backups.server.ts). audit-only: it records the snapshot that was taken and whether
// it made it to the configured offsite target.
export const BackupCreatedSchema = event('SLM_BACKUP_CREATED', {
	fileName: z.string(),
	sizeBytes: z.number(),
	// why the snapshot was taken. Defaulted rather than required: every row written before pre-migration backups
	// existed is a periodic one, so old rows read back correctly instead of being dropped by fromRow.
	reason: z.enum(['periodic', 'pre-migration']).default('periodic'),
	// absent for a pre-migration backup: it is taken before the app (and this event system) is up, so nobody timed it
	durationMs: z.number().optional(),
	// absent when no sftp target is configured; false when the upload failed (the local backup still exists)
	uploaded: z.boolean().optional(),
})
export type BackupCreated = z.infer<typeof BackupCreatedSchema>

// a settings value as it appeared in the audit log. Credentials (the rcon/sftp `connections` block) are recorded as
// having changed but their values are replaced with a marker, so the log never becomes a place to read secrets from.
// This matters beyond tidiness: the audit log is readable with global-settings:read, while the connection details
// themselves need server-settings:write-sensitive for the specific server.
export const REDACTED_SETTING = '[redacted]'
export const SettingChangeSchema = z.object({ path: z.string(), from: z.unknown(), to: z.unknown() })

// what the audit log keeps of a value at a settings path. Which paths hold credentials is the settings schema's
// knowledge (SETTINGS.redactSettingValue), handed in rather than imported, since the settings models import this one.
export type RedactSettingValue = (path: string, value: unknown) => unknown

// applied by toRow on the way to the database, so a caller that forgets to redact still can't persist a credential
export function redactSettingChanges(changes: SettingsUpdated['changes'], redact: RedactSettingValue): SettingsUpdated['changes'] {
	return changes?.map((c) => {
		const from = redact(c.path, c.from)
		const to = redact(c.path, c.to)
		return from === c.from && to === c.to ? c : { ...c, from, to }
	})
}

// a global (or per-server) settings change. global when serverId is null, per-server otherwise. audit-only.
export const SettingsUpdatedSchema = event('SLM_SETTINGS_UPDATED', {
	// the leaf paths this save actually changed, with their before/after values
	changes: z.array(SettingChangeSchema).optional(),
})
export type SettingsUpdated = z.infer<typeof SettingsUpdatedSchema>

// server registry admin action. targetServerId (not serverId) so the servers FK cascade can't delete a
// SLM_SERVER_REGISTRY_CHANGED(deleted) event along with the server it records.
export const ServerRegistryChangedSchema = event('SLM_SERVER_REGISTRY_CHANGED', {
	action: z.enum(['enabled', 'disabled', 'created', 'deleted', 'set-default']),
	targetServerId: z.string(),
	// the server's display name at the time of the action, so a deleted server is still identifiable
	targetServerName: z.string().optional(),
})
export type ServerRegistryChanged = z.infer<typeof ServerRegistryChangedSchema>

export const FilterChangedSchema = event('SLM_FILTER_CHANGED', {
	action: z.enum(['created', 'updated', 'deleted']),
	filterId: z.string(),
	// the filter's name at the time of the action: ids are opaque, and the filter may since have been renamed or deleted
	filterName: z.string().optional(),
	// for 'updated': which fields the edit actually touched (name, description, filter, ...)
	changedFields: z.array(z.string()).optional(),
})
export type FilterChanged = z.infer<typeof FilterChangedSchema>

// A failing filter node, with its message kept untranslated so each reader sees it in their own language
const FilterNodeProblemSchema = z.object({
	type: z.string(),
	ownerFilterId: z.string().nullable(),
	part: z.enum(['filter', 'missExemption']),
	path: z.array(z.string()),
	msg: z.custom<Msgs.TString>((value) => Msgs.isTString(value)),
})
export type FilterNodeProblem = z.infer<typeof FilterNodeProblemSchema>

export function toFilterNodeProblem(error: F.NodeValidationError): FilterNodeProblem {
	return { type: error.type, ownerFilterId: error.ownerFilterId, part: error.part, path: error.path, msg: error.msg }
}

// a stored filter stopped lowering, so every query that applies it skips it. Recorded once per transition, not
// while it stays broken.
export const FilterBrokenSchema = event('SLM_FILTER_BROKEN', {
	filterId: z.string(),
	filterName: z.string().optional(),
	errors: z.array(FilterNodeProblemSchema),
})
export type FilterBroken = z.infer<typeof FilterBrokenSchema>

export const FilterContributorChangedSchema = event('SLM_FILTER_CONTRIBUTOR_CHANGED', {
	action: z.enum(['added', 'removed']),
	filterId: z.string(),
	filterName: z.string().optional(),
	// who gained or lost contributor access: an individual user, or everyone holding a role
	contributor: z
		.discriminatedUnion('type', [
			z.object({ type: z.literal('user'), userId: USR.UserIdSchema }),
			z.object({ type: z.literal('role'), roleId: z.string() }),
		])
		.optional(),
})
export type FilterContributorChanged = z.infer<typeof FilterContributorChangedSchema>

export const RotationChangedSchema = event('SLM_ROTATION_CHANGED', {
	action: z.enum(['created', 'updated', 'deleted']),
	rotationId: z.string(),
	// the rotation's name at the time of the action: ids are opaque, and the rotation may since have been renamed or deleted
	rotationName: z.string().optional(),
	// for 'created': the rotation it was cloned from, if any
	clonedFrom: z.string().optional(),
	// for 'updated': which fields the edit touched (name, items, repeatRulesetId, ...)
	changedFields: z.array(z.string()).optional(),
})
export type RotationChanged = z.infer<typeof RotationChangedSchema>

export const RotationContributorChangedSchema = event('SLM_ROTATION_CONTRIBUTOR_CHANGED', {
	action: z.enum(['added', 'removed']),
	rotationId: z.string(),
	rotationName: z.string().optional(),
	contributor: z
		.discriminatedUnion('type', [
			z.object({ type: z.literal('user'), userId: USR.UserIdSchema }),
			z.object({ type: z.literal('role'), roleId: z.string() }),
		])
		.optional(),
})
export type RotationContributorChanged = z.infer<typeof RotationContributorChangedSchema>

// a user acting on their own account
export const UserAccountChangedSchema = event('SLM_USER_ACCOUNT_CHANGED', {
	action: z.enum(['steam-linked', 'steam-unlinked', 'nickname-updated', 'bm-token-set', 'bm-token-removed']),
	// for steam-linked / steam-unlinked: the accounts this action linked or unlinked (as strings; a steam64 id
	// doesn't survive a trip through JSON as a number)
	steamIds: z.array(z.string()).optional(),
	// whose account was changed, when that is not the actor: an admin linking a steam account on somebody else's
	// behalf. Absent means the actor changed their own. A discord id, as a string, for the same reason as above.
	subjectDiscordId: z.string().optional(),
	// for nickname-updated: null means the nickname was cleared, falling back to the discord username
	prevNickname: z.string().nullable().optional(),
	nickname: z.string().nullable().optional(),
})
export type UserAccountChanged = z.infer<typeof UserAccountChangedSchema>

// a user creating or revoking one of their own access tokens. Names the token by its name and display prefix, never
// any of its secret
export const ApiTokenChangedSchema = event('SLM_API_TOKEN_CHANGED', {
	action: z.enum(['created', 'access-changed', 'revoked']),
	name: z.string(),
	displayPrefix: z.string(),
})
export type ApiTokenChanged = z.infer<typeof ApiTokenChangedSchema>

// a user authorizing an OAuth client, or the authorization being revoked. Names the grant by its client's name and
// the display prefix its access tokens begin with, never any of their secret
export const OauthGrantChangedSchema = event('SLM_OAUTH_GRANT_CHANGED', {
	action: z.enum(['authorized', 'access-changed', 'revoked']),
	clientName: z.string(),
	displayPrefix: z.string(),
})
export type OauthGrantChanged = z.infer<typeof OauthGrantChangedSchema>

export const PlayerFlagsUpdatedSchema = event('SLM_PLAYER_FLAGS_UPDATED', {
	playerId: SM.PlayerIdSchema,
	// the flags added and removed by this action (id + name resolved from the org's flag list), each with the reason
	// given for that flag alone, as posted to its BM note. `reason` is absent on events recorded before reasons
	// existed, and on flags nothing required one for.
	added: z.array(z.object({ id: z.string(), name: z.string(), reason: z.string().optional() })),
	removed: z.array(z.object({ id: z.string(), name: z.string(), reason: z.string().optional() })),
})
export type PlayerFlagsUpdated = z.infer<typeof PlayerFlagsUpdatedSchema>

export const PlayerNoteAddedSchema = event('SLM_PLAYER_NOTE_ADDED', {
	playerId: SM.PlayerIdSchema,
	// as the admin wrote it, without the signature SLM adds on BM
	note: z.string(),
})
export type PlayerNoteAdded = z.infer<typeof PlayerNoteAddedSchema>

export const QueueUpdatedSchema = event('SLM_QUEUE_UPDATED', {
	// what drove the queue change:
	//  - 'user-edit': an SLM user (or an internal SLM op like a vote result) changed the queue
	//  - 'roll': the map rolled and the queue advanced
	//  - 'external-layer-change': SLM reconciled its queue to a layer set outside SLM (in-game admin / other RCON)
	trigger: z.enum(['user-edit', 'roll', 'external-layer-change']),
	// all shared-layer-list operations since the last save (the opId span carried by request-list-save)
	ops: z.array(SLL.OperationSchema),
	// the saved queue before and after this save -- diffed to show the net change
	prevList: LL.ListSchema,
	list: LL.ListSchema,
	// how a 'user-edit' save was performed. `force` is the queue panel's force-save toggle (save while others are
	// still editing); `overrodeEditors` are the users who were mid-edit when it landed. absent for roll/external
	// saves, and on events recorded before this was introduced.
	save: z
		.object({
			force: z.boolean(),
			overrodeEditors: z.array(USR.UserIdSchema),
		})
		.optional(),
	// for an 'external-layer-change' save: the server MAP_SET it reconciled to, so the feed can show the two as one entry
	externalEventId: z.number().optional(),
})
export type QueueUpdated = z.infer<typeof QueueUpdatedSchema>

// the queued (saved) teamswaps changed. like SLM_QUEUE_UPDATED, the before/after collections are carried and diffed
// rather than the ops, so churn that cancelled out before the save produces no change at all. the source on each
// swap attributes it to whoever queued that player, which is not necessarily whoever saved.
export const TeamswapsUpdatedSchema = event('SLM_TEAMSWAPS_UPDATED', {
	trigger: TSW.SaveTriggerSchema,
	prevSwaps: TSW.TeamswapCollectionSchema,
	swaps: TSW.TeamswapCollectionSchema,
	// for a 'counterbalance' re-pick: the team sizes after the saved swaps, before and after it
	balance: z.object({ before: TSW.TeamCountsSchema, after: TSW.TeamCountsSchema }).optional(),
})
export type TeamswapsUpdated = z.infer<typeof TeamswapsUpdatedSchema>

// switch requests fulfilled: the targets asked to change teams (/switch) and were force-switched, by the queue
// draining (system actor), an immediate /switch (ingame-user), or the window's "switch now" (slm-user)
export const SwitchRequestsFulfilledSchema = event('SLM_SWITCH_REQUESTS_FULFILLED', {
	targets: z.array(SM.PlayerIdSchema),
	// a just-connected player moved to the other team to make room, when the fulfillment used one
	movedConnector: SM.PlayerIdSchema.optional(),
})
export type SwitchRequestsFulfilled = z.infer<typeof SwitchRequestsFulfilledSchema>

// a layer template was pushed onto the backburner (/reqlayer or the layer-requests panel)
export const LayerRequestAddedSchema = event('SLM_LAYER_REQUEST_ADDED', {
	itemId: z.string(),
	description: z.string(),
})
export type LayerRequestAdded = z.infer<typeof LayerRequestAddedSchema>

// backburner templates were removed without being satisfied (explicit removal, or eviction by the owner's newest request)
export const LayerRequestRemovedSchema = event('SLM_LAYER_REQUEST_REMOVED', {
	itemIds: z.array(z.string()).min(1),
	descriptions: z.array(z.string()),
})
export type LayerRequestRemoved = z.infer<typeof LayerRequestRemovedSchema>

// generation satisfied these backburner templates: the generated layer matches all of them
export const LayerRequestConsumedSchema = event('SLM_LAYER_REQUEST_CONSUMED', {
	itemIds: z.array(z.string()).min(1),
	descriptions: z.array(z.string()),
	layerId: L.LayerIdSchema,
	// the queue item the generated layer went into. absent on events recorded before this was introduced.
	queueItemId: LL.ItemIdSchema.optional(),
	// who made each request and when, in itemIds' order. `playerId` is the in-game requester as the roster knew them
	// when the request was consumed, absent for a request made from the web or by a player who has since left.
	requests: z
		.array(z.object({ requester: USR.GuiOrChatUserIdSchema, playerId: SM.PlayerIdSchema.optional(), requestedAt: z.number() }))
		.optional(),
})
export type LayerRequestConsumed = z.infer<typeof LayerRequestConsumedSchema>

// generation drew the next layer or vote without some of the server's configured filters, because they cannot be applied
export const LayerGeneratedWithoutFiltersSchema = event('SLM_LAYER_GENERATED_WITHOUT_FILTERS', {
	// the generated layer, or a generated vote's choices
	layerIds: z.array(L.LayerIdSchema).min(1),
	vote: z.boolean(),
	queueItemId: LL.ItemIdSchema,
	skipped: z
		.array(
			z.object({
				constraintId: z.string(),
				constraintType: z.string(),
				filterId: z.string().optional(),
				filterName: z.string().optional(),
				errors: z.array(FilterNodeProblemSchema),
			}),
		)
		.min(1),
})
export type LayerGeneratedWithoutFilters = z.infer<typeof LayerGeneratedWithoutFiltersSchema>

// the plugin the server settings chose to generate layers failed or was not running, so SLM's own generator drew
// the queue item instead
export const LayerGeneratorFailedSchema = event('SLM_LAYER_GENERATOR_FAILED', {
	pluginId: z.string(),
	reason: LGEN.GeneratorFailureSchema,
	// the error or the invalid result, in english, for 'error' and 'invalid-result'
	detail: z.string().optional(),
	queueItemId: LL.ItemIdSchema,
})
export type LayerGeneratorFailed = z.infer<typeof LayerGeneratorFailedSchema>

// SLM set the next layer on the server. reason 'queue-updated' folds into its cause (the SLM_QUEUE_UPDATED linked via
// causeId) and is audit-only; reason 'override' is when SLM set the layer back over an external set, and gets a feed
// entry naming who it overrode.
export const MapSetSchema = event('SLM_MAP_SET', {
	layerId: L.LayerIdSchema,
	reason: z.enum(['queue-updated', 'override']),
	// for reason 'override': the external actor whose set SLM overrode. 'unknown' is a layer SLM found already set
	// rather than watched anyone set (the usual case on startup), where naming an actor would invent one.
	overrode: z
		.discriminatedUnion('type', [
			z.object({ type: z.literal('player'), playerId: SM.PlayerIdSchema }),
			z.object({ type: z.literal('rcon') }),
			z.object({ type: z.literal('unknown') }),
		])
		.optional(),
	// the queue item whose layer was set. absent on events recorded before this was introduced.
	itemId: LL.ItemIdSchema.optional(),
	// for reason 'override': the server MAP_SET that SLM overrode
	overrodeEventId: z.number().optional(),
})
export type MapSet = z.infer<typeof MapSetSchema>

// something a plugin wants on the record. `name` scopes within the plugin; the payload is the plugin's
// own shape, carried opaquely (a plugin's schema is not ours to validate on read).
export const PluginEventSchema = event('SLM_PLUGIN_EVENT', {
	pluginId: z.string(),
	name: z.string(),
	payload: z.unknown(),
	// one line for the feed/audit log; plugins render their own richer UI elsewhere
	message: z.string(),
})
export type PluginEvent = z.infer<typeof PluginEventSchema>

// an uninstalled plugin's leftovers, removed on request. Names the tables, since once they are dropped
// nothing else records that they existed.
export const PluginDataPurgedSchema = event('SLM_PLUGIN_DATA_PURGED', {
	pluginId: z.string(),
	tables: z.array(z.string()),
})
export type PluginDataPurged = z.infer<typeof PluginDataPurgedSchema>

// a save of a plugin's settings from the settings page. Paths are rooted at `enabled`, `config`, `commands` or
// `comments`.
export const PluginSettingsUpdatedSchema = event('SLM_PLUGIN_SETTINGS_UPDATED', {
	pluginId: z.string(),
	changes: z.array(SettingChangeSchema),
})
export type PluginSettingsUpdated = z.infer<typeof PluginSettingsUpdatedSchema>

// a run of a job a plugin scheduled (see SJOB). Recorded by SLM rather than the plugin, attributed to whoever pressed
// Run now or else the plugin. serverId is null for a job not tied to a server.
const scheduledJobRunShape = {
	pluginId: z.string(),
	jobId: z.string(),
	// "@<time>" for a recurring occurrence, "manual:<time>" for a Run now of a recurring job, else the plugin's key
	key: z.string(),
	scheduledFor: z.number(),
	manual: z.boolean(),
	attempt: z.number(),
}

export const ScheduledJobSuccessSchema = event('SLM_SCHEDULED_JOB_SUCCESS', scheduledJobRunShape)
export type ScheduledJobSuccess = z.infer<typeof ScheduledJobSuccessSchema>

export const ScheduledJobFailedSchema = event('SLM_SCHEDULED_JOB_FAILED', { ...scheduledJobRunShape, error: z.string() })
export type ScheduledJobFailed = z.infer<typeof ScheduledJobFailedSchema>

// a running run stopped by throwing its abort after an admin or the plugin cancelled it
export const ScheduledJobCancelledSchema = event('SLM_SCHEDULED_JOB_CANCELLED', scheduledJobRunShape)
export type ScheduledJobCancelled = z.infer<typeof ScheduledJobCancelledSchema>

export const AppEventSchema = z.discriminatedUnion('type', [
	PlayerWarnedSchema,
	SquadDisbandedSchema,
	PlayerRemovedFromSquadSchema,
	TeamChangeForcedSchema,
	PlayerKilledSchema,
	SquadRenamedSchema,
	CommanderDemotedSchema,
	FogOfWarToggledSchema,
	BroadcastSentSchema,
	RconCommandRunSchema,
	PlayerKickedSchema,
	TimeoutCancelledSchema,
	MatchEndedSchema,
	VoteStartedSchema,
	VoteEndedSchema,
	VoteAbortedSchema,
	MatchLayersReconciledSchema,
	QueueUpdatedSchema,
	TeamswapsUpdatedSchema,
	SwitchRequestsFulfilledSchema,
	LayerRequestAddedSchema,
	LayerRequestRemovedSchema,
	LayerRequestConsumedSchema,
	LayerGeneratedWithoutFiltersSchema,
	LayerGeneratorFailedSchema,
	SettingsUpdatedSchema,
	ServerRegistryChangedSchema,
	FilterChangedSchema,
	FilterBrokenSchema,
	FilterContributorChangedSchema,
	RotationChangedSchema,
	RotationContributorChangedSchema,
	UserAccountChangedSchema,
	ApiTokenChangedSchema,
	OauthGrantChangedSchema,
	PlayerFlagsUpdatedSchema,
	PlayerNoteAddedSchema,
	AppStartedSchema,
	AppRestartedSchema,
	AnnouncementSentSchema,
	PermissionDeniedSchema,
	BackupCreatedSchema,
	MapSetSchema,
	PluginEventSchema,
	PluginDataPurgedSchema,
	PluginSettingsUpdatedSchema,
	ScheduledJobSuccessSchema,
	ScheduledJobFailedSchema,
	ScheduledJobCancelledSchema,
])
/** Open: new members may be added without a breaking plugin API bump (see API_VERSION). */
export type AppEvent = z.infer<typeof AppEventSchema>

// Whether this event belongs in the live activity feed, as opposed to being audit-log-only. The audit log records
// what SLM did; the feed only wants what's worth reading, and a queue-driven SLM_MAP_SET says nothing its SLM_QUEUE_UPDATED
// hasn't already said.
//
// Both sides of the feed have to agree on this: emitAppEvent vs persistAppEvent applies it when the event happens,
// and the backfill that rebuilds the buffer from the db applies it again -- an unfiltered backfill puts audit-only
// events into the feed on the next restart, which is not a state the live path can ever produce.
export function isFeedVisible(event: AppEvent): boolean {
	// 'queue-updated' folds into the SLM_QUEUE_UPDATED it links to via causeId; 'override' is news (SLM put the layer
	// back over someone else's set) and names who it overrode
	if (event.type === 'SLM_MAP_SET') return event.reason === 'override'
	return true
}

export type AppEventType = AppEvent['type']

// What each app event is about, in the same extractor form the server events use (see event-meta.models.ts).
// Players here are the event's subjects -- targets, a disbanded squad's members -- never its actor, which is a
// column of its own.
export const APP_EVENT_META = {
	SLM_PLAYER_WARNED: EM.meta<PlayerWarned>({ players: [{ assocType: 'player', get: (e) => e.targets }] }),
	SLM_PLAYER_REMOVED_FROM_SQUAD: EM.meta<PlayerRemovedFromSquad>({ players: [{ assocType: 'player', get: (e) => e.targets }] }),
	SLM_TEAM_CHANGE_FORCED: EM.meta<TeamChangeForced>({ players: [{ assocType: 'player', get: (e) => e.targets }] }),
	SLM_PLAYER_KILLED: EM.meta<PlayerKilled>({ players: [{ assocType: 'player', get: (e) => e.targets }] }),
	SLM_PLAYER_KICKED: EM.meta<PlayerKicked>({ players: [{ assocType: 'player', get: (e) => e.targets }] }),
	SLM_SQUAD_DISBANDED: EM.meta<SquadDisbanded>({ players: [{ assocType: 'player', get: (e) => e.members }] }),
	SLM_COMMANDER_DEMOTED: EM.meta<CommanderDemoted>({ players: [{ assocType: 'player', get: (e) => e.target }] }),
	SLM_TIMEOUT_CANCELLED: EM.meta<TimeoutCancelled>({ players: [{ assocType: 'player', get: (e) => e.target }] }),
	SLM_PLAYER_FLAGS_UPDATED: EM.meta<PlayerFlagsUpdated>({ players: [{ assocType: 'player', get: (e) => e.playerId }] }),
	SLM_PLAYER_NOTE_ADDED: EM.meta<PlayerNoteAdded>({ players: [{ assocType: 'player', get: (e) => e.playerId }] }),
	SLM_TEAMSWAPS_UPDATED: EM.meta<TeamswapsUpdated>({
		players: [{ assocType: 'player', get: (e) => summarizeTeamswapChanges(e).map((c) => c.playerId) }],
		users: [{ get: (e) => summarizeTeamswapChanges(e).map((c) => (c.kind === 'added' ? c.byUserId : undefined)) }],
	}),
	SLM_SWITCH_REQUESTS_FULFILLED: EM.meta<SwitchRequestsFulfilled>({
		players: [{ assocType: 'player', get: (e) => [...e.targets, e.movedConnector] }],
	}),
	SLM_MAP_SET: EM.meta<MapSet>({
		players: [{ assocType: 'player', get: (e) => (e.overrode?.type === 'player' ? e.overrode.playerId : undefined) }],
		layers: [{ kind: 'set', get: (e) => e.layerId }],
		items: [{ get: (e) => e.itemId }],
	}),
	SLM_VOTE_STARTED: EM.meta<VoteStarted>({
		layers: [{ kind: 'offered', get: (e) => (e.vote.kind === 'layer' ? e.vote.choices : undefined) }],
		items: [{ get: (e) => (e.vote.kind === 'layer' ? e.vote.itemId : undefined) }],
		vote: (e) => voteFacts(e),
	}),
	SLM_VOTE_ENDED: EM.meta<VoteEnded>({
		layers: [
			{ kind: 'set', get: (e) => (e.vote.kind === 'layer' ? e.vote.winnerLayerId : undefined) },
			{ kind: 'offered', get: (e) => (e.vote.kind === 'layer' ? e.vote.tally?.map((t) => t.layerId) : undefined) },
		],
		items: [{ get: (e) => (e.vote.kind === 'layer' ? e.vote.itemId : undefined) }],
		vote: (e) => {
			const decided = e.vote.kind === 'layer' ? e.vote.winnerLayerId !== null : e.vote.winner !== null
			const winner = e.vote.kind === 'layer' ? e.vote.winnerLabel : (e.vote.winner ?? undefined)
			return { ...voteFacts(e), outcome: decided ? 'winner' : 'insufficient-votes', winner }
		},
	}),
	SLM_LAYER_REQUEST_CONSUMED: EM.meta<LayerRequestConsumed>({
		layers: [{ kind: 'queued', get: (e) => e.layerId }],
		players: [{ assocType: 'player', get: (e) => e.requests?.map((r) => r.playerId) }],
		users: [{ get: (e) => e.requests?.map((r) => r.requester.discordId) }],
		items: [{ get: (e) => e.queueItemId }],
	}),
	SLM_LAYER_GENERATED_WITHOUT_FILTERS: EM.meta<LayerGeneratedWithoutFilters>({
		layers: [
			{ kind: 'queued', get: (e) => (e.vote ? undefined : e.layerIds) },
			{ kind: 'offered', get: (e) => (e.vote ? e.layerIds : undefined) },
		],
		items: [{ get: (e) => e.queueItemId }],
	}),
	SLM_LAYER_GENERATOR_FAILED: EM.meta<LayerGeneratorFailed>({
		items: [{ get: (e) => e.queueItemId }],
	}),
	// the net change, not the whole list: re-indexing every queued layer on every save would make "when was
	// Gorodok queued" answer with every save it sat through
	SLM_QUEUE_UPDATED: EM.meta<QueueUpdated>({
		layers: [{ kind: 'queued', get: (e) => summarizeQueueChanges(e).flatMap((c) => c.layerIds) }],
		items: [{ get: queueUpdatedItemIds }],
		users: [
			{ get: (e) => summarizeQueueChanges(e).map((c) => (c.actor.type === 'slm-user' ? c.actor.userId : undefined)) },
			{ get: (e) => e.save?.overrodeEditors },
		],
	}),
	SLM_SQUAD_RENAMED: EM.meta<SquadRenamed>(),
	SLM_FOG_OF_WAR_TOGGLED: EM.meta<FogOfWarToggled>(),
	SLM_BROADCAST_SENT: EM.meta<BroadcastSent>(),
	SLM_RCON_COMMAND_RUN: EM.meta<RconCommandRun>(),
	SLM_MATCH_ENDED: EM.meta<MatchEnded>(),
	SLM_VOTE_ABORTED: EM.meta<VoteAborted>({
		items: [{ get: (e) => (e.vote.kind === 'layer' ? e.vote.itemId : undefined) }],
		vote: (e) => ({ ...voteFacts(e), outcome: 'aborted' satisfies V.VoteOutcome }),
	}),
	SLM_LAYER_REQUEST_ADDED: EM.meta<LayerRequestAdded>(),
	SLM_LAYER_REQUEST_REMOVED: EM.meta<LayerRequestRemoved>(),
	SLM_SETTINGS_UPDATED: EM.meta<SettingsUpdated>(),
	SLM_SERVER_REGISTRY_CHANGED: EM.meta<ServerRegistryChanged>(),
	SLM_FILTER_CHANGED: EM.meta<FilterChanged>(),
	SLM_FILTER_BROKEN: EM.meta<FilterBroken>(),
	SLM_FILTER_CONTRIBUTOR_CHANGED: EM.meta<FilterContributorChanged>(),
	SLM_ROTATION_CHANGED: EM.meta<RotationChanged>(),
	SLM_ROTATION_CONTRIBUTOR_CHANGED: EM.meta<RotationContributorChanged>(),
	SLM_USER_ACCOUNT_CHANGED: EM.meta<UserAccountChanged>(),
	SLM_API_TOKEN_CHANGED: EM.meta<ApiTokenChanged>(),
	SLM_OAUTH_GRANT_CHANGED: EM.meta<OauthGrantChanged>(),
	SLM_APP_STARTED: EM.meta<AppStarted>(),
	SLM_APP_RESTARTED: EM.meta<AppRestarted>(),
	SLM_ANNOUNCEMENT_SENT: EM.meta<AnnouncementSent>(),
	SLM_PERMISSION_DENIED: EM.meta<PermissionDenied>(),
	SLM_BACKUP_CREATED: EM.meta<BackupCreated>(),
	SLM_PLUGIN_EVENT: EM.meta<PluginEvent>(),
	SLM_PLUGIN_DATA_PURGED: EM.meta<PluginDataPurged>(),
	SLM_PLUGIN_SETTINGS_UPDATED: EM.meta<PluginSettingsUpdated>(),
	SLM_SCHEDULED_JOB_SUCCESS: EM.meta<ScheduledJobSuccess>(),
	SLM_SCHEDULED_JOB_FAILED: EM.meta<ScheduledJobFailed>(),
	SLM_SCHEDULED_JOB_CANCELLED: EM.meta<ScheduledJobCancelled>(),
	SLM_MATCH_LAYERS_RECONCILED: EM.meta<MatchLayersReconciled>(),
	// checked per key rather than against one widened EventMeta, so a declaration whose extractor reads a field
	// its own event does not have fails here
} satisfies { [K in AppEventType]: EM.EventMeta<Extract<AppEvent, { type: K }>> }

function metaOf(e: AppEvent): EM.EventMeta<AppEvent> {
	return APP_EVENT_META[e.type] as EM.EventMeta<AppEvent>
}

// the players involved in an app event (targets, or a disbanded squad's members) as eos ids
export function involvedPlayerIds(e: AppEvent): SM.PlayerId[] {
	const ids: SM.PlayerId[] = []
	for (const playerMeta of metaOf(e).players) {
		for (const player of EM.iterAssocValues(playerMeta.get(e))) {
			ids.push(typeof player === 'object' ? SM.PlayerIds.getPlayerId(player.ids) : player)
		}
	}
	return ids
}

export function* iterAssocLayerIds(e: AppEvent): Generator<readonly [L.LayerId, EM.LayerAssocKind]> {
	yield* EM.iterAssocLayers(metaOf(e), e)
}

export function* iterAssocItemIds(e: AppEvent): Generator<LL.ItemId> {
	const seen = new Set<LL.ItemId>()
	for (const itemMeta of metaOf(e).items) {
		for (const itemId of EM.iterAssocValues(itemMeta.get(e))) {
			if (seen.has(itemId)) continue
			seen.add(itemId)
			yield itemId
		}
	}
}

export function* iterAssocUserIds(e: AppEvent): Generator<USR.UserId> {
	// the actor is on the envelope rather than in any payload, so it is yielded here instead of being declared
	// identically on all 36 metas
	if (e.actor.type === 'slm-user') yield e.actor.userId
	for (const userMeta of metaOf(e).users) {
		yield* EM.iterAssocValues(userMeta.get(e))
	}
}

// What actually drove a SLM_QUEUE_UPDATED. A save the queue made for itself -- drawing the next layer, applying a vote
// result -- is a `user-edit` save with a system actor, which otherwise reads as "SLM updated the queue" and says
// nothing about what happened.
export type QueueUpdateKind = 'roll' | 'external-layer-change' | 'generated' | 'vote-result' | 'force-save' | 'save'

export function queueUpdateKind(e: QueueUpdated): QueueUpdateKind {
	if (e.trigger === 'roll') return 'roll'
	if (e.trigger === 'external-layer-change') return 'external-layer-change'
	// the op that triggered the save is the last of the span (see request-list-save)
	const triggerOp = e.ops[e.ops.length - 1]
	if (triggerOp?.op === 'queue-item-generated') return 'generated'
	if (triggerOp?.op === 'set-vote-result') return 'vote-result'
	return e.save?.force ? 'force-save' : 'save'
}

// the actor a queue sync was reconciling against, for an 'external-layer-change' save. Carried by the op rather than
// by the event's actor, which can only name a player (an rcon tool and a layer SLM merely found are both 'system').
export function queueUpdateExternalSource(e: QueueUpdated) {
	const triggerOp = e.ops[e.ops.length - 1]
	return triggerOp?.op === 'unshift-first-saved-layer' ? triggerOp.externalSource : undefined
}

/**
 * The server event an app event was written in reaction to: the in-game or external MAP_SET that a queue sync
 * followed, or that an override undid. The server event was persisted first, so it cannot name the app event the way
 * an SLM-caused server event does (see ActionSource), and the feed folds it in from this side instead.
 */
export function reactedToServerEventId(e: AppEvent): number | undefined {
	// a layer SLM found already set ('unknown') was set by nobody SLM saw, and its server event says so on its own line
	if (e.type === 'SLM_MAP_SET') return e.overrode && e.overrode.type !== 'unknown' ? e.overrodeEventId : undefined
	if (e.type === 'SLM_QUEUE_UPDATED' && e.trigger === 'external-layer-change') {
		const triggerOp = e.ops[e.ops.length - 1]
		if (triggerOp?.op !== 'unshift-first-saved-layer' || !triggerOp.externalSource || triggerOp.externalSource.type === 'unknown') return
		return e.externalEventId
	}
	return undefined
}

// verb phrases with the actor left off, for the audit log
// ---- SLM_QUEUE_UPDATED change attribution ----

// a net change the save made to the queue, attributed to whoever caused it. the op span gives attribution (only
// client ops carry a userId) while the prevList/list diff gives the net effect, so churn that cancelled out before
// the save (an item added and then deleted again) produces no change at all.
export type QueueChange = { itemId: LL.ItemId; actor: Actor; layerIds: L.LayerId[]; isVote: boolean } & (
	| { kind: 'added'; index: number }
	| { kind: 'removed' }
	| { kind: 'edited'; prevLayerIds: L.LayerId[] }
	| { kind: 'moved'; fromIndex: number; toIndex: number }
)

/**
 * What an op is attributed to. The source is authoritative where it exists, since it is the only thing that
 * can name a plugin; `userId` covers the ops that carry no source.
 */
export function opActor(op: SLL.Operation): Actor {
	// backburner ops carry a `source` of their own that names a user rather than a provenance, so narrow on
	// the discriminant rather than the field name
	const source = 'source' in op && op.source && 'type' in op.source ? op.source : undefined
	if (source?.type === 'plugin') return { type: 'plugin', pluginId: source.pluginId }
	if (source?.type === 'manual') return { type: 'slm-user', userId: source.userId }
	if ('userId' in op && op.userId !== undefined) return { type: 'slm-user', userId: op.userId }
	return { type: 'system' }
}

// the last actor to touch each item within the op span. an op naming neither a source nor a user is a
// server-side op (a roll, a vote result, a generated item), which is SLM acting on its own.
function actorsByItem(ops: SLL.Operation[]): Map<LL.ItemId, Actor> {
	const actors = new Map<LL.ItemId, Actor>()
	const byId = new Map(ops.map((op) => [op.opId, op]))
	// a revert touches what the ops it reverts touched. One reverted before this span leaves nothing to attribute
	const attribute = (op: SLL.Operation, actor: Actor) => {
		switch (op.op) {
			case 'add':
				// a vote item's choices are added with it, so attribute the whole subtree
				for (const { item } of LL.iterItems(op.items)) actors.set(item.itemId, actor)
				break
			case 'clear':
				for (const itemId of op.itemIds) actors.set(itemId, actor)
				break
			case 'queue-item-generated':
				actors.set(op.item.itemId, actor)
				break
			case 'set-vote-result':
				actors.set(op.voteItemId, actor)
				break
			case 'move':
			case 'swap-factions':
			case 'edit-layer':
			case 'add-tag':
			case 'remove-tag':
			case 'add-note':
			case 'edit-note':
			case 'delete-note':
			case 'clone':
			case 'configure-vote':
			case 'delete':
			case 'unshift-first-saved-layer':
				actors.set(op.itemId, actor)
				break
			case 'revert':
				for (const opId of op.opIds) {
					const reverted = byId.get(opId)
					if (reverted) attribute(reverted, actor)
				}
				break
			// carry no item of their own: shift-first-saved-layer drops whatever was at the head of the queue, and
			// the rest are session bookkeeping. backburner ops never touch queue items (their attribution is
			// carried by the LAYER_REQUEST_* events instead)
			case 'init':
			case 'set-generate-when-empty':
			case 'shift-first-saved-layer':
			case 'save':
			case 'save-completed':
			case 'reset-to-saved':
			case 'discard-abandoned-queue-edits':
			case 'discard-abandoned-request-edits':
			case 'backburner-add':
			case 'backburner-update':
			case 'backburner-remove':
			case 'backburner-reorder':
			case 'backburner-combine':
			case 'backburner-write-saved':
			case 'backburner-save':
			case 'backburner-reset':
				break
			default:
				assertNever(op)
		}
	}
	for (const op of ops) attribute(op, opActor(op))
	return actors
}

function itemLayerIds(item: LL.Item): L.LayerId[] {
	return [...LL.getAllItemLayerIds(item)]
}

// a vote item can change without any of its layers changing (its config was edited, or its result came in)
function voteStateOf(item: LL.Item) {
	if (!LL.isVoteItem(item)) return undefined
	return { config: item.voteConfig, result: item.endingVoteState }
}

// likewise an item can change by being tagged or annotated alone, which moves no layer id. Covers a vote item's choices
// too, since they carry their own tags and notes, and a change inside a vote reads as an edit of the vote.
function tagsOf(item: LL.Item) {
	return [...LL.iterItems([item])].map(({ item }) => (item.type === 'single-list-item' ? (item.tags ?? []) : []))
}

function notesOf(item: LL.Item) {
	return [...LL.iterItems([item])].map(({ item }) => (item.type === 'single-list-item' ? (item.notes ?? []) : []))
}

// the items that actually moved, as opposed to the ones a neighbouring insert or delete shifted along. the longest
// common subsequence of the surviving items is the part that held its relative order, so everything outside it is
// what someone dragged.
function movedItemIds(prevIds: LL.ItemId[], nextIds: LL.ItemId[]): Set<LL.ItemId> {
	const survivors = new Set(nextIds)
	const existing = new Set(prevIds)
	const before = prevIds.filter((id) => survivors.has(id))
	const after = nextIds.filter((id) => existing.has(id))
	const lengths: number[][] = Array.from({ length: before.length + 1 }, () => new Array(after.length + 1).fill(0))
	for (let i = before.length - 1; i >= 0; i--) {
		for (let j = after.length - 1; j >= 0; j--) {
			lengths[i][j] = before[i] === after[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1])
		}
	}
	const kept = new Set<LL.ItemId>()
	let i = 0
	let j = 0
	while (i < before.length && j < after.length) {
		if (before[i] === after[j]) {
			kept.add(before[i])
			i++
			j++
		} else if (lengths[i + 1][j] >= lengths[i][j + 1]) i++
		else j++
	}
	return new Set(before.filter((id) => !kept.has(id)))
}

// The items a SLM_QUEUE_UPDATED touched: every item an op in its span acted on, including edits that cancelled out
// before the save, plus the item that became the next layer by the save.
function queueUpdatedItemIds(e: QueueUpdated): LL.ItemId[] {
	const ids = [...actorsByItem(e.ops).keys(), ...summarizeQueueChanges(e).map((c) => c.itemId)]
	const head = e.list[0]?.itemId
	if (head !== undefined && head !== e.prevList[0]?.itemId) ids.push(head)
	return ids
}

// the net changes a SLM_QUEUE_UPDATED made to the saved queue, in queue order (removals last). Only top-level items are
// reported: a change inside a vote item (a choice added, the config edited, the result set) reads as an edit of that
// item, which is how the queue displays it anyway.
export function summarizeQueueChanges(e: QueueUpdated): QueueChange[] {
	const actors = actorsByItem(e.ops)
	// an item nobody's op touched (its op span was truncated, or it predates this event) falls back to whoever the
	// event as a whole is attributed to
	const actorFor = (itemId: LL.ItemId) => actors.get(itemId) ?? e.actor
	const prev = new Map(e.prevList.map((item, index) => [item.itemId, { item, index }]))
	const next = new Map(e.list.map((item, index) => [item.itemId, { item, index }]))
	const moved = movedItemIds(
		e.prevList.map((i) => i.itemId),
		e.list.map((i) => i.itemId),
	)

	const changes: QueueChange[] = []
	for (const [itemId, { item, index }] of next) {
		const before = prev.get(itemId)
		const layerIds = itemLayerIds(item)
		const isVote = LL.isVoteItem(item)
		if (!before) {
			// an added item records who added it on the item itself, which survives even if the op span doesn't cover it
			const actor: Actor =
				item.source.type === 'manual'
					? { type: 'slm-user', userId: item.source.userId }
					: item.source.type === 'plugin'
						? { type: 'plugin', pluginId: item.source.pluginId }
						: actorFor(itemId)
			changes.push({ kind: 'added', itemId, index, layerIds, isVote, actor })
			continue
		}
		const prevLayerIds = itemLayerIds(before.item)
		if (
			!Obj.deepEqual(prevLayerIds, layerIds) ||
			!Obj.deepEqual(voteStateOf(before.item), voteStateOf(item)) ||
			!Obj.deepEqual(tagsOf(before.item), tagsOf(item)) ||
			!Obj.deepEqual(notesOf(before.item), notesOf(item))
		) {
			changes.push({ kind: 'edited', itemId, layerIds, prevLayerIds, isVote, actor: actorFor(itemId) })
		}
		if (moved.has(itemId)) {
			changes.push({ kind: 'moved', itemId, layerIds, isVote, fromIndex: before.index, toIndex: index, actor: actorFor(itemId) })
		}
	}
	for (const [itemId, { item }] of prev) {
		if (next.has(itemId)) continue
		changes.push({ kind: 'removed', itemId, layerIds: itemLayerIds(item), isVote: LL.isVoteItem(item), actor: actorFor(itemId) })
	}
	return changes
}

// ---- SLM_TEAMSWAPS_UPDATED change attribution ----

// a net change the save made to the queued teamswaps. only an added swap carries an actor: the swap records
// who queued that player (which is not necessarily whoever saved), while nothing records who removed one.
export type TeamswapChange = { playerId: SM.PlayerId; toTeam: MH.NormedTeamId } & (
	| { kind: 'added'; byUserId?: USR.UserId }
	| { kind: 'removed' }
)

// a player queued for a different team than before reads as an add (to the new team); the stale destination is not
// worth a line of its own
export function summarizeTeamswapChanges(e: TeamswapsUpdated): TeamswapChange[] {
	const changes: TeamswapChange[] = []
	for (const [playerId, _swap] of e.swaps) {
		const prev = e.prevSwaps.get(playerId)
		if (prev?.toTeam === _swap.toTeam) continue
		changes.push({ kind: 'added', playerId, toTeam: _swap.toTeam, byUserId: _swap.source.discordId })
	}
	for (const [playerId, _swap] of e.prevSwaps) {
		if (e.swaps.has(playerId)) continue
		changes.push({ kind: 'removed', playerId, toTeam: _swap.toTeam })
	}
	return changes
}

// constructs an app event, allocating its id and defaulting its time. instanceId is stamped later, at persist time.
export function create<E extends AppEvent>(fields: Omit<E, 'id' | 'time' | 'instanceId'> & { time?: number }): E {
	return {
		...fields,
		id: createAppEventId(),
		time: fields.time ?? Date.now(),
		instanceId: null,
	} as unknown as E
}

// ---- persistence (appEvents table); actor is flattened into columns, payload goes in the data blob ----

// Whether a payload field holds layer ids, by its name. Matches by suffix so plugin payloads (seedLayerId, say) are
// covered too, which is safe because a value is only converted when it reads as a layer id.
function isLayerIdField(key: string) {
	return key === 'choices' || /(^l|L)ayerIds?$/.test(key)
}

// A copy of `value` with `convert` applied to every number and string under a layer id field (isLayerIdField).
// Descends plain objects and arrays only, so the bigints, dates and maps superjson carries are left as they are.
export function mapLayerIdFields<T>(value: T, convert: (id: number | string) => number | string): T {
	const walk = (v: unknown, underLayerKey: boolean): unknown => {
		if (underLayerKey && (typeof v === 'number' || typeof v === 'string')) return convert(v)
		if (Array.isArray(v)) return v.map((item) => walk(item, underLayerKey))
		if (v && Object.getPrototypeOf(v) === Object.prototype) {
			return Object.fromEntries(Object.entries(v).map(([key, field]) => [key, walk(field, isLayerIdField(key))]))
		}
		return v
	}
	return walk(value, false) as T
}

function withLayerIdsAsText<T>(value: T): T {
	return mapLayerIdFields(value, (id) => {
		const dense = typeof id === 'number' ? L.checkDenseId(id) : undefined
		return dense === undefined ? id : L.toLayerText(dense)
	})
}

// bump when a payload changes shape in a way old rows can't satisfy; pair with per-type upgrades in fromRow.
export const CURRENT_APP_EVENT_VERSION = 1

export function toRow(e: AppEvent, redact: RedactSettingValue): SchemaModels.NewAppEvent {
	// Encoded through the same schema rows are read with, so every layer id the payload holds is stored as canonical
	// text. An event that fails its schema is still written (and dropped, with its id named, on read), so its layer
	// ids are converted by field name instead, as are those in a plugin event's payload, which its schema leaves untyped.
	const encoded = z.safeEncode(AppEventSchema, e)
	const { id, type, time, actor, serverId, matchId, causeId, instanceId, ...payload } = (
		!encoded.success ? withLayerIdsAsText(e) : e.type === 'SLM_PLUGIN_EVENT' ? withLayerIdsAsText(encoded.data) : encoded.data
	) as AppEvent
	// credentials are stripped here rather than only at the emitters: this is the one path into the table, so no
	// future caller can persist a credential by forgetting to redact it first
	const redacted =
		e.type === 'SLM_SETTINGS_UPDATED'
			? { ...payload, changes: redactSettingChanges((payload as SettingsUpdated).changes, redact) }
			: payload
	return {
		id,
		type,
		time: new Date(time),
		actorType: actor.type,
		actorUserId: actor.type === 'slm-user' ? actor.userId : null,
		actorPlayerId: actor.type === 'ingame-user' ? actor.playerId : null,
		actorPluginId: actor.type === 'plugin' ? actor.pluginId : null,
		serverId,
		matchId,
		causeId,
		instanceId,
		feedVisible: isFeedVisible(e),
		version: CURRENT_APP_EVENT_VERSION,
		data: superjson.serialize(redacted) as any,
	}
}

/**
 * The association rows an app event contributes, one per value its metas name.
 *
 * The same walk for every dimension, so adding one is an extractor on the meta rather than a branch here.
 */
export function associationRows(e: AppEvent): SchemaModels.NewAppEventAssociation[] {
	const rows: SchemaModels.NewAppEventAssociation[] = []
	const time = new Date(e.time)
	for (const playerMeta of metaOf(e).players) {
		for (const player of EM.iterAssocValues(playerMeta.get(e))) {
			const value = typeof player === 'object' ? SM.PlayerIds.getPlayerId(player.ids) : player
			rows.push({ dimension: 'player', value, time, appEventId: e.id, role: playerMeta.assocType })
		}
	}
	for (const [layerId, kind] of iterAssocLayerIds(e)) {
		rows.push({ dimension: 'layer', value: L.toLayerText(layerId), time, appEventId: e.id, role: kind })
	}
	// one role, unlike the other dimensions: iterAssocUserIds already folds the actor in with the users an
	// event attributes to, and no query has yet wanted to tell those apart
	for (const userId of iterAssocUserIds(e)) {
		rows.push({ dimension: 'user', value: userId.toString(), time, appEventId: e.id, role: 'involved' })
	}
	for (const itemId of iterAssocItemIds(e)) {
		rows.push({ dimension: 'item', value: itemId, time, appEventId: e.id, role: 'involved' })
	}
	// one row per fact, the fact's name as its role
	const vote = metaOf(e).vote?.(e)
	if (vote) {
		const facts: [EM.VoteFactRole, string | undefined][] = [
			['kind', vote.kind],
			['voterType', vote.voterType],
			['outcome', vote.outcome],
			['winner', vote.winner],
			...(vote.choices ?? []).map((choice): [EM.VoteFactRole, string] => ['choice', choice]),
		]
		// two choices can read the same, such as two layers on one map with only the map shown
		const seen = new Set<string>()
		for (const [role, value] of facts) {
			if (value === undefined || seen.has(`${role} ${value}`)) continue
			seen.add(`${role} ${value}`)
			rows.push({ dimension: 'vote', value, time, appEventId: e.id, role })
		}
	}
	for (const [role, value] of actionFacts(e)) {
		rows.push({ dimension: 'action', value, time, appEventId: e.id, role })
	}
	return rows
}

/** What the history page's action columns read off an admin action: its message shorthand, and who a warn was aimed at. */
export type ActionFactRole = 'reason' | 'scope'

function actionFacts(e: AppEvent): [ActionFactRole, string][] {
	switch (e.type) {
		case 'SLM_PLAYER_WARNED':
			return [
				...(e.reasonLabel ? [['reason', e.reasonLabel] as [ActionFactRole, string]] : []),
				...(e.scope ? [['scope', e.scope.type] as [ActionFactRole, string]] : []),
			]
		case 'SLM_PLAYER_KILLED':
			return e.reasonLabel ? [['reason', e.reasonLabel]] : []
		case 'SLM_PLAYER_KICKED':
		case 'SLM_PLAYER_REMOVED_FROM_SQUAD':
		case 'SLM_COMMANDER_DEMOTED':
			return e.reason?.label ? [['reason', e.reason.label]] : []
		default:
			return []
	}
}

export type RowParseResult = { code: 'ok'; event: AppEvent } | { code: 'err:unparseable'; error: string }

// reconstructs an app event from a row and validates the payload blob against its schema. Never throws: an
// append-only audit log accumulates old-shaped rows across schema changes, and one bad row shouldn't break the whole
// feed/list. The layer id refinement throws when layer data isn't loaded, so the parse is guarded too.
export function parseRow(row: SchemaModels.AppEvent): RowParseResult {
	let payload: unknown
	try {
		payload = superjson.deserialize(row.data as any)
	} catch (err) {
		return { code: 'err:unparseable', error: `payload did not deserialize: ${String(err)}` }
	}
	const actor =
		row.actorType === 'slm-user'
			? { type: 'slm-user', userId: row.actorUserId }
			: row.actorType === 'ingame-user'
				? { type: 'ingame-user', playerId: row.actorPlayerId }
				: row.actorType === 'plugin'
					? { type: 'plugin', pluginId: row.actorPluginId }
					: { type: 'system' }
	const candidate = {
		...upgradeVotePayload(row.type, payload as object),
		id: row.id,
		type: row.type,
		time: row.time.getTime(),
		actor,
		serverId: row.serverId,
		matchId: row.matchId,
		causeId: row.causeId,
		instanceId: row.instanceId,
	}
	try {
		const parsed = AppEventSchema.safeParse(candidate)
		return parsed.success
			? { code: 'ok', event: parsed.data }
			: { code: 'err:unparseable', error: ZodUtils.summarizeIssues(parsed.error) }
	} catch (err) {
		return { code: 'err:unparseable', error: String(err) }
	}
}

export function fromRow(row: SchemaModels.AppEvent): AppEvent | null {
	const res = parseRow(row)
	return res.code === 'ok' ? res.event : null
}

// The batch counterpart to parseRow. Drops are logged with each row's id, type and parse error, since a dropped row
// is history the audit log and feed silently stop showing.
export function fromRows(ctx: CS.Log, rows: SchemaModels.AppEvent[], readBy: string): AppEvent[] {
	const events: AppEvent[] = []
	const dropped: { id: AppEventId; type: string; error: string }[] = []
	for (const row of rows) {
		const res = parseRow(row)
		if (res.code === 'ok') events.push(res.event)
		else dropped.push({ id: row.id, type: row.type, error: res.error })
	}
	if (dropped.length > 0) {
		ctx.log.warn({ dropped }, 'dropped %d unparseable app-event row(s) from %s', dropped.length, readBy)
	}
	return events
}
