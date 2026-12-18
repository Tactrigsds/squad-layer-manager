import type * as F from '@/models/filter.models'
import type * as HQ from '@/models/history.models'
import { def, t, type TString } from '@/models/messages.models'

export const pageTitle = def('History')

export const tabEvents = def('Events')
export const tabPlayers = def('Players')
export const tabMatches = def('Matches')

export const modeBasic = def('Basic')
export const modeAdvanced = def('Advanced')
// marks a recent query built as a tree, among the other facts that describe it
export const advancedQueryTag = def('advanced')
export const switchToAdvanced = def('Build the query as a tree')
export const switchToBasic = def('Build the query from fields')

export const run = def('Run')
export const save = def('Save')
export const update = def('Update')
export const updateQuery = def((name: string) => t('Update "{name}"', { name }))
export const saveAsNew = def('Save as new')
export const moreSaveOptions = def('More save options')
export const queryUpdated = def((name: string) => t('Updated "{name}"', { name }))
export const saveFailed = def((reason: string) => t('Could not save the query: {reason}', { reason }))
export const savedQueries = def('Load saved')
export const recentQueries = def('Recent')
export const noSavedQueries = def('No saved queries')
export const noRecentQueries = def('No recent queries')
export const sharedBy = def((owner: string) => t('shared by {owner}', { owner }))

export const fieldServer = def('Server')
export const fieldPlayer = def('Player')
export const playerPlaceholder = def('Name, EOS or Steam64 id')
export const fieldFrom = def('From')
export const fieldTo = def('To')
export const fieldTimeZone = def('Time zone')
export const timeZoneLocal = def((zone: string) => t('Local ({zone})', { zone }))
export const timeZoneUtc = def('UTC')
// a server's own time zone, offered by the server's name
export const timeZoneOfServer = def((server: string, zone: string) => t('{server} ({zone})', { server, zone }))
export const fieldEventTypes = def('Event types')
export const fieldVariant = def('Kill variant')
export const fieldDamageSource = def('Damage source')
export const fieldTarget = def('Target blueprint')
export const fieldVehicle = def('Destroyed vehicle')
export const fieldTargetType = def('Target type')
export const fieldChat = def('Chat contains')
export const fieldLayer = def('Layer filter')
export const fieldMap = def('Map')
export const fieldGamemode = def('Gamemode')
export const fieldFaction = def('Faction')
export const fieldOutcome = def('Outcome')
export const fieldSetBy = def('Set by')
export const fieldName = def('Name contains')
export const fieldMinMatches = def('Min matches')
export const fieldGroups = def('Group')
export const fieldBmFlags = def('BM flag')
// the grouping picker before a grouping is chosen
export const selectGrouping = def('Grouping mode')
// what a group filter and a flag filter match: players as they stand now, not as they stood at the time of an event
export const currentFactsHint = def(
	'Players are matched by the groups and flags they have now, not those they had at the time of an event.',
)
export const anyOption = def('Any')

export const eventFamilyGrouping = def('Source')
export const eventFamilyServer = def('Server')
export const eventFamilyApp = def('SLM')
export const noLayerFilter = def('No layer filter')
// the activity feed's secondary filter, named here for what it is for rather than for where it came from
export const fieldFeed = def('Quick filter')
// qualifies the player field: which end of a kill they have to be on
export const fieldPlayerRole = def('Involved as')
export const fieldChannel = def('Chat channel')
export const fieldVoteKind = def('Vote kind')
export const fieldVoteOutcome = def('Vote outcome')
export const fieldVoteVoters = def('Vote voters')
export const fieldVoteChoice = def('Vote choice contains')
export const fieldVoteWinner = def('Vote winner contains')
export const fieldReasons = def('Reason')
export const fieldReasonKind = def('Reason kind')
export const fieldActionScope = def('Warned')
export const fieldActionBy = def('Taken by')
export const fieldMinIncidents = def('Min admin incidents')
export const fieldIncidents = def('Admin incidents')
export const fieldMatchId = def('Match id')
export const fieldItem = def('Queue item')
export const copyMatchId = def('Copy match id')
export const matchIdNoun = def('match ID')
export const fieldTicketDiff = def('Ticket difference')
export const fieldDuration = def('Match length')

export const fieldKills = def('Match kills')

export const fieldWounds = def('Match wounds')

export const fieldDeaths = def('Match deaths')

export const fieldKillDiff = def('Match kill difference')

export const fieldPlayerKills = def('Player kills')

export const fieldPlayerDeaths = def('Player deaths')

