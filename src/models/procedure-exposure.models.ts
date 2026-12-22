// Which oRPC procedures the MCP server and the REST API expose, keyed by the same paths as PROCEDURE_ACCESS. Adding a
// procedure without an entry is a type error.
//
// A string entry exposes the procedure with that description. `Expose.no(reason)` keeps it out. An object entry
// overrides the defaults exposed-api.server.ts derives from the procedure: its MCP tool name from the path, read or
// write from `meta.type`, and for a stream the first value it yields.
//
// The descriptions are read by a model choosing a tool, so each says what the call does and what it needs. The
// permission a call requires is appended from PROCEDURE_ACCESS.

import type * as PA from '@/models/procedure-access.models'

export const REST_PREFIX = '/api/v1'
export const OPENAPI_PATH = `${REST_PREFIX}/openapi.json`

/**
 * The version of the SLM API, the surface the MCP server and the REST API offer to clients. It is apart from the
 * version of SLM and from the plugin API's version (src/models/plugins.models.ts), and follows the same scheme.
 *
 * Bumps are set by hand. `pnpm exposed-api:report` refuses a changed src/exposed-api-report.md unless API_VERSION moved,
 * and refuses a removed tool, operation or schema unless the bump is breaking. The report records inputs, not answers,
 * so whether a change breaks clients is decided by the rules below.
 *
 * A breaking change moves the major, an addition the minor, and a fix the patch.
 *
 * A change is breaking when a client that worked against the old version can fail or behave differently against the
 * new one. The direction a value flows decides most cases. A value SLM answers with may narrow but not widen. A value a
 * client sends, such as a tool argument, a query parameter or a body field, may widen but not narrow.
 *
 * Breaking:
 * - removing or renaming a tool, an endpoint, an input field or a field of an answer
 * - a new required input field, or an optional input field becoming required
 * - a narrowed input: a stricter type or limit, or a value SLM accepted and now refuses
 * - a field of an answer becoming optional or nullable, or changing type
 * - a new member in a closed union or enum that SLM answers with
 * - a changed path, method, success status, ETag or If-Match behavior, or streaming behavior
 * - a tool or endpoint requiring a permission it did not require before
 * - an unchanged shape with a changed meaning: other units, other timing, a changed default
 *
 * Additions:
 * - a new tool or endpoint
 * - a new optional input field, or a new value an input accepts
 * - a new field in an answer
 * - a new `err:*` code. Error codes are an open union: a client handles a code it does not recognise as a refusal.
 * - deprecating a tool, an endpoint or a field
 *
 * Fixes: behavior brought in line with the documented contract, and descriptions and schemas corrected to match what
 * the runtime already did. A fix is breaking when a client relies on the old behavior.
 */
export const API_VERSION = { major: 1, minor: 0, patch: 0 }

/** `API_VERSION` as a semver string. */
export function formatApiVersion(): string {
	return `${API_VERSION.major}.${API_VERSION.minor}.${API_VERSION.patch}`
}

/** The response header that carries formatApiVersion() on every response from /mcp and /api/v1. */
export const API_VERSION_HEADER = 'SLM-API-Version'

export namespace Expose {
	export type Kind = 'read' | 'write'

	type Yielded<O> = O extends AsyncIterable<infer T> ? T : never

	export type Options<P extends PA.ProcedurePath> = {
		description: string
		name?: string
		kind?: Kind
		// a write that cannot be undone or that acts on players in game
		destructive?: boolean
		// for a stream: what the snapshot returns, given the first value the stream yields
		snapshot?: (first: Yielded<PA.ProcedureOutput<P>>) => unknown
		// what a call answers with when the procedure returns null or undefined
		notFound?: { code: `err:${string}`; msg: string }
		// leave the procedure out of the MCP server
		mcp?: false
		// output fields that hold layer ids under a name that does not say so. Fields named layerId, layerIds,
		// <x>LayerId or <x>LayerIds are found without this (see api-json.models.ts)
		layerIdKeys?: string[]
	}

	export type Excluded = { readonly excluded: string }

	export type Entry<P extends PA.ProcedurePath> = string | Options<P> | Excluded

	export function no(reason: string): Excluded {
		return { excluded: reason }
	}

	export function isExcluded(entry: Entry<any>): entry is Excluded {
		return typeof entry === 'object' && 'excluded' in entry
	}
}

const SNAPSHOT_HELD = 'a stream that only tells a connected page to refresh'
const WEB_APP_STATE = 'state of the web app, with no use outside it'

