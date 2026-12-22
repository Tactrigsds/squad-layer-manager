import { sql } from 'drizzle-orm'
import { blob, check, customType, index, integer, primaryKey, sqliteTable, text, unique } from 'drizzle-orm/sqlite-core'

import * as ZodUtils from '@/lib/zod-utils'

import { secretColumn, superjsonColumn, unlogged } from './columns'
import { ADMIN_INCIDENT_KIND, APP_EVENT_ACTOR_TYPE, APP_EVENT_TYPE, SERVER_EVENT_PLAYER_ASSOC_TYPE, SERVER_EVENT_TYPE } from './enums'

// 64-bit ids (discord/steam) are stored as TEXT: sqlite INTEGER is signed 64-bit and better-sqlite3
// returns plain (lossy) JS numbers, so text keeps precision while preserving `bigint` app-facing types.
const bigintText = customType<{ data: bigint; driverData: string }>({
	dataType: () => 'text',
	toDriver: (value) => value.toString(),
	fromDriver: (value) => BigInt(value),
})

const timestamp = (name: string) => integer(name, { mode: 'timestamp_ms' })
const json = (name: string) => text(name, { mode: 'json' })

// AT.Grant, restated: the schema imports no models
type ApiGrant = { readOnly: boolean; permissions: string[] | null; serverIds: string[] | null }
const boolean = (name: string) => integer(name, { mode: 'boolean' })

export const matchHistory = sqliteTable(
	'matchHistory',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		serverId: text('serverId')
			.notNull()
			.references(() => servers.id, { onDelete: 'cascade' }),
		ordinal: integer('ordinal').notNull(),

		// may not be in layerId table (RAW: prefix or outdated)
		layerId: text('layerId').notNull(),

		// here for forwards compatibility & easy export to other systems
		rawLayerCommandText: text('rawLayerCommandText'),
		lqItemId: text('lqItemId'),
		startTime: timestamp('startTime'),
		endTime: timestamp('endTime'),
		createdAt: timestamp('createdAt').$defaultFn(() => new Date()),
		outcome: text('outcome', { enum: ['team1', 'team2', 'draw'] }),

		team1Tickets: integer('team1Tickets'),
		team2Tickets: integer('team2Tickets'),

		// layerId parsed into its parts, so a layer-config query over history is an index walk instead of a
		// per-row call into the layer engine (which analytics exports and raw SQL readers don't have anyway).
		// All null for a layer the engine can't parse -- a RAW: id, or one retired from the engine artifact;
		// see reconcileRawLayerIds, which fills them in when a later artifact recognises the id.
		layerMap: text('layerMap'),
		layerGamemode: text('layerGamemode'),
		layerVersion: text('layerVersion'),
		layerTeam1Faction: text('layerTeam1Faction'),
		layerTeam1Unit: text('layerTeam1Unit'),
		layerTeam2Faction: text('layerTeam2Faction'),
		layerTeam2Unit: text('layerTeam2Unit'),
		setByType: text('setByType', {
			enum: ['manual', 'gameserver', 'generated', 'unknown', 'ingame-vote', 'plugin', 'layer-request'],
		}).notNull(),
		setByUserId: bigintText('setByUserId'),
		// which plugin, when setByType is 'plugin'. Kept even after that plugin is uninstalled, so an old
		// match still says what queued it.
		setByPluginId: text('setByPluginId'),
		// who asked for the layer, when setByType is 'layer-request'. A superjson string rather than a json column so
		// every reader gets the same text back whether or not it runs the row through unsuperjsonify.
		setByRequesters: text('setByRequesters'),
		// The match's scoreline, tallied from a full event replay once the match is over. Stored because that
		// replay is the only way to attribute a kill to a team -- neither serverEvents nor playerEventIndex carries
		// one -- so every reader would otherwise pay for it, and columns rather than a blob because the history
		// query engine filters and orders on them (see COLUMN_DEFS, match.kills). `deaths` is not the other side's
		// `kills`: a teamkill or a suicide is a death nobody is credited with. All six are null on the match in
		// progress, and on one the backfill has not reached yet.
		team1Kills: integer('team1Kills'),
		team1Wounds: integer('team1Wounds'),
		team1Deaths: integer('team1Deaths'),
		team2Kills: integer('team2Kills'),
		team2Wounds: integer('team2Wounds'),
		team2Deaths: integer('team2Deaths'),
	},
	(table) => ({
		layerIdIndex: index('layerIdIndex').on(table.layerId),
		startTimeIndex: index('startTimeIndex').on(table.startTime),
		endTimeIndex: index('endTimeIndex').on(table.endTime),
		userIndex: index('userIndex').on(table.setByUserId),
		serverOrdinalUnique: unique('serverOrdinalUnique').on(table.serverId, table.ordinal),
		layerPartsIndex: index('matchHistoryLayerPartsIndex').on(table.layerMap, table.layerGamemode),
	}),
)

export const serverEvents = sqliteTable(
	'serverEvents',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		type: text('type', { enum: ZodUtils.enumTupleOptions(SERVER_EVENT_TYPE) }).notNull(),
		time: timestamp('time').notNull(),
		matchId: integer('matchId')
			.references(() => matchHistory.id, { onDelete: 'cascade' })
			.notNull(),
		// links this server event to the SLM app (audit) event that caused it, if any. queryable projection
		// of the event's `source` when source.type === 'event'.
		appEventId: text('appEventId').references(() => appEvents.id, { onDelete: 'set null' }),
		// TODO right now code just assumes one version, this is here for forwards compatibility
		version: integer('version').default(1),
		data: json('data').notNull(),
	},
	(table) => ({
		matchIdIndex: index('matchIdIndex').on(table.matchId),
		appEventIdIndex: index('appEventIdIndex').on(table.appEventId),
	}),
)

