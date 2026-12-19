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
		// leave the procedure out of the MCP server
		mcp?: false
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
	'rbac.getMyRoles': 'The roles and permissions of the user the access token belongs to.',
	'users.getUsers': 'All SLM users, with their display names.',
	'rbac.getUserDefinedRoles': 'The roles defined in SLM, with the permissions each grants.',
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

	// ---- servers and live state
	'squadServer.watchLoadedServers': { description: 'The game servers SLM manages that the caller can see.', name: 'list_servers' },
	'squadServer.watchServerInfo': "A server's name, player count, current layer and next layer.",
	'squadServer.watchLayersStatus': 'The current and next layer as the game server reports them.',
	'squadServer.watchTickRate': "The game server's tick rate.",
	'squadServer.watchServerRolling': 'Whether the server is in the middle of a layer roll.',
	'squadServer.watchPendingRestarts': 'Servers with a pending restart.',
	'squadServer.getJoinLink': 'A link that opens Squad and joins the server.',
	'squadServer.watchChatEvents': 'Recent in-game chat and server events.',
	'squadServer.listAdminListGroups': 'The admin list groups SLM reads in-game admins from.',
	'settings.public.watchPublicSettings': 'The servers and public settings the caller can see.',
	'config.watchConfig': Expose.no(WEB_APP_STATE),
	'announcements.watch': 'The announcement SLM currently shows to its users, if any.',

	// ---- layers
	'layerQueries.getLayerInfo': 'Details of a layer: map, mode, factions and units, and its scores.',

	// ---- layer queue
	'layerQueue.getQueue': {
		description:
			"The server's saved layer queue, first item next. `version` changes on every save; pass it as `expectedVersion` to a queue edit to refuse the edit if the queue changed since.",
	},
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
	'teamswaps.watchUpdates': 'Pending team swaps and the counterbalance state.',
	'teamswaps.dispatchOp': Expose.no('an edit-session op'),
	'teamswaps.counterbalanceNow': { description: 'Run the team counterbalance now.', destructive: true },
	'teamswaps.skipCounterbalance': 'Skip the next scheduled counterbalance.',
	'switchRequests.watchUpdates': 'Players asking to switch teams.',
	'switchRequests.switchNow': { description: 'Switch a requesting player to the other team now.', destructive: true },

	// ---- server console
	'serverConsole.watch': 'Recent RCON console output.',
	'serverConsole.execute': { description: 'Run an RCON command on the game server.', destructive: true },

	// ---- history and matches
	'history.query': 'Search past events, players and matches. Results come in pages.',
	'history.selectionText': 'Selected history rows as text.',
	'history.searchPlayers': 'Find players by name or id.',
	'history.listUsers': 'SLM users who appear in history, for filtering a search by actor.',
	'history.playerLabels': 'Display labels for players by id.',
	'history.listSaved': 'Saved history searches the caller can see.',
	'history.save': 'Save a history search.',
	'history.deleteSaved': 'Delete a saved history search.',
	'matchHistory.watchMatchHistoryState': {
		description: 'Recent matches on a server, newest first.',
		name: 'get_recent_matches',
	},
	'matchHistory.getMatchEvents': 'Everything that happened in one match.',
	'matchHistory.getPopulation': 'Player counts over one match.',
	'appEvents.list': 'The SLM activity log: actions users and SLM took.',

	// ---- player records
	'history.playerInfo': "A player's names, sessions, standing and SLM history.",
	'matchHistory.getPlayerDetails': "A player's details in the current match.",
	'matchHistory.getSquadDetails': 'The members of a squad in the current match.',
	'adminIncidents.timeline': 'Admin actions taken against a player, oldest first.',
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
	'settings.server.watchSettings': "A server's settings.",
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