export const fieldPlayerTeamkills = def('Player teamkills')
export const fieldTime = def('Time')
export const fieldUser = def('SLM user')

// the scope row's player picker, which searches names and accepts a pasted id
export const playerSearchPlaceholder = def('Any player')
export const playerSearchHint = def('Name, or Steam, EOS or Epic id')
export const playerSearchShort = def('Keep typing to search names')

// the same, for the SLM user who performed an action or had one taken against them
export const userSearchPlaceholder = def('Any user')
export const userSearchHint = def('Type a nickname or discord name')
export const filterByTyped = def((needle: string) => t('Filter by "{needle}"', { needle }))

// time presets
export const timeAny = def('Any time')
export const timeLast24h = def('Last 24 hours')
export const timeLast7d = def('Last 7 days')
export const timeLast30d = def('Last 30 days')
export const timeCustom = def('Custom range')

export const addFilter = def('Filter')
export const groupScope = def('Scope')
export const groupEvents = def('Event')
export const groupMatch = def('Match')
export const groupLayer = def('Layer')
export const groupPlayers = def('Player')
export const groupVote = def('Vote')
export const groupAction = def('Admin actions')
export const clearFilter = def('Clear')
export const atLeast = def('At least')
export const atMost = def('At most')
export const rangeFrom = def('Min')
export const rangeTo = def('Max')
export const linkCopied = def('Link copied')

// the history url asked for as plain text or csv
export const rawFormUnavailable = def((contentType: string) =>
	t('These results have no {contentType} form. Event results come as text/plain, players and matches as text/plain or text/csv.', {
		contentType,
	}),
)
export const textSelectionNotFound = def('The selected events are not in these results.')

// a discord reply quoting a linked selection. `from`, `to` and `at` are discord timestamps, which discord shows in each
// reader's own zone. `timeZone` is an abbreviation with its UTC offset, such as "EST (UTC-5)".
export const quotedSelectionSummary = def((p: { events: number; from: string; to: string; timeZone: string }) =>
	t('{events, plural, one {# event} other {# events}} from {from} to {to}. Timestamps in {timeZone}.', p),
)
export const quotedSelectionSummaryAt = def((p: { events: number; at: string; timeZone: string }) =>
	t('{events, plural, one {# event} other {# events}} at {at}. Timestamps in {timeZone}.', p),
)

export const results = def((n: number) => t('{n, plural, one {# result} other {# results}}', { n }))
// a count that stopped at `n`, so the true number is larger
export const resultsAtLeast = def((n: number) => t('{n, plural, other {#+ results}}', { n }))
export const loadMore = def('Load more')
export const noResults = def('No results')
export const eventResults = def('Event results')
export const playerResults = def('Player results')
export const matchResults = def('Match results')

// the tooltip on an event row's match id badge, which restates one match in a line
export const matchTipMinutes = def((n: number) => t('{n} min', { n }))
export const matchTipSetBy = def((source: string) => t('set by {source}', { source }))
export const unfinishedFilter = def('Unfinished filter')
export const runToSeeResults = def('Run to see these results')
export const queryFailed = def((code: string) => t('Query failed: {code}', { code }))
export const unrecognisedLayers = def((n: number) =>
	t('{n, plural, one {# match} other {# matches}} with an unrecognised layer ignored by the layer filter', { n }),
)

export const queryName = def('Query name')
export const visibilityPrivate = def('Private')
export const visibilityShared = def('Shared')
export const deleteQuery = def('Delete')
export const copyLink = def('Copy link')
export const rawText = def('Raw')
export const rawFormat = def((contentType: 'text/plain' | 'text/csv', selection: boolean) =>
	t('{format, select, csv {CSV} other {{selection, select, yes {Selected events as text} other {Text}}}}', {
		format: contentType === 'text/csv' ? 'csv' : 'text',
		selection: selection ? 'yes' : 'no',
	}),
)
export const saveDialogTitle = def('Save query')

export const colPlayer = def('Player')
export const colGroup = def('Group')
export const colSteamId = def('Steam ID')
export const colEosId = def('EOS ID')
export const colMatches = def('Matches')
export const colChat = def('Chat')
export const colLastSeen = def('Last seen')
export const colMatchId = def('Match ID')
export const colTime = def('Time')
export const colLayer = def('Layer')
export const colOutcome = def('Outcome')
export const colServer = def('Server')
export const colSetBy = def('Set by')
// a layer request whose requesters were not recorded
export const setByLayerRequest = def('Layer request')
export const fieldSetByUser = def('Set by user')
export const fieldSetByPlayer = def('Set by player')
export const colTicketDiff = def('Ticket diff')
export const colDuration = def('Length')