// SLM's audit log. See src/models/app-events.models.ts.
export const appEvents = sqliteTable(
	'appEvents',
	{
		// synchronously-allocated string id (createAppEventId) -- referenced by serverEvents.appEventId
		id: text('id').primaryKey(),
		type: text('type', { enum: ZodUtils.enumTupleOptions(APP_EVENT_TYPE) }).notNull(),
		time: timestamp('time').notNull(),
		// actor, flattened for querying ("all actions by user X / player Y")
		actorType: text('actorType', { enum: ZodUtils.enumTupleOptions(APP_EVENT_ACTOR_TYPE) }).notNull(),
		actorUserId: bigintText('actorUserId'),
		actorPlayerId: text('actorPlayerId'),
		actorPluginId: text('actorPluginId'),
		// scope: null for global (audit-only) actions
		serverId: text('serverId').references(() => servers.id, { onDelete: 'cascade' }),
		matchId: integer('matchId').references(() => matchHistory.id, { onDelete: 'cascade' }),
		// provenance chain parent; app-level FK, not enforced at the DB
		causeId: text('causeId'),
		// the SLM process (otel service.instance.id) that emitted this event
		instanceId: text('instanceId'),
		// queryable projection of AppEvents.isFeedVisible: whether this event is worth a feed line at all, as
		// against being audit-log-only. The history page searches events the feed draws, so it filters on this
		// rather than re-deriving the predicate per row. Null on rows recorded before the backfill ran.
		feedVisible: boolean('feedVisible'),
		version: integer('version').default(1),
		data: json('data').notNull(),
	},
	(table) => ({
		appEventTypeIndex: index('appEventTypeIndex').on(table.type),
		appEventFeedVisibleIndex: index('appEventFeedVisibleIndex').on(table.feedVisible, table.time),
		appEventTimeIndex: index('appEventTimeIndex').on(table.time),
		appEventServerIdIndex: index('appEventServerIdIndex').on(table.serverId),
		appEventMatchIdIndex: index('appEventMatchIdIndex').on(table.matchId),
		appEventActorUserIdIndex: index('appEventActorUserIdIndex').on(table.actorUserId),
	}),
)

export const players = sqliteTable('players', {
	eosId: text('eosId').notNull().primaryKey(),
	steamId: bigintText('steamId').unique(),
	epicId: text('epicId').unique(),
	// The in-game name without the clan tag, or the whole in-game name while `tag` is unknown
	name: text('name').notNull(),
	// The clan tag: NULL while unknown, '' for none. Known once a join log has given the tagless name.
	tag: text('tag'),
	username: text('username')
		.notNull()
		.generatedAlwaysAs(sql`CASE WHEN tag IS NULL OR tag = '' THEN name ELSE tag || ' ' || name END`, {
			mode: 'virtual',
		}),
	createdAt: timestamp('createdAt').$defaultFn(() => new Date()),
	modifiedAt: timestamp('modifiedAt').$defaultFn(() => new Date()),
})

// Every name a player has gone by, without their clan tag: a row each time players.name changed, stamped with the
// time of the event that carried the new name. Written only by triggers on players (migrations 0139 and 0151).
// WITHOUT ROWID, so one player's names are one contiguous range.
export const playerUsernames = sqliteTable(
	'playerUsernames',
	{
		playerId: text('playerId')
			.notNull()
			.references(() => players.eosId, { onDelete: 'cascade' }),
		time: timestamp('time').notNull(),
		username: text('username').notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.playerId, table.time, table.username] }),
	}),
)

// Every clan tag a player has worn: a row each time players.tag changed to a known value, '' when they took it off.
// Written only by triggers on players (migration 0151). WITHOUT ROWID.
export const playerTags = sqliteTable(
	'playerTags',
	{
		playerId: text('playerId')
			.notNull()
			.references(() => players.eosId, { onDelete: 'cascade' }),
		time: timestamp('time').notNull(),
		tag: text('tag').notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.playerId, table.time, table.tag] }),
	}),
)

// The org's battlemetrics flags on each known player, mirrored from BM (battlemetrics.server.ts). Inserting or
// deleting a row marks the player stale in playerGroupsStale (migration 0148). WITHOUT ROWID.
export const bmPlayerFlags = sqliteTable(
	'bmPlayerFlags',
	{
		flagId: text('flagId').notNull(),
		playerId: text('playerId')
			.notNull()
			.references(() => players.eosId, { onDelete: 'cascade' }),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.flagId, table.playerId] }),
		bmPlayerFlagsPlayerIndex: index('bmPlayerFlagsPlayerIndex').on(table.playerId),
	}),
)

// the last sync of each kind that read flag holders from BM (see battlemetrics.server.ts): when it started, and which
// org flags it read
export const bmFlagSyncs = sqliteTable('bmFlagSyncs', {
	kind: text('kind', { enum: ['full', 'recent'] })
		.notNull()
		.primaryKey(),
	startedAt: timestamp('startedAt').notNull(),
	flagIds: json('flagIds').$type<string[]>().notNull(),
})

// The group each player resolves to under each configured grouping, computed by player-groups.server.ts. A player
// matching no rule of a grouping has no row for it. WITHOUT ROWID.
export const playerGroups = sqliteTable(
	'playerGroups',
	{
		groupingId: text('groupingId').notNull(),
		groupName: text('groupName').notNull(),
		playerId: text('playerId')
			.notNull()
			.references(() => players.eosId, { onDelete: 'cascade' }),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.groupingId, table.groupName, table.playerId] }),
		playerGroupsPlayerIndex: index('playerGroupsPlayerIndex').on(table.playerId, table.groupingId),
	}),
)