export const PROCEDURE_EXPOSURE = {
	// ---- the caller
	'users.getLoggedInUser': { description: 'The user the access token belongs to.', name: 'whoami' },
	'rbac.getMyRoles': 'The roles of the user the access token belongs to. users.getLoggedInUser returns the permissions those roles grant.',
	'users.getUsers': 'All SLM users, with their display names.',
	'rbac.getUserDefinedRoles': 'The roles defined in SLM. rbac.getRolePermissions returns the permissions each role grants.',
	'rbac.getRolePermissions':
		'The permissions each role grants, with the servers or other scope each permission is limited to. A permission marked `negating` takes that permission away from a user who holds it through another role.',
	'users.watchUserInvalidation': Expose.no(SNAPSHOT_HELD),
	'users.getMyLinkedSteamAccounts': 'The Steam accounts linked to the caller.',
	'users.beginSteamLinkVerification': Expose.no('verification needs an in-game step'),
	'users.updateLinkedSteamAccounts': Expose.no('verification needs an in-game step'),
	'users.updateNickname': Expose.no(WEB_APP_STATE),
	'users.getSteamAccountLink': 'Which SLM user a Steam account is linked to.',
	'users.assignSteamLink': { description: 'Link a Steam account to an SLM user.', destructive: true },
	'users.removeSteamLink': {
		description: "Unlink a Steam account from an SLM user. The user loses what the account's in-game admin role granted.",
		destructive: true,
	},
	'apiTokens.list': Expose.no('token management stays in the web app'),
	'apiTokens.create': Expose.no('token management stays in the web app'),
	'apiTokens.revoke': Expose.no('token management stays in the web app'),
	'apiTokens.revokeGrant': Expose.no('token management stays in the web app'),
	'apiTokens.updateAccess': Expose.no('token management stays in the web app'),
	'oauth.describeRequest': Expose.no('a token may not authorize another client'),
	'oauth.approve': Expose.no('a token may not authorize another client'),
	'oauth.deny': Expose.no('a token may not authorize another client'),

	// ---- servers and live state
	'squadServer.watchLoadedServers': { description: 'The game servers SLM manages that the caller can see.', name: 'list_servers' },
	'squadServer.watchServerInfo':
		"A server's name, player count and queue lengths. squadServer.watchLayersStatus returns the current and next layer.",
	'squadServer.watchLayersStatus': 'The current and next layer as the game server reports them.',
	'squadServer.watchTickRate': "The game server's tick rate.",
	'squadServer.watchServerRolling': 'Whether the server is in the middle of a layer roll.',
	'squadServer.watchPendingRestarts': 'Servers with a pending restart.',
	'squadServer.getJoinLink': 'A link that opens Squad and joins the server.',
	'squadServer.watchChatEvents': {
		description:
			'The in-game chat and server events of the current match, from its start. squadServer.getRecentEvents returns the newest events.',
		mcp: false,
	},
	'squadServer.getRecentEvents':
		'The newest in-game chat and server events of the current match, oldest first: chat, kills, wounds, joins, squad changes and more. Events name players by EOS id, and `playerNames` maps each id to a username.',
	'squadServer.listAdminListGroups': 'The admin list groups SLM reads in-game admins from.',
	'settings.public.watchPublicSettings': 'The servers and public settings the caller can see.',
	'config.watchConfig': Expose.no(WEB_APP_STATE),
	'config.getVersion': {
		description:
			'The version of SLM this server runs, the version of the SLM API (these tools and the REST API) and of the plugin API it offers, and links to the documentation for this version and to the source repository.',
		name: 'slm_version',
	},
	'announcements.watch': 'The announcement SLM currently shows to its users, if any.',
	'apiTypes.list': {
		description:
			'The names of the types apiTypes.describe can describe: every server event type (what happens in game), every app event type (what SLM and its users do), and the larger values other calls return.',
		name: 'list_types',
	},
	'apiTypes.describe': {
		description: 'The fields of a type, as JSON Schema. Other calls return layer ids as layer text where this schema shows a layer id.',
		name: 'describe_type',
	},

	// ---- layers
	'layerQueries.getLayerInfo': {
		description: 'Details of a layer: map, mode, factions and units, and its scores.',
		notFound: {
			code: 'err:unknown-layer',
			msg: 'No layer has this id. Layer text names the layer and both teams, as in "Gorodok_RAAS_v1:USA+CombinedArms:RGF+Armored".',
		},
	},

	'layerQueries.queryLayers':
		"Search the layer table: every layer with its factions, units and scores. `filter` narrows the result, and its Vehicle and VehicleType columns match the vehicles a team's unit fields. With `serverId`, each layer reports whether it is in the server's layer pool and which repeat rules it would break at a queue position. Results come in pages.",
	'layerQueries.listColumnValues':
		'The values of a layer column, with the number of layers holding each: every map, gamemode, faction, unit, vehicle or vehicle type.',
	'layerQueries.listMaps':
		'Every map with its layers, and the gamemode, version and size of each. `search` finds a layer from part of its name.',

	// ---- layer queue
	'layerQueue.getQueue': {
		description:
			"The server's saved layer queue, first item next. `version` changes on every save; pass it as `expectedVersion` to a queue edit to refuse the edit if the queue changed since.",
	},
	'layerQueue.getViolations':
		"What the items of the server's saved queue break. `repeats` are the repeat rules an item breaks, each with the earlier item or match it repeats. `matchedFilters` are the filters the server marks layers with. `warnings` are the subset SLM warns admins about: repeats, layer pool and filter messages, and mods the server lacks. An item that breaks nothing is left out.",
	'layerQueue.getPoolConfig':
		"A server's layer pool configuration, as the pool configuration window shows it: the pool filter, the filters that mark layers, warn about them or constrain generated layers, the layer and vote generation settings, the server's repeat ruleset with its rules, and the next layer settings. `filterNames` names each filter the configuration refers to. This call changes nothing: settings.server.updateSettings changes the pool (`pool` is the server setting `queue.mainPool`) and the next layer settings, and settings.global.saveRepeatRuleset changes the rules of a repeat ruleset.",
	'layerQueue.addItems': 'Add layers to the queue, at `position` or at the end, and save.',
	'layerQueue.moveItem': 'Move a queue item to `position` and save.',
	'layerQueue.editItem': 'Replace the layer of a queue item and save. Vote items cannot be edited this way.',
	'layerQueue.removeItem': 'Remove an item from the queue and save.',
	'layerQueue.clear': { description: 'Remove every item from the queue and save.', destructive: true },
	'layerQueue.watchNextLayerSyncState': 'Whether the next layer on the game server matches the first queue item.',
	'layerQueue.watchIngameVote': "The state of Squad's own in-game vote, when one runs.",
	'layerQueue.toggleUpdatesToSquadServer': {
		description: 'Turn SLM setting the next layer on the game server on or off.',
		destructive: true,
	},
	'layerQueue.enableIngameVoting': { description: "Hand layer choice to Squad's in-game vote.", destructive: true },
	'layerQueue.watchOps': Expose.no('the op stream the web app edits with; layerQueue.getQueue returns the saved queue'),
	'layerQueue.dispatchOp': Expose.no('an edit-session op; the layerQueue item procedures apply and save in one call'),

	// ---- votes
	'vote.watchUpdates': 'The state of the current or last layer vote.',
	'vote.watchSimpleVote': 'The current vote as players see it in game.',
	'vote.startVote': 'Start a layer vote on a server.',
	'vote.endVoteEarly': 'End the running vote now and take its current winner.',
	'vote.abortVote': { description: 'Abort the running vote without a winner.', destructive: true },
	'vote.cancelVoteAutostart': 'Cancel a vote that is about to start on its own.',

	// ---- players and squads in game
	'squadServer.warnPlayers': 'Send an in-game warning to players.',
	'squadServer.warnAdmins': 'Send an in-game warning to every admin on the server.',
	'squadServer.broadcast': 'Broadcast a message to everyone on the server.',
	'squadServer.kickPlayers': { description: 'Kick players from the server. Each player sees the reason.', destructive: true },
	'squadServer.kill': { description: 'Kill players in game.', destructive: true },
	'squadServer.removeFromSquad': { description: 'Remove a player from their squad.', destructive: true },
	'squadServer.removePlayersFromSquad': { description: 'Remove several players from their squads.', destructive: true },
	'squadServer.disbandSquad': { description: 'Disband a squad.', destructive: true },
	'squadServer.renameSquad': { description: "Reset a squad's name.", destructive: true },
	'squadServer.demoteCommander': { description: 'Demote a team commander.', destructive: true },
	'timeouts.timeoutPlayer': { description: 'Keep a player off the server for a time.', destructive: true },
	'timeouts.listActiveTimeouts': 'Timeouts in effect on the servers the caller can see.',
	'timeouts.watchActiveTimeouts': Expose.no('timeouts.listActiveTimeouts returns the same list'),
	'timeouts.cancelTimeout': 'Lift a timeout before it ends.',

	// ---- match control
	'squadServer.endMatch': { description: 'End the current match. The next layer in the queue starts.', destructive: true },
	'squadServer.toggleFogOfWar': 'Turn fog of war on or off for the current match.',
	'teamswaps.watchUpdates': {
		description: 'Pending team swaps and the counterbalance state.',
		snapshot: (first) => (first.code === 'init' ? first.state : first),
	},
	'teamswaps.dispatchOp': Expose.no('an edit-session op'),
	'teamswaps.counterbalanceNow': { description: 'Run the team counterbalance now.', destructive: true },
	'teamswaps.skipCounterbalance': 'Skip the next scheduled counterbalance.',
	'switchRequests.watchUpdates': 'Players asking to switch teams.',
	'switchRequests.switchNow': { description: 'Switch a requesting player to the other team now.', destructive: true },

	// ---- server console
	'serverConsole.watch': 'Recent RCON console output.',
	'serverConsole.execute': { description: 'Run an RCON command on the game server.', destructive: true },
	'serverConsole.createTerminalToken': Expose.no('a token for pasting into a terminal by hand'),

	// ---- history and matches
	'history.query': {
		description:
			'Search past events, players and matches. Events page by `cursor`, players and matches by `page`. An event that matches can be returned inside the entry that groups it: APP_EVENT (the SLM action that caused it), BURST (a run of similar events) or NOOP (an event SLM hides from the feed). In a PLAYER_DIED event with deathVariant diedOfWounds, damage and damageSource are what the game logged and do not describe a weapon. History queries run one at a time, so send them in small batches.',
		layerIdKeys: ['choices'],
	},
	'history.selectionText': 'Selected history rows as text.',
	'history.searchPlayers': 'Find players by name or id.',
	'history.listUsers': 'SLM users who appear in history, for filtering a search by actor.',
	'history.playerLabels': 'Display labels for players by id.',
	'history.listSaved': 'Saved history searches the caller can see.',
	'history.save': 'Save a history search.',
	'history.deleteSaved': 'Delete a saved history search.',
	'matchHistory.watchMatchHistoryState': {
		description: 'The last 100 matches on a server, oldest first, ending with the current match. history.query returns older matches.',
		name: 'get_recent_matches',
	},
	'matchHistory.getMatchEvents':
		'Everything that happened in one match, the current match included. A whole match is large: pass `types` to return only some event types.',
	'matchHistory.getPopulation': 'Player counts on a server over the last 6 hours, 24 hours or 7 days, in time buckets.',
	'appEvents.list': { description: 'The SLM activity log: actions users and SLM took.', layerIdKeys: ['choices'] },

	// ---- player records
	'history.playerInfo': "A player's names, sessions, standing and SLM history.",
	'matchHistory.getPlayerDetails': "A player's connection status, admin groups and known usernames on a server.",
	'matchHistory.getSquadDetails': 'The members of a squad in the current match.',
	'adminIncidents.timeline': 'Admin actions taken against a player, newest first.',
	'adminIncidents.summary': 'A count of the admin actions taken against a player, by kind.',
	'adminIncidents.incident': 'One admin incident and the events around it.',
	'battlemetrics.getPlayerBmData': "A player's BattleMetrics profile and flags.",
	'battlemetrics.watchPlayerBmData': Expose.no('battlemetrics.getPlayerBmData returns the same data'),
	'battlemetrics.refreshPlayerBmData': "Fetch a player's BattleMetrics data again now.",
	'battlemetrics.listOrgFlags': "The BattleMetrics organization's player flags.",
	'battlemetrics.watchOrgFlags': Expose.no('battlemetrics.listOrgFlags returns the same list'),
	'battlemetrics.listPlayerNotes': "A player's BattleMetrics notes.",
	'battlemetrics.addFlags': 'Add BattleMetrics flags to players.',
	'battlemetrics.updateFlags': "Change a player's BattleMetrics flags.",
	'battlemetrics.addNote': "Post a note to players' BattleMetrics profiles.",
	'battlemetrics.getMyToken': Expose.no('passes a credential through the model'),
	'battlemetrics.setMyToken': Expose.no('passes a credential through the model'),
	'battlemetrics.removeMyToken': Expose.no('passes a credential through the model'),

	// ---- settings
	'settings.server.watchSettings': {
		description: "A server's settings. settings.server.updateSettings changes them, one `path` into this object at a time.",
		// the stream pairs the settings with the edit that produced them
		snapshot: (first) => (Array.isArray(first) ? first[0] : first),
	},
	'settings.server.updateSettings': { description: "Change a server's settings. Only the fields sent change.", destructive: true },
	'settings.global.watchSettings': 'The settings shared by every server.',
	'settings.global.updateSettings': {
		description: 'Change the settings shared by every server. Only the fields sent change.',
		destructive: true,
	},
	'settings.global.upsertLayerTag': 'Create or change a layer tag.',
	'settings.global.upsertRotationTag': 'Create or change a rotation tag.',
	'settings.global.saveRepeatRuleset': 'Save a repeat ruleset.',
	'settings.admin.enableServer': Expose.no('server administration stays in the web app'),
	'settings.admin.disableServer': Expose.no('server administration stays in the web app'),
	'settings.admin.createServer': Expose.no('server administration stays in the web app'),
	'settings.admin.deleteServer': Expose.no('server administration stays in the web app'),
	'settings.admin.setDefaultServer': Expose.no('server administration stays in the web app'),
	'settings.admin.getRawSettings': Expose.no('raw settings hold connection secrets'),
	'settings.admin.updateRawSettings': Expose.no('raw settings hold connection secrets'),
	'rbac.getSuperConfig': 'The role configuration SLM reads from its config file.',
	'rbac.listGuildRoles': 'The Discord roles of the home guild.',
	'rbac.listAdminListGroups': 'The admin list groups roles can be granted from.',
	'rbac.getSimulatableRoles': Expose.no(WEB_APP_STATE),
	'rbac.searchGuildMembers': Expose.no('fills a picker in the settings form'),
	'rbac.listGuildChannels': Expose.no('fills a picker in the settings form'),
	'discord.getGuildEmojis': Expose.no('fills a picker in the web app'),

	// ---- filters
	'filters.watchFilters': { description: 'Every layer filter, with its owner and definition.', name: 'list_filters' },
	'filters.watchFilterReferences': 'Where each filter is used.',
	'filters.watchFilterProblems': 'Filters that cannot be applied, and why.',
	'filters.createFilter': 'Create a layer filter.',
	'filters.updateFilter': 'Change a layer filter.',
	'filters.deleteFilter': { description: 'Delete a layer filter.', destructive: true },
	'filters.changeFilterOwner': 'Give a filter to another user.',
	'filters.getFilterContributors': 'The users and roles that may edit a filter.',
	'filters.getAllFilterRoleContributors': 'The roles that may edit each filter.',
	'filters.addFilterContributor': 'Let a user or role edit a filter.',
	'filters.removeFilterContributor': 'Stop a user or role editing a filter.',
	'filterEdit.watchUpdates': Expose.no('the live editing session of the filter editor'),
	'filterEdit.dispatchOps': Expose.no('an edit-session op; filters.updateFilter changes a filter in one call'),

	// ---- rotations
	'rotations.search': 'Search rotations.',
	'rotations.getFacets': 'The values rotations can be filtered by.',
	'rotations.get': 'A rotation and its layers.',
	'rotations.getNames': 'The names of rotations by id.',
	'rotations.suggestCloneId': 'A free id for a copy of a rotation.',
	'rotations.create': 'Create a rotation.',
	'rotations.clone': 'Copy a rotation.',
	'rotations.updateMeta': "Change a rotation's name, description and tags.",
	'rotations.delete': { description: 'Delete a rotation.', destructive: true },
	'rotations.getContributors': 'The users and roles that may edit a rotation.',
	'rotations.addContributor': 'Let a user or role edit a rotation.',
	'rotations.removeContributor': 'Stop a user or role editing a rotation.',
	'rotations.watchChanges': Expose.no(SNAPSHOT_HELD),
	'rotations.watchRotation': Expose.no('rotations.get returns the same rotation'),
	'rotationEdit.watchOps': Expose.no('the live editing session of the rotation editor'),
	'rotationEdit.dispatchOp': Expose.no('an edit-session op'),

	// ---- plugins
	'plugins.watchPlugins': { description: 'Installed plugins and whether each is enabled.', name: 'list_plugins' },
	'plugins.getSettings': "A plugin's settings.",
	'plugins.updateSettings': "Change a plugin's settings.",
	'plugins.setEnabled': { description: 'Enable or disable a plugin.', destructive: true },
	'plugins.listJobs': 'Scheduled jobs of plugins and their recent runs.',
	'plugins.runJobNow': 'Run a plugin job now.',
	'plugins.cancelJobRun': 'Cancel a running plugin job.',
	'plugins.rpcCall': 'Call a procedure a plugin defines.',
	'plugins.rpcStream': Expose.no('plugins.rpcCall covers plugin procedures that return once'),
	'plugins.installFromUrl': Expose.no('installing a plugin runs arbitrary code inside SLM'),
	'plugins.refresh': Expose.no('installing a plugin runs arbitrary code inside SLM'),
	'plugins.rescan': Expose.no('installing a plugin runs arbitrary code inside SLM'),
	'plugins.purgeData': Expose.no("deletes a plugin's data for good"),
	'plugins.uninstall': Expose.no('plugin installation stays in the web app'),

	// ---- web app only
	'userPresence.watchUpdates': Expose.no(WEB_APP_STATE),
	'userPresence.dispatchOp': Expose.no(WEB_APP_STATE),
	'sandbox.listSandboxServers': Expose.no('a development tool for the emulator'),
	'sandbox.watchState': Expose.no('a development tool for the emulator'),
	'sandbox.execute': Expose.no('a development tool for the emulator'),
	'sandbox.listVerbs': Expose.no('a development tool for the emulator'),
	'tutorials.list': Expose.no(WEB_APP_STATE),
	'tutorials.getDismissedPrompts': Expose.no(WEB_APP_STATE),
	'tutorials.dismissPrompt': Expose.no(WEB_APP_STATE),
	'tutorials.getProgress': Expose.no(WEB_APP_STATE),
	'tutorials.saveProgress': Expose.no(WEB_APP_STATE),
	'tutorials.watchRun': Expose.no(WEB_APP_STATE),
	'tutorials.start': Expose.no(WEB_APP_STATE),
	'tutorials.stage': Expose.no(WEB_APP_STATE),
	'tutorials.abandon': Expose.no(WEB_APP_STATE),
	'changelog.get': Expose.no(WEB_APP_STATE),
	'changelog.getStatus': Expose.no(WEB_APP_STATE),
	'changelog.markSeen': Expose.no(WEB_APP_STATE),
	'changelog.setPrefs': Expose.no(WEB_APP_STATE),
} satisfies { [P in PA.ProcedurePath]: Expose.Entry<P> }