export const colKills = def('Kills')

export const colKillDiff = def('Kill diff')
// the events results' sort direction, labelled with the order currently in effect
export const resizeBuilder = def('Resize the query builder')
export const orderNewest = def('Newest first')
export const orderOldest = def('Oldest first')
export const colEvents = def('Events')
export const colIncidents = def('Admin incidents')
export const colWarns = def('Warns')
export const colKicks = def('Kicks')
export const colTimeouts = def('Timeouts')
// a results row's own events, while they are being fetched and if they cannot be
export const eventsLoading = def('Loading events...')
export const eventsFailed = def('Could not load these events')

export const outcomeTeam1 = def('Team 1')
export const outcomeTeam2 = def('Team 2')
export const outcomeDraw = def('Draw')

export const addNode = def('Add to this group')
export const addLayerFilter = def('Layer filter')
export const addSubquery = def('Sub-query')
// the advanced editor's add menu, sectioned by what a node compares
export const nodeGroupNames: Record<NodeGroup, TString> = {
	structure: t('Structure'),
	general: t('General'),
	player: t('Player'),
	event: t('Event'),
	chat: t('Chat'),
	match: t('Match'),
	layer: t('Layer'),
	vote: t('Vote'),
}
export type NodeGroup = 'structure' | 'general' | 'player' | 'event' | 'chat' | 'match' | 'layer' | 'vote'
export const nodeKindPicker = def('Node type')
// a sub-query reads as the start of a sentence its filter finishes
export const subqueryModes: Record<'matches' | 'no-matches' | 'players' | 'no-players', TString> = {
	matches: t('in a match where'),
	'no-matches': t('in no match where'),
	players: t('involving a player who matches'),
	'no-players': t('involving no player who matches'),
}
export const subqueryModePicker = def('Sub-query')
export const layerFilterModes: Record<'passes' | 'fails', TString> = {
	passes: t('layer passes'),
	fails: t('layer fails'),
}
export const layerFilterModePicker = def('Layer filter')
export const addPlayerGroup = def('Player group')
// a player-group node, which reads as the start of a sentence its groups finish
export const playerGroupModes: Record<'in' | 'notin', TString> = {
	in: t('naming a player in'),
	notin: t('naming no player in'),
}
export const playerGroupModePicker = def('Player group')
export const selectColumn = def('column')
export const selectFilter = def('pick a filter')
// heads the advanced query's text mode
export const queryHeading = def('Query')

// -------- the advanced editor's columns --------

export const columnNames: Record<HQ.ColumnKey, TString> = {
	time: t('Time'),
	eventId: t('Event id'),
	server: t('Server'),
	player: t('Player'),
	user: t('SLM user'),
	'event.type': t('Event type'),
	'event.variant': t('Kill variant'),
	'event.damageSource': t('Damage source'),
	'event.attacker': t('Attacker'),
	'event.victim': t('Victim'),
	'player.bmFlag': t('Player BM flag'),
	'event.target': t('Target blueprint'),
	'event.vehicle': t('Destroyed vehicle'),
	'event.targetType': t('Target type'),
	'chat.message': t('Chat text'),
	'chat.channel': t('Chat channel'),
	'match.id': t('Match id'),
	'match.outcome': t('Match outcome'),
	'match.setBy': t('Layer set by'),
	'queue.item': t('Queue item'),
	'match.setByUser': t('Layer set by user'),
	'match.setByPlayer': t('Layer set by player'),
	'match.ticketDiff': t('Ticket difference'),
	'match.duration': t('Match length'),
	'match.kills': t('Match kills'),
	'match.wounds': t('Match wounds'),
	'match.deaths': t('Match deaths'),
	'match.killDiff': t('Match kill difference'),
	'layer.layer': t('Layer'),
	'layer.map': t('Map'),
	'layer.gamemode': t('Gamemode'),
	'layer.faction': t('Faction'),
	'layer.unit': t('Unit'),
	'vote.kind': t('Vote kind'),
	'vote.outcome': t('Vote outcome'),
	'vote.voterType': t('Vote voters'),
	'vote.choice': t('Vote choice'),
	'vote.winner': t('Vote winner'),
	'action.reason': t('Action reason'),
	'action.reasonKind': t('Action reason kind'),
	'action.scope': t('Warn audience'),
	'action.by': t('Action taken by'),
	'match.incidents': t('Admin incidents'),
}

// a text column reads `eq` as "contains"
export const textCompOpLabels: Partial<Record<F.CompOpKey, TString>> = {
	eq: t('contains'),
	neq: t('not containing'),
}