// One row: a hash of the inputs held outside the database that playerGroups was last computed against
export const playerGroupsInputs = sqliteTable('playerGroupsInputs', {
	inputsKey: text('inputsKey').notNull().primaryKey(),
})

// Players whose playerGroups rows need recomputing. Written by triggers on players and bmPlayerFlags (migration
// 0148), and by player-groups.server.ts when an input held outside the database changes. WITHOUT ROWID.
export const playerGroupsStale = sqliteTable('playerGroupsStale', {
	playerId: text('playerId').notNull().primaryKey(),
})

// active-kick timeouts. A row is active while cancelled=false and expiresAt > now; enforced globally on
// every SLM-managed server (players with an active timeout are kicked on connect / roster reset).
export const timeouts = sqliteTable(
	'timeouts',
	{
		id: text('id').primaryKey(),
		playerId: text('playerId')
			.notNull()
			.references(() => players.eosId, { onDelete: 'cascade' }),
		expiresAt: timestamp('expiresAt').notNull(),
		cancelled: boolean('cancelled').notNull().default(false),
		createdAt: timestamp('createdAt')
			.$defaultFn(() => new Date())
			.notNull(),
		// the SLM_PLAYER_KICKED app event that set the timeout; enforcement kicks attribute to it
		appEventId: text('appEventId').references(() => appEvents.id, { onDelete: 'set null' }),
		issuedServerId: text('issuedServerId').references(() => servers.id, { onDelete: 'set null' }),
		reasonLabel: text('reasonLabel'),
		// the unrendered reason text plus the variable values snapshotted at kick time (see AAR.AppliedReason).
		// rendered on demand: with the original duration for display, with the REMAINING duration for reconnect kicks.
		reasonTemplate: text('reasonTemplate'),
		reasonVars: json('reasonVars'),
	},
	(table) => ({
		timeoutsPlayerActiveIndex: index('timeoutsPlayerActiveIndex').on(table.playerId, table.cancelled, table.expiresAt),
		timeoutsExpiresAtIndex: index('timeoutsExpiresAtIndex').on(table.expiresAt),
		timeoutsIssuedServerIdIndex: index('timeoutsIssuedServerIdIndex').on(table.issuedServerId),
	}),
)

// The admin actions taken against each player through SLM, a burst of warns as one row (see
// admin-incidents.models.ts). Derived from appEvents and rebuilt from them whenever the table is empty, so a change
// to how actions group is a migration that empties it. No foreign keys: a row outlives the match and the player it
// names the way the event index's rows do.
export const adminIncidents = sqliteTable(
	'adminIncidents',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		playerId: text('playerId').notNull(),
		kind: text('kind', { enum: ZodUtils.enumTupleOptions(ADMIN_INCIDENT_KIND) }).notNull(),
		// whether the incident counts against the player, besides its kind (see AINC.isCounted)
		counted: boolean('counted').notNull(),
		serverId: text('serverId'),
		matchId: integer('matchId'),
		startTime: timestamp('startTime').notNull(),
		endTime: timestamp('endTime').notNull(),
		actionCount: integer('actionCount').notNull(),
		// each shorthand label's number of actions
		reasons: json('reasons').$type<Record<string, number>>().notNull(),
		actorUserIds: json('actorUserIds').$type<string[]>().notNull(),
		actorPlayerIds: json('actorPlayerIds').$type<string[]>().notNull(),
		actorPluginIds: json('actorPluginIds').$type<string[]>().notNull(),
		appEventIds: json('appEventIds').$type<string[]>().notNull(),
	},
	(table) => ({
		adminIncidentsPlayerTimeIndex: index('adminIncidentsPlayerTimeIndex').on(table.playerId, table.startTime),
		adminIncidentsPlayerKindIndex: index('adminIncidentsPlayerKindIndex').on(table.playerId, table.kind, table.endTime),
		adminIncidentsMatchIndex: index('adminIncidentsMatchIndex').on(table.matchId),
	}),
)