// ============================== REST resources ==============================
// Where the REST API serves each exposed procedure. A key is a path template under /api/v1, and each verb on it binds
// a procedure. Every exposed procedure must be bound at least once (rest-api.server.ts refuses to start otherwise).
//
// The input is the path params merged over the query string (list, get, delete) or the JSON body (create, update,
// replace, action). Each {param} in a template must be a field of the bound procedure's input, unless the binding
// builds the input itself with `input`.

export namespace Rest {
	export type Verb = 'list' | 'get' | 'create' | 'update' | 'replace' | 'delete' | 'action'

	export const METHOD: Record<Verb, 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'> = {
		list: 'GET',
		get: 'GET',
		create: 'POST',
		update: 'PATCH',
		replace: 'PUT',
		delete: 'DELETE',
		action: 'POST',
	}

	export const SUCCESS_STATUS: Record<Verb, number> = {
		list: 200,
		get: 200,
		create: 201,
		update: 200,
		replace: 200,
		delete: 204,
		action: 200,
	}

	// path params, and the query string or the body, coerced to the types the procedure's input schema gives them
	export type Params = Record<string, unknown>
	export type InputFn = (params: Params, rest: Params) => unknown

	export type Binding<P extends ExposedPath = ExposedPath> = P | { procedure: P; input: InputFn }

	export function procedureOf(binding: Binding): ExposedPath {
		return typeof binding === 'string' ? binding : binding.procedure
	}
}