// The permanent, long-horizon index over server events, keyed by the player each one is about. Distinct from
// serverEvents in two ways that matter: it carries no FK to that table, and it holds the dimensions a search
// filters on (time, match, server, type) rather than a payload. That is what lets it outlive compaction -- a
// match whose events have been packed into archivedMatches still answers "what did this player do", and the
// event bodies are fetched from the archive only for the page actually being shown.
//
// WITHOUT ROWID, with the pk ordered for the query that dominates: one player's history, newest first. The
// pk IS the table, so a player's whole trail is one contiguous range rather than an index scan plus a lookup.
export const playerEventIndex = sqliteTable(
	'playerEventIndex',
	{
		playerId: text('playerId')
			.notNull()
			.references(() => players.eosId, { onDelete: 'cascade' }),
		time: timestamp('time').notNull(),
		// serverEvents.id. Deliberately not a reference: compaction deletes the row this points at, and the
		// index entry has to survive that. Resolve event bodies through the match archive, not by joining here.
		serverEventId: integer('serverEventId').notNull(),
		assocType: text('assocType', { enum: ZodUtils.enumTupleOptions(SERVER_EVENT_PLAYER_ASSOC_TYPE) }).notNull(),
		matchId: integer('matchId')
			.notNull()
			.references(() => matchHistory.id, { onDelete: 'cascade' }),
		serverId: text('serverId')
			.notNull()
			.references(() => servers.id, { onDelete: 'cascade' }),
		type: text('type', { enum: ZodUtils.enumTupleOptions(SERVER_EVENT_TYPE) }).notNull(),
		// The `caused by` token from the Die()/Wound() log line, for the events that carry one. NOT a weapon in
		// both cases, which is why it is not called one: on a Wound() the token is the weapon (BP_M240_M145) or
		// vehicle (BP_Loach_CAS_Small), but nine in ten Die() lines are deaths from wounds, whose token is the
		// victim's own soldier pawn (BP_Soldier_RU_Medic). So group by this on PLAYER_WOUNDED for weapon
		// breakdowns, and on PLAYER_DIED only where deathVariant is 'killed'. On a VEHICLE_DESTROYED or
		// DEPLOYABLE_DESTROYED it is the causer of the final hit: a projectile, a weapon, or the attacking vehicle.
		//
		// Interned rather than stored inline: the token averages ~20 bytes and combat is the bulk of this table,
		// which over a five-year horizon is ~1GB of repeated strings against ~150MB of integers.
		damageSourceId: integer('damageSourceId').references(() => damageSources.id),
		// 'normal' | 'suicide' | 'teamkill'. Three values, so not worth interning, and a dashboard filtering on
		// `variant = 'teamkill'` should not have to join to find out what a number means.
		variant: text('variant'),
		// Which chat a CHAT_MESSAGE went to, null on every other type. Inline text for the same reason as
		// variant, and last on purpose: sqlite trims a record at its final non-null column, so a column only
		// chat rows fill costs nothing on the combat rows this table is mostly made of.
		channel: text('channel'),
		// What a VEHICLE_DESTROYED or DEPLOYABLE_DESTROYED event destroyed, or a FOB_RADIO_DAMAGED hit: its blueprint, interned beside the damage
		// sources since a vehicle is often one too, and its class (a layer-data vehicle type, or a
		// DSTR.DeployableType). Last for the same reason as channel.
		targetId: integer('targetId').references(() => damageSources.id),
		targetType: text('targetType'),
	},
	// Every search here is anchored on a player, so the pk already narrows to one contiguous range and no query
	// needs the matchId or serverId indexes. They exist for the cascades: without them, deleting a server or a match
	// scans the whole table. On a WITHOUT ROWID table a secondary index carries the entire pk: the matchId index
	// measured 26MB against the table's own 42MB on the largest install.
	(table) => ({
		pk: primaryKey({ columns: [table.playerId, table.time, table.serverEventId, table.assocType] }),
		serverIdIndex: index('playerEventIndexServerIdIndex').on(table.serverId),
		matchIdIndex: index('playerEventIndexMatchIdIndex').on(table.matchId),
	}),
)

// One row per server event, player or not: what the history engine pages, counts and filters events on. The
// event-level columns repeat playerEventIndex's under the same names, so one compiler serves both tables; the
// player dimension stays there and is reached by serverEventId. Events are immutable, so the copies cannot drift.
export const serverEventIndex = sqliteTable(
	'serverEventIndex',
	{
		// serverEvents.id, and the rowid. Not a reference, for the same reason as playerEventIndex.serverEventId.
		serverEventId: integer('serverEventId').primaryKey(),
		time: timestamp('time').notNull(),
		matchId: integer('matchId')
			.notNull()
			.references(() => matchHistory.id, { onDelete: 'cascade' }),
		serverId: text('serverId')
			.notNull()
			.references(() => servers.id, { onDelete: 'cascade' }),
		type: text('type', { enum: ZodUtils.enumTupleOptions(SERVER_EVENT_TYPE) }).notNull(),
		damageSourceId: integer('damageSourceId').references(() => damageSources.id),
		variant: text('variant'),
		channel: text('channel'),
		targetId: integer('targetId').references(() => damageSources.id),
		targetType: text('targetType'),
	},
	// Measured on production (1.0M events): the table is 63MB, time 16MB, matchId 12MB, (type, time) 32MB. The
	// last turns a page of a rare type (NEW_GAME, ~1 in 1500) from a 46ms scan into a 1ms seek, and its total from
	// 112ms into 2ms, a gap that grows with the table.
	(table) => ({
		timeIndex: index('serverEventIndexTimeIndex').on(table.time),
		matchIdIndex: index('serverEventIndexMatchIdIndex').on(table.matchId),
		// for the cascade when a server is deleted
		serverIdIndex: index('serverEventIndexServerIdIndex').on(table.serverId),
		typeTimeIndex: index('serverEventIndexTypeTimeIndex').on(table.type, table.time),
		// partial: only combat events carry a damage source
		damageSourceTimeIndex: index('serverEventIndexDamageSourceTimeIndex')
			.on(table.damageSourceId, table.time)
			.where(sql`${table.damageSourceId} IS NOT NULL`),
	}),
)

// What an app event is about, one row per value: the players it names, the layers it names. Generic over the
// dimension rather than a table per kind, because both have the same query shape and the write path is one walk
// over the event's meta (see event-meta.models.ts) -- a third dimension is an extractor and a new `dimension`
// value rather than another migration.
//
// The asymmetry with playerEventIndex is deliberate and is about size: that table carries millions of rows and
// earns a dedicated, tuned shape, where every app event ever recorded is a few thousand.
export const appEventAssociations = sqliteTable(
	'appEventAssociations',
	{
		// 'player' | 'layer' | 'user' | 'item' | 'vote' | 'action'
		dimension: text('dimension').notNull(),
		// an eos id, a layer id, a user id, a queue item id, a vote fact or an action fact, per the dimension
		value: text('value').notNull(),
		// denormalized from appEvents so one subject's trail is a contiguous pk range rather than a join then a sort
		time: timestamp('time').notNull(),
		appEventId: text('appEventId')
			.notNull()
			.references(() => appEvents.id, { onDelete: 'cascade' }),
		// how the event relates to the value: a ServerEventPlayerAssocType, an EM.LayerAssocKind, an EM.VoteFactRole or an
		// AppEvents.ActionFactRole
		role: text('role').notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.dimension, table.value, table.time, table.appEventId, table.role] }),
		appEventAssociationsEventIdIndex: index('appEventAssociationsEventIdIndex').on(table.appEventId),
	}),
)

// The blueprint names playerEventIndex.damageSourceId points at, interned. Small and append-only: an install
// sees a couple of thousand distinct names, and one is never rewritten once seen.
export const damageSources = sqliteTable('damageSources', {
	id: integer('id').primaryKey({ autoIncrement: true }),
	name: text('name').notNull().unique(),
})

// A finalized match's server events, packed into one row once the match falls outside the recent window.
// The blob is the source of truth for that match from then on: every projection and export is rebuildable
// from it, which is what makes it safe to add a new search dimension years later.
export const archivedMatches = sqliteTable(
	'archivedMatches',
	{
		matchId: integer('matchId')
			.primaryKey()
			.references(() => matchHistory.id, { onDelete: 'cascade' }),
		serverId: text('serverId')
			.notNull()
			.references(() => servers.id, { onDelete: 'cascade' }),
		eventCount: integer('eventCount').notNull(),
		// the id range packed inside `events`, so an id-bounded query can prune at match granularity without
		// unpacking. Null on rows packed before the columns existed.
		minEventId: integer('minEventId'),
		maxEventId: integer('maxEventId'),
		// how `events` is encoded, so a later codec can be introduced without rewriting what is already packed
		encoding: text('encoding').notNull(),
		events: blob('events').notNull(),
		createdAt: timestamp('createdAt')
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => ({
		serverIdIndex: index('archivedMatchesServerIdIndex').on(table.serverId),
	}),
)

// A finished match's population samples (see population.models.ts), so a chart spanning days of matches never
// replays them. Derived from the match's events, so it can always be rebuilt: the backfill recomputes a row whose
// `version` is not the sampler's current one.
export const matchPopulation = sqliteTable('matchPopulation', {
	matchId: integer('matchId')
		.primaryKey()
		.references(() => matchHistory.id, { onDelete: 'cascade' }),
	version: integer('version').notNull(),
	// zstd-compressed JSON of Pop.Samples
	samples: blob('samples', { mode: 'buffer' }).notNull(),
})

/**
 * Virtual tables, declared for reference only. Namespaced so a reader can tell at the use site that these are
 * not ordinary tables, because three things about them are different:
 *
 *  - Their DDL is in the migrations, not here. Drizzle cannot express `CREATE VIRTUAL TABLE`, so these
 *    declarations describe a table drizzle did not create and must never be asked to.
 *  - They have no rowid of their own, no constraints and no indexes. A declaration below says a column exists
 *    and what it holds, and nothing more.
 *  - Searching one is a `MATCH` against the table name, which the query builder has no way to say. Reads go
 *    through a `sql` template; only the writes are builder calls.
 *
 * They are declared at all so a query naming one names this object rather than a bare string, which is what
 * makes every use of a table or column findable. The namespace is also what keeps them out of drizzle-kit's
 * reach: it scans this module's top-level exports for tables, and would otherwise generate a `CREATE TABLE`
 * for a virtual table that already exists and is not one.
 */
export namespace Virtual {
	/** fts5 over chat text, standalone rather than external-content: it has to outlive the events it indexes. */
	export const chatSearch = sqliteTable('chatSearch', {
		message: text('message').notNull(),
		serverEventId: integer('serverEventId').notNull(),
		playerId: text('playerId').notNull(),
		matchId: integer('matchId').notNull(),
		serverId: text('serverId').notNull(),
		time: timestamp('time').notNull(),
	})

	/**
	 * fts5 trigram over every name a player has gone by (playerUsernames), one row per distinct name, so a substring
	 * needle of three or more characters is an index lookup.
	 */
	export const usernameSearch = sqliteTable('usernameSearch', {
		username: text('username').notNull(),
		eosId: text('eosId').notNull(),
	})
}

// A history query a user chose to keep: the page's whole query state as one json value, so loading one is
// just writing it back into the url. 'shared' rows are visible to every user.
export const savedQueries = sqliteTable(
	'savedQueries',
	{
		id: text('id').primaryKey(),
		name: text('name').notNull(),
		ownerId: bigintText('ownerId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
		visibility: text('visibility', { enum: ['private', 'shared'] })
			.notNull()
			.default('private'),
		query: json('query').notNull(),
		createdAt: timestamp('createdAt')
			.$defaultFn(() => new Date())
			.notNull(),
		updatedAt: timestamp('updatedAt')
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => ({
		savedQueriesOwnerIndex: index('savedQueriesOwnerIndex').on(table.ownerId),
	}),
)

export const squads = sqliteTable(
	'squads',
	{
		id: integer('id').primaryKey(),
		ingameSquadId: integer('ingameSquadId').notNull(),
		teamId: integer('teamId').notNull(),
		name: text('name').notNull(),
		creatorId: text('creatorId').references(() => players.eosId, { onDelete: 'set null' }),
		// the match the squad existed in. Recorded here rather than reached through the events that reference it:
		// those events are deleted when the match is compacted, and a squad still has to name its match afterwards.
		matchId: integer('matchId').references(() => matchHistory.id, { onDelete: 'cascade' }),
		createdAt: timestamp('createdAt').$defaultFn(() => new Date()),
	},
	(table) => ({
		creatorIdIndex: index('creatorIdIndex').on(table.creatorId),
		squadMatchIdIndex: index('squadMatchIdIndex').on(table.matchId),
	}),
)

export const squadEventAssociations = sqliteTable(
	'squadEventAssociations',
	{
		serverEventId: integer('serverEventId')
			.references(() => serverEvents.id, { onDelete: 'cascade' })
			.notNull(),
		squadId: integer('squadId')
			.references(() => squads.id, { onDelete: 'cascade' })
			.notNull(),
		createdAt: timestamp('createdAt').$defaultFn(() => new Date()),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.serverEventId, table.squadId] }),
		squadIdIndex: index('squadEventAssociationsSquadIdIndex').on(table.squadId),
	}),
)