export type ExposedPath = {
	[P in keyof typeof PROCEDURE_EXPOSURE]: (typeof PROCEDURE_EXPOSURE)[P] extends Expose.Excluded ? never : P
}[keyof typeof PROCEDURE_EXPOSURE]

type ParamsOf<T extends string> = T extends `${string}{${infer P}}${infer Rest}` ? P | ParamsOf<Rest> : never

// the exposed procedures whose input has a field for every param in T
type BindableBare<T extends string> = {
	[P in ExposedPath]: [ParamsOf<T>] extends [never] ? P : [ParamsOf<T>] extends [keyof Extract<PA.ProcedureInput<P>, object>] ? P : never
}[ExposedPath]

type CheckedResources<R> = {
	[T in keyof R & string]: {
		[V in keyof R[T]]: V extends Rest.Verb ? BindableBare<T> | { procedure: ExposedPath; input: Rest.InputFn } : never
	}
}

// a binding that builds the procedure's input itself
const via = <P extends ExposedPath>(procedure: P, input: Rest.InputFn) => ({ procedure, input })
const byParam = (key: string) => (params: Rest.Params) => params[key]

export const RESOURCES = {
	// ---- the caller and users
	'/version': { get: 'config.getVersion' },
	'/me': { get: 'users.getLoggedInUser' },
	'/me/roles': { get: 'rbac.getMyRoles' },
	'/me/steam-accounts': { list: 'users.getMyLinkedSteamAccounts' },
	'/users': { list: via('users.getUsers', () => undefined) },
	'/roles': { list: 'rbac.getUserDefinedRoles' },
	'/roles/permissions': { list: 'rbac.getRolePermissions' },
	'/steam-links/{steamId}': { get: 'users.getSteamAccountLink', replace: 'users.assignSteamLink', delete: 'users.removeSteamLink' },

	// ---- servers and their live state
	'/servers': { list: 'squadServer.watchLoadedServers' },
	'/servers/pending-restarts': { list: 'squadServer.watchPendingRestarts' },
	'/servers/{serverId}': { get: 'squadServer.watchServerInfo' },
	'/servers/{serverId}/layers-status': { get: 'squadServer.watchLayersStatus' },
	'/servers/{serverId}/tick-rate': { get: 'squadServer.watchTickRate' },
	'/servers/{serverId}/rolling': { get: 'squadServer.watchServerRolling' },
	'/servers/{serverId}/join-link': { get: 'squadServer.getJoinLink' },
	'/servers/{serverId}/chat': { list: 'squadServer.watchChatEvents' },
	'/servers/{serverId}/events': { list: 'squadServer.getRecentEvents' },
	'/admin-list-groups': { list: 'squadServer.listAdminListGroups' },
	'/settings/public': { get: 'settings.public.watchPublicSettings' },
	'/announcement': { get: 'announcements.watch' },
	'/types': { list: 'apiTypes.list' },
	'/types/{name}': { get: 'apiTypes.describe' },
	'/layers': { list: 'layerQueries.queryLayers' },
	'/layers/search': { action: 'layerQueries.queryLayers' },
	'/layers/column-values': { action: 'layerQueries.listColumnValues' },
	'/maps': { list: 'layerQueries.listMaps' },
	'/layers/{layerId}': { get: 'layerQueries.getLayerInfo' },

	// ---- the layer queue
	'/servers/{serverId}/queue': { get: 'layerQueue.getQueue' },
	'/servers/{serverId}/queue/violations': { get: 'layerQueue.getViolations' },
	'/servers/{serverId}/pool': { get: 'layerQueue.getPoolConfig' },
	'/servers/{serverId}/queue/clear': { action: 'layerQueue.clear' },
	'/servers/{serverId}/queue/items': { create: 'layerQueue.addItems' },
	'/servers/{serverId}/queue/items/{itemId}': { update: 'layerQueue.editItem', delete: 'layerQueue.removeItem' },
	'/servers/{serverId}/queue/items/{itemId}/move': { action: 'layerQueue.moveItem' },
	'/servers/{serverId}/queue/next-layer-sync': { get: 'layerQueue.watchNextLayerSyncState' },
	'/servers/{serverId}/queue/server-updates': { replace: 'layerQueue.toggleUpdatesToSquadServer' },
	'/servers/{serverId}/ingame-vote': { get: 'layerQueue.watchIngameVote' },
	'/servers/{serverId}/ingame-vote/enable': { action: 'layerQueue.enableIngameVoting' },

	// ---- votes
	'/servers/{serverId}/vote': { get: 'vote.watchUpdates', create: 'vote.startVote' },
	'/servers/{serverId}/vote/autostart': { delete: 'vote.cancelVoteAutostart' },
	'/servers/{serverId}/votes/{voteId}': { delete: 'vote.abortVote' },
	'/servers/{serverId}/votes/{voteId}/end': { action: 'vote.endVoteEarly' },
	'/servers/{serverId}/simple-vote': { get: 'vote.watchSimpleVote' },

	// ---- players and squads on a live server
	'/servers/{serverId}/players/warn': { action: 'squadServer.warnPlayers' },
	'/servers/{serverId}/players/kick': { action: 'squadServer.kickPlayers' },
	'/servers/{serverId}/players/kill': { action: 'squadServer.kill' },
	'/servers/{serverId}/players/remove-from-squad': { action: 'squadServer.removePlayersFromSquad' },
	'/servers/{serverId}/players/{playerId}': { get: 'matchHistory.getPlayerDetails' },
	'/servers/{serverId}/players/{playerId}/remove-from-squad': { action: 'squadServer.removeFromSquad' },
	'/servers/{serverId}/players/{playerId}/demote-commander': { action: 'squadServer.demoteCommander' },
	'/servers/{serverId}/players/{playerId}/switch-team': { action: 'switchRequests.switchNow' },
	'/servers/{serverId}/admins/warn': { action: 'squadServer.warnAdmins' },
	'/servers/{serverId}/broadcast': { action: 'squadServer.broadcast' },
	'/servers/{serverId}/teams/{teamId}/squads/{squadId}': { delete: 'squadServer.disbandSquad' },
	'/servers/{serverId}/teams/{teamId}/squads/{squadId}/reset-name': { action: 'squadServer.renameSquad' },
	'/servers/{serverId}/squads/{uniqueSquadId}': { get: 'matchHistory.getSquadDetails' },
	'/servers/{serverId}/timeouts': { create: 'timeouts.timeoutPlayer' },
	'/timeouts': { list: 'timeouts.listActiveTimeouts' },
	'/timeouts/{timeoutId}': { delete: 'timeouts.cancelTimeout' },
	'/servers/{serverId}/switch-requests': { get: 'switchRequests.watchUpdates' },
	'/servers/{serverId}/team-swaps': { get: 'teamswaps.watchUpdates' },
	'/servers/{serverId}/team-swaps/counterbalance': { action: 'teamswaps.counterbalanceNow' },
	'/servers/{serverId}/team-swaps/skip': { action: 'teamswaps.skipCounterbalance' },

	// ---- match control and the console
	'/servers/{serverId}/match/end': { action: 'squadServer.endMatch' },
	'/servers/{serverId}/fog-of-war': { replace: 'squadServer.toggleFogOfWar' },
	'/servers/{serverId}/console': { list: 'serverConsole.watch' },
	'/servers/{serverId}/console/execute': { action: 'serverConsole.execute' },

	// ---- history and matches
	'/history': { list: 'history.query' },
	'/history/search': { action: 'history.query' },
	'/history/selection-text': { action: 'history.selectionText' },
	'/history/players': { list: 'history.searchPlayers' },
	'/history/users': { list: 'history.listUsers' },
	'/history/player-labels': { list: 'history.playerLabels' },
	'/history/saved': { list: 'history.listSaved', create: 'history.save' },
	'/history/saved/{id}': { delete: 'history.deleteSaved' },
	'/servers/{serverId}/matches': { list: 'matchHistory.watchMatchHistoryState' },
	'/servers/{serverId}/matches/{ordinal}/events': { list: 'matchHistory.getMatchEvents' },
	'/servers/{serverId}/population': { get: 'matchHistory.getPopulation' },
	'/app-events': { list: 'appEvents.list' },

	// ---- player records
	'/players/{playerId}': { get: 'history.playerInfo' },
	'/players/{playerId}/incidents': { list: 'adminIncidents.timeline' },
	'/players/{playerId}/incident-summary': { get: 'adminIncidents.summary' },
	'/incidents/{incidentId}': { get: 'adminIncidents.incident' },
	'/players/{playerId}/battlemetrics': { get: 'battlemetrics.getPlayerBmData' },
	'/players/{playerId}/battlemetrics/flags': { update: 'battlemetrics.updateFlags' },
	'/players/{playerId}/battlemetrics/notes': { list: 'battlemetrics.listPlayerNotes' },
	'/battlemetrics/refresh': { action: 'battlemetrics.refreshPlayerBmData' },
	'/battlemetrics/flags': { list: 'battlemetrics.listOrgFlags' },
	'/battlemetrics/add-flags': { action: 'battlemetrics.addFlags' },
	'/battlemetrics/notes': { create: 'battlemetrics.addNote' },

	// ---- settings and roles
	'/settings': { get: 'settings.global.watchSettings', update: 'settings.global.updateSettings' },
	'/servers/{serverId}/settings': { get: 'settings.server.watchSettings', update: 'settings.server.updateSettings' },
	'/settings/layer-tags/{id}': { replace: 'settings.global.upsertLayerTag' },
	'/settings/rotation-tags/{id}': { replace: 'settings.global.upsertRotationTag' },
	'/settings/repeat-rulesets/{id}': { replace: 'settings.global.saveRepeatRuleset' },
	'/rbac/super-config': { get: 'rbac.getSuperConfig' },
	'/rbac/guild-roles': { list: 'rbac.listGuildRoles' },
	'/rbac/admin-list-groups': { list: 'rbac.listAdminListGroups' },

	// ---- filters
	'/filters': { list: 'filters.watchFilters', create: 'filters.createFilter' },
	'/filters/references': { list: 'filters.watchFilterReferences' },
	'/filters/problems': { list: 'filters.watchFilterProblems' },
	'/filters/role-contributors': { list: 'filters.getAllFilterRoleContributors' },
	'/filters/{filterId}': {
		update: via('filters.updateFilter', (params, body) => [params.filterId, body]),
		delete: via('filters.deleteFilter', byParam('filterId')),
	},
	'/filters/{filterId}/owner': { replace: 'filters.changeFilterOwner' },
	'/filters/{filterId}/contributors': {
		list: via('filters.getFilterContributors', byParam('filterId')),
		create: 'filters.addFilterContributor',
		delete: 'filters.removeFilterContributor',
	},

	// ---- rotations
	'/rotations': { list: 'rotations.search', create: 'rotations.create' },
	'/rotations/facets': { get: 'rotations.getFacets' },
	'/rotations/names': { list: via('rotations.getNames', (_params, query) => query.ids) },
	'/rotations/{rotationId}': {
		get: via('rotations.get', byParam('rotationId')),
		update: via('rotations.updateMeta', (params, body) => ({ rotationId: params.rotationId, patch: body })),
		delete: via('rotations.delete', byParam('rotationId')),
	},
	'/rotations/{rotationId}/clone': {
		action: via('rotations.clone', (params, body) => ({ ...body, sourceId: params.rotationId })),
	},
	'/rotations/{rotationId}/clone-id': { get: via('rotations.suggestCloneId', byParam('rotationId')) },
	'/rotations/{rotationId}/contributors': {
		list: via('rotations.getContributors', byParam('rotationId')),
		create: 'rotations.addContributor',
		delete: 'rotations.removeContributor',
	},

	// ---- plugins
	'/plugins': { list: 'plugins.watchPlugins' },
	'/plugins/{pluginId}': { update: 'plugins.setEnabled' },
	'/plugins/{pluginId}/settings': { get: 'plugins.getSettings', update: 'plugins.updateSettings' },
	'/plugins/{pluginId}/jobs': { list: 'plugins.listJobs' },
	'/plugins/{pluginId}/jobs/{jobId}/runs': { create: 'plugins.runJobNow', delete: 'plugins.cancelJobRun' },
	'/plugins/{pluginId}/procedures/{path}': { action: 'plugins.rpcCall' },
} as const

const _resourcesChecked: CheckedResources<typeof RESOURCES> = RESOURCES