// A filter is owned by at most one of a user or a plugin. With neither, SLM itself owns it (see F.FilterOwner).
export const filters = sqliteTable(
	'filters',
	{
		id: text('id').primaryKey().notNull(),
		name: text('name').notNull(),
		description: text('description'),
		filter: json('filter').notNull(),
		ownerUserId: bigintText('ownerUserId').references(() => users.discordId, { onDelete: 'set null' }),
		ownerPluginId: text('ownerPluginId').references(() => plugins.id, { onDelete: 'set null' }),
		alertMessage: text('alertMessage'),
		// either a unicode emoji or a custom emoji (prefix discord_)
		emoji: text('emoji'),
		invertedAlertMessage: text('invertedAlertMessage'),
		// either a unicode emoji or a custom emoji (prefix discord_)
		invertedEmoji: text('invertedEmoji'),
		missExemption: json('missExemption'),
	},
	(table) => ({
		singleOwner: check('filtersSingleOwner', sql`${table.ownerUserId} IS NULL OR ${table.ownerPluginId} IS NULL`),
		ownerUserIdIndex: index('filtersOwnerUserIdIndex').on(table.ownerUserId),
	}),
)

export const filterUserContributors = sqliteTable(
	'filterUserContributors',
	{
		filterId: text('filterId')
			.notNull()
			.references(() => filters.id, { onDelete: 'cascade' }),
		userId: bigintText('userId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.filterId, table.userId] }),
		userIdIndex: index('filterUserContributorsUserIdIndex').on(table.userId),
	}),
)

export const filterRoleContributors = sqliteTable(
	'filterRoleContributors',
	{
		filterId: text('filterId')
			.notNull()
			.references(() => filters.id, { onDelete: 'cascade' }),
		roleId: text('roleId').notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.filterId, table.roleId] }),
		roleIdIndex: index('filterRoleContributorsRoleIdIndex').on(table.roleId),
	}),
)

export type Filter = typeof filters.$inferSelect
export type NewFilter = typeof filters.$inferInsert

// Owned like a filter: by at most one of a user or a plugin, and by SLM itself with neither (see ROT.Owner).
export const rotations = sqliteTable(
	'rotations',
	{
		id: text('id').primaryKey().notNull(),
		name: text('name').notNull(),
		description: text('description'),
		// LL.List, anonymized (see ROT.anonymize)
		items: superjsonColumn<unknown>('items').notNull(),
		repeatRulesetId: text('repeatRulesetId'),
		// rotation tag ids (globalSettings.rotationTags)
		tags: superjsonColumn<string[]>('tags').notNull(),
		archived: boolean('archived').notNull().default(false),
		ownerUserId: bigintText('ownerUserId').references(() => users.discordId, { onDelete: 'set null' }),
		ownerPluginId: text('ownerPluginId').references(() => plugins.id, { onDelete: 'set null' }),
		createdAt: timestamp('createdAt').notNull(),
		updatedAt: timestamp('updatedAt').notNull(),
	},
	(table) => ({
		singleOwner: check('rotationsSingleOwner', sql`${table.ownerUserId} IS NULL OR ${table.ownerPluginId} IS NULL`),
		ownerUserIdIndex: index('rotationsOwnerUserIdIndex').on(table.ownerUserId),
	}),
)

export const rotationUserContributors = sqliteTable(
	'rotationUserContributors',
	{
		rotationId: text('rotationId')
			.notNull()
			.references(() => rotations.id, { onDelete: 'cascade' }),
		userId: bigintText('userId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.rotationId, table.userId] }),
		userIdIndex: index('rotationUserContributorsUserIdIndex').on(table.userId),
	}),
)

export const rotationRoleContributors = sqliteTable(
	'rotationRoleContributors',
	{
		rotationId: text('rotationId')
			.notNull()
			.references(() => rotations.id, { onDelete: 'cascade' }),
		roleId: text('roleId').notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.rotationId, table.roleId] }),
		roleIdIndex: index('rotationRoleContributorsRoleIdIndex').on(table.roleId),
	}),
)

export type Rotation = typeof rotations.$inferSelect

// One run of a job a plugin scheduled (see SJOB in scheduled-jobs.models). A recurring occurrence is claimed by
// inserting its row, keyed "@<dueAt>", before it runs; a one-off run is stored when it is scheduled, under the key the
// plugin gave it, and a later schedule under the same key replaces it.
export const scheduledJobRuns = sqliteTable(
	'scheduledJobRuns',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		pluginId: text('pluginId').notNull(),
		// '' for a job that is not tied to a server
		serverId: text('serverId').notNull(),
		jobId: text('jobId').notNull(),
		key: text('key').notNull(),
		kind: text('kind', { enum: ['once', 'recurring', 'manual'] }).notNull(),
		dueAt: timestamp('dueAt').notNull(),
		// superjson-encoded, validated against the job's payload schema when the run is scheduled and when it runs
		payload: text('payload'),
		state: text('state', {
			enum: ['pending', 'running', 'retrying', 'blocked', 'succeeded', 'failed', 'skipped', 'cancelled'],
		}).notNull(),
		attempt: integer('attempt').notNull().default(0),
		nextAttemptAt: timestamp('nextAttemptAt'),
		manual: boolean('manual').notNull().default(false),
		startedAt: timestamp('startedAt'),
		finishedAt: timestamp('finishedAt'),
		error: text('error'),
		// what a blocked run waits for. A blocked run with no nextAttemptAt waits on a signal held in memory, and runs
		// again when there is none, as after a restart.
		blockedReason: text('blockedReason'),
		// a running run was cancelled and is being stopped; a restart closes it rather than retrying it
		cancelRequested: boolean('cancelRequested').notNull().default(false),
	},
	(table) => ({
		run: unique('scheduledJobRuns_run').on(table.pluginId, table.serverId, table.jobId, table.key),
		open: index('scheduledJobRuns_open').on(table.state, table.dueAt),
		latestRecurring: index('scheduledJobRuns_latestRecurring').on(table.kind, table.pluginId, table.serverId, table.jobId, table.dueAt),
	}),
)

export const servers = sqliteTable('servers', {
	id: text('id').primaryKey(),
	displayName: text('displayName').notNull(),
	enabled: boolean('enabled').notNull().default(true),
	defaultServer: boolean('defaultServer').notNull().default(false),
	layerQueue: superjsonColumn<unknown>('layerQueue').notNull().default([]),
	teamswaps: superjsonColumn<unknown>('teamswaps'),
	backburner: superjsonColumn<unknown>('backburner').notNull().default([]),
	switchRequests: superjsonColumn<unknown>('switchRequests').default(null),
	settings: superjsonColumn<unknown>('settings').default({}),
	// 'scoped' entries are visible and usable only to their owner (ownerDiscordId); tutorials spin up per-user
	// emulated servers this way. 'public' (the default) is every server that existed before this column.
	visibility: text('visibility').notNull().default('public'),
	ownerDiscordId: bigintText('ownerDiscordId'),
})

export const globalSettings = sqliteTable('globalSettings', {
	id: integer('id').primaryKey().default(1),
	settings: superjsonColumn<unknown>('settings').notNull().default({}),
})

// installed-plugin state: whether it should run, its config (encoded z.input shape, like globalSettings), and
// admin overrides for its in-game commands, keyed by command name (CMD.PluginCommandConfigs).
// The tables a plugin owns are its own business (p_<id>_*, see src/models/plugins.models.ts).
export const plugins = sqliteTable('plugins', {
	id: text('id').primaryKey(),
	enabled: boolean('enabled').notNull().default(false),
	config: superjsonColumn<Record<string, unknown>>('config').notNull().default({}),
	commands: superjsonColumn<unknown>('commands').notNull().default({}),
	// SETTINGS.SettingsComments, keyed by dotted path into { config, commands }
	comments: superjsonColumn<unknown>('comments').notNull().default({}),
})

unlogged(servers.settings, globalSettings.settings)

export type Server = typeof servers.$inferSelect

// Every discord account SLM has had reason to record, whether or not it belongs to an SLM user. Steam accounts can
// be linked to a player who has never signed in, so the identity a link points at cannot be an SLM user row.
export const discordAccounts = sqliteTable('discordAccounts', {
	discordId: bigintText('discordId').notNull().primaryKey(),
	// https://support.discord.com/hc/en-us/articles/12620128861463-New-Usernames-Display-Names#h_01GXPQAGG6W477HSC5SR053QG1
	username: text('username').notNull(),
	updatedAt: timestamp('updatedAt')
		.$defaultFn(() => new Date())
		.notNull(),
})

export type DiscordAccount = typeof discordAccounts.$inferSelect

// A discord account that has signed into SLM. The row is what every ownership and actor reference means by "a user",
// so it stays distinct from the account itself: recording somebody's identity must not grant them one.
export const users = sqliteTable('users', {
	discordId: bigintText('discordId')
		.notNull()
		.primaryKey()
		.references(() => discordAccounts.discordId, { onDelete: 'cascade' }),
	// SLM-local display override the user sets for themselves, unlike `username`, which mirrors discord
	nickname: text('nickname'),
})

export type User = typeof users.$inferSelect

// How a steam link came to exist. 'self-serve' is the owner linking their own account; 'assigned' is another SLM
// user linking it on their behalf, which is the only case with an actor worth recording. 'discord-connection' is
// read from the steam connection on the owner's discord account at sign-in, and is removed at sign-in once that
// connection is gone.
export const LINK_ORIGINS = ['self-serve', 'assigned', 'discord-connection'] as const
export type LinkOrigin = (typeof LINK_ORIGINS)[number]

// steam accounts linked to a discord account. steam64Id is the pk (globally unique), so a steam account belongs to
// at most one discord account. Deliberately no FK to `players`: admins may link accounts not present on any server.
export const linkedSteamAccounts = sqliteTable(
	'linkedSteamAccounts',
	{
		steam64Id: bigintText('steam64Id').primaryKey(),
		discordId: bigintText('discordId')
			.notNull()
			.references(() => discordAccounts.discordId, { onDelete: 'cascade' }),
		origin: text('origin', { enum: LINK_ORIGINS }).notNull(),
		// who assigned it, null for a self-serve link and for an assigner whose user row has since gone. Kept
		// alongside `origin` rather than inferred from it, so losing the actor never turns an assignment into a
		// self-serve link.
		linkedBy: bigintText('linkedBy').references(() => users.discordId, { onDelete: 'set null' }),
		createdAt: timestamp('createdAt')
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => ({
		linkedSteamDiscordIdIndex: index('linkedSteamDiscordIdIndex').on(table.discordId),
	}),
)

export type LinkedSteamAccount = typeof linkedSteamAccounts.$inferSelect

export const sessions = sqliteTable(
	'sessions',
	{
		id: text('session').primaryKey(),
		userId: bigintText('userId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
		expiresAt: timestamp('expiresAt').notNull(),
	},
	(table) => ({
		expiresAtIndex: index('expiresAtIndex').on(table.expiresAt),
		userIdIndex: index('sessionUserIdIndex').on(table.userId),
	}),
)
unlogged(sessions.id)

export const persistedCache = sqliteTable(
	'persistedCache',
	{
		key: text('key').primaryKey(),
		value: superjsonColumn<unknown>('value').notNull(),
		updatedAt: timestamp('updatedAt')
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => ({
		updatedAtIndex: index('persistedCacheUpdatedAtIndex').on(table.updatedAt),
	}),
)

// Where a user is in each tutorial. Per user rather than per browser, so a run can be picked up later or from
// another machine. stepId is the step's own id, not its index: the step list is built per run from what the
// install supports, so an index means something different elsewhere. Null stepId with a completedAt is a finished
// tutorial; both null is one that was started and abandoned at the very beginning.
// A page's tutorial prompt, once the user has told it to stop. A row exists only for a dismissal, so the absence
// of one is the default.
export const tutorialPromptDismissals = sqliteTable(
	'tutorialPromptDismissals',
	{
		userId: bigintText('userId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
		surfaceId: text('surfaceId').notNull(),
		dismissedAt: timestamp('dismissedAt')
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.userId, table.surfaceId] }),
	}),
)

export const tutorialProgress = sqliteTable(
	'tutorialProgress',
	{
		userId: bigintText('userId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
		scenarioId: text('scenarioId').notNull(),
		stepId: text('stepId'),
		completedAt: timestamp('completedAt'),
		updatedAt: timestamp('updatedAt')
			.$defaultFn(() => new Date())
			.notNull(),
	},
	(table) => ({
		pk: primaryKey({ columns: [table.userId, table.scenarioId] }),
	}),
)

// When this install first ran each changelog entry. An entry is new to a user if it arrived after they last looked,
// so an install that skips releases shows everything it skipped as new, whatever the versions say.
export const changelogEntries = sqliteTable('changelogEntries', {
	entryId: text('entryId').primaryKey(),
	firstServedAt: timestamp('firstServedAt').notNull(),
})

// A user's place in the changelog. No row is the same as having seen everything up to the first time they asked.
// a user's own battlemetrics personal access token, sealed (see secret-box.server.ts). The flag and note writes the
// user makes go through it, so battlemetrics records them as the user's rather than the org token owner's.
export const battlemetricsUserTokens = sqliteTable('battlemetricsUserTokens', {
	userId: bigintText('userId')
		.primaryKey()
		.references(() => users.discordId, { onDelete: 'cascade' }),
	token: secretColumn('token').notNull(),
	updatedAt: timestamp('updatedAt').notNull(),
})

// Personal access tokens (see api-tokens.models.ts). The id is the non-secret part of the token; only a sha256 of
// the secret is stored.
export const apiTokens = sqliteTable(
	'apiTokens',
	{
		id: text('id').primaryKey(),
		userId: bigintText('userId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
		name: text('name').notNull(),
		secretHash: text('secretHash').notNull(),
		// AT.Grant
		grant: json('grant').$type<ApiGrant>().notNull(),
		createdAt: timestamp('createdAt').notNull(),
		lastUsedAt: timestamp('lastUsedAt'),
	},
	(table) => ({
		userIdIndex: index('apiTokensUserIdIndex').on(table.userId),
	}),
)

// OAuth clients registered through dynamic client registration. Public clients: they hold no secret, and prove a
// code is theirs with PKCE.
export const oauthClients = sqliteTable(
	'oauthClients',
	{
		id: text('id').primaryKey(),
		name: text('name').notNull(),
		redirectUris: json('redirectUris').$type<string[]>().notNull(),
		createdAt: timestamp('createdAt').notNull(),
	},
	(table) => ({
		createdAtIndex: index('oauthClientsCreatedAtIndex').on(table.createdAt),
	}),
)

// A user's authorization of an OAuth client. Holds the hashes of the one access token and one refresh token that are
// current for it; refreshing replaces both.
export const oauthGrants = sqliteTable(
	'oauthGrants',
	{
		id: text('id').primaryKey(),
		userId: bigintText('userId')
			.notNull()
			.references(() => users.discordId, { onDelete: 'cascade' }),
		clientId: text('clientId')
			.notNull()
			.references(() => oauthClients.id, { onDelete: 'cascade' }),
		// AT.Grant
		grant: json('grant').$type<ApiGrant>().notNull(),
		accessHash: text('accessHash').notNull(),
		accessExpiresAt: timestamp('accessExpiresAt').notNull(),
		refreshHash: text('refreshHash').notNull(),
		refreshExpiresAt: timestamp('refreshExpiresAt').notNull(),
		createdAt: timestamp('createdAt').notNull(),
		lastUsedAt: timestamp('lastUsedAt'),
	},
	(table) => ({
		userIdIndex: index('oauthGrantsUserIdIndex').on(table.userId),
		clientIdIndex: index('oauthGrantsClientIdIndex').on(table.clientId),
	}),
)

export const changelogUserState = sqliteTable('changelogUserState', {
	userId: bigintText('userId')
		.primaryKey()
		.references(() => users.discordId, { onDelete: 'cascade' }),
	seenAt: timestamp('seenAt').notNull(),
	// which unseen entries light the dot in the nav and the notice after an upgrade
	notifyLevel: text('notifyLevel', { enum: ['off', 'headline', 'all'] })
		.notNull()
		.default('headline'),
	// shows operator notes on the What's new page, and counts them toward the unseen dot
	showOperatorNotes: boolean('showOperatorNotes').notNull().default(false),
})
