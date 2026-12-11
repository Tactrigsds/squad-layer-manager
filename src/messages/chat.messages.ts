import type * as CHAT from '@/models/chat.models'
import { def, raw, type Rendered, rt, t, type TString } from '@/models/messages.models'
import type * as TA from '@/models/team-attribution.models'

export const secondaryFilterLabels: Record<CHAT.SecondaryFilterState, TString> = {
	ALL: t('All'),
	DEFAULT: t('Default'),
	CHAT: t('Chat'),
	SLM_EVENTS: t('SLM Events'),
	ADMIN: t('Admin'),
	KILLFEED: t('Killfeed'),
	VEHICLES: t('Vehicles & Deployables'),
}

// Both chat boxes report a send failure the same way: the result code when the call answered, nothing when it threw.
export const sendFailed = def((code?: string) => ({
	toast: code === undefined ? [t('Failed to send')] : [t('Failed to send'), { description: raw(code) }],
}))

// -------- the activity feed --------

export const activityTitle = def('Server Activity')

export const expandActivity = def('Expand server activity')

export const collapseActivity = def('Show player details')

export const openPlayerHistory = def("Open the player's history on the History page")

export const viewingHistoricalMatch = def((layer: Rendered, startTime?: string) =>
	rt('Viewing historical match {layer}{hasTime, select, yes { {startTime}} other {}}', {
		layer,
		startTime,
		hasTime: startTime ? 'yes' : 'no',
	}),
)

export const noPlayersSelected = def('No players selected. Select players in the teams panel to filter the feed.')

export const noEventsYet = def(
	'No events yet for {match, select, current {current match} other {this match}}',
	(match: 'current' | 'historical') => ({ match }),
)

export const connectionLost = def('Connection lost - attempting to reconnect...')

export const reconnectionFailed = def('Reconnection failed - unable to reconnect to the server. Please refresh the page.')

export const scrollToBottom = def('Scroll to bottom')

export const loadOlderEvents = def('Load older events')

export const noMoreEvents = def('No more events to load')

export const previousMatch = def('Previous match')

export const nextMatch = def('Next match')

export const returnToLive = def('Return to Live')

export const returnToLiveTooltip = def('Return to live events')

// -------- the historical teams view --------

export const feedViewLabel = def('Feed')

export const teamsViewLabel = def('Teams')

export const historicalTeamsTitle = def('Historical teams')

export const showTeams = def('Show teams')

export const openTeamsInWindow = def('Open teams in window')

export const matchNumber = def('Match {id}', (id: number) => ({ id }))

export const historicalTeamsHelpTeam = def(
	'Everyone who played this match, listed under the team they spent the most time on. Time on a team runs from when the player joined it until they switched teams, left, or the round ended.',
)

export const historicalTeamsHelpCounted = def('The Teams Breakdown chart counts a player only when all of these hold:')

export const historicalTeamsHelpMinTime = def(
	'{minutes, plural, one {# minute} other {# minutes}} or more on that team',
	(minutes: number) => ({ minutes }),
)

export const historicalTeamsHelpMinShare = def(
	'{percent}% or more of their time on that team, if they switched teams',
	(share: number) => ({ percent: Math.round(share * 100) }),
)

export const historicalTeamsHelpSquad = def('in a squad on that team at the end of the round, or when they left')

export const historicalTeamsHelpCombat = def(
	'took part in combat: killed, wounded or was wounded by another player, or destroyed a vehicle, deployable or FOB radio',
)

export const historicalTeamsHelpFlagged = def(
	'Players the chart leaves out are dimmed and carry a warning icon. Hover the icon to see why. Counted only hides them.',
)

export const unassignedSquad = def('Unassigned')

export const teamPlayerCount = def('{count, plural, one {# player} other {# players}}', (count: number) => ({ count }))

export const scorelineHint = def('Kills / Wounds / Deaths')

export const squadScoreHint = def('Kills / Wounds / Deaths of the squad, K/D {kd}', (kd: string) => ({ kd }))

export const historicalSortButton = def('Sort')

export const historicalSortName = def('Name')

export const historicalSortTime = def('Time on team')

export const countedOnly = def('Counted only')

export const countedOnlyHint = def(
	'Hide the players the team breakdown does not count: too little time on their team, time split too evenly between teams, no squad at the end of the round, or no kills, deaths or wounds',
)

export const noHistoricalPlayersMatch = def('No players match')

export const timeOnTeam = def('{time} on this team', (time: string) => ({ time }))

export const alsoOnOtherTeam = def('Also played {time} on the other team', (time: string) => ({ time }))

export const notInBreakdown = def('Not counted in the team breakdown:')

export const exclusionReasonLabels: Record<TA.ExclusionReason, TString> = {
	'low-team-time': t('too little time on their team'),
	'split-team-time': t('time split too evenly between teams'),
	'no-squad': t('not in a squad on their team at the end of the round, or when they left'),
	'no-combat': t('no kills, deaths or wounds'),
}

export const playersOnline = def('Players online')

export const playersInQueue = def('Players in queue')

export const serverTickRate = def('Server tick rate')

// -------- the chat boxes --------

export const notifyAdmins = def('Notify admins')

export const notifyAdminsHint = def('Warn every online admin that this warn was sent')

export const prefixNameHint = def('Prefix the message with your username')

export const warnAdminsChannel = def('Admins')

export const broadcastChannel = def('Broadcast')

export const simpleVoteChannel = def('Simple Vote')

export const simpleVoteInternal = def('Internal')

export const simpleVoteInternalHint = def('Only the admins in game vote, in admin chat')

export const simpleVoteDurationHint = def('How long the vote runs')

export const simpleVoteDefaultDuration = def('Default ({duration})', (duration: string) => ({ duration }))

export const warnSelectedChannel = def('Selected{any, select, yes { ({count})} other {}}', (count: number) => ({
	count,
	any: count > 0 ? 'yes' : 'no',
}))

export const sendHint = def('Send (Enter)')

export const sendWarningHint = def('Send warning (Enter)')

export const missingPermission = def('Missing permission')

export const warnAdminsPlaceholder = def('Warn all online admins…')

export const broadcastPlaceholder = def('Broadcast to the server…')

export const simpleVotePlaceholder = def('Vote choices, separated by commas')

export const nobodySelectedPlaceholder = def('No players selected in the teams panel')

export const warnSelectedPlaceholder = def(
	'Warn {count, plural, one {# selected player} other {# selected players}}…',
	(count: number) => ({ count }),
)

export const noOneToWarnPlaceholder = def('No one to warn')

export const warnPlaceholder = def('Warn…')

export const selectedOnly = def('Selected Only')

// -------- the activity feed's event lines --------
//
// Each event type is one message taking the nodes the feed renders inline (a player, a squad, a team, a layer).
// The whole sentence lives here with its slots named, which is what a locale needs: word order, the connectives
// and the punctuation are all the message's, and only what the slots look like belongs to the caller.

export const chatChannelBroadcast = def('(broadcast)')

export const chatChannelBroadcastHint = def('admin broadcast message')

export const chatChannelAll = def('(all)')

export const chatChannelAllHint = def('this message was sent in all chat')

export const chatChannelAdmin = def('(admin)')

export const chatChannelAdminHint = def('this message was sent in admin chat')

export const broadcastFromRcon = def('RCON')

export const broadcastFromUnknown = def('unknown')

export const playerConnected = def((player: Rendered, team?: Rendered) =>
	rt('{player} connected{hasTeam, select, yes {, assigned to {team}} other {}}', {
		player,
		team,
		hasTeam: team !== undefined ? 'yes' : 'no',
	}),
)

export const playerDisconnected = def((player: Rendered) => rt('{player} disconnected', { player }))

export const enteredAdminCamera = def((player: Rendered) => rt('{player} entered admin camera', { player }))

export const exitedAdminCamera = def((player: Rendered) => rt('{player} exited admin camera', { player }))

// the reason is styled down by the caller; the separator that introduces it is part of the sentence
export const playerKicked = def((player: Rendered, reason?: Rendered) =>
	rt('{player} was kicked{hasReason, select, yes { - {reason}} other {}}', {
		player,
		reason,
		hasReason: reason !== undefined ? 'yes' : 'no',
	}),
)

export const squadCreated = def((creator: Rendered, squad: Rendered, team: Rendered) =>
	rt('{creator} created {squad} on {team}', { creator, squad, team }),
)

// the squad was learned of from a teams poll, and its creator left before SLM recorded them
export const squadCreatedByUnknown = def((squad: Rendered, team: Rendered) => rt('{squad} was created on {team}', { squad, team }))

export const playerBanned = def((player: Rendered, interval: string) =>
	rt('{player} was banned reason: "{interval}"', { player, interval }),
)

export const playerWarned = def((player: Rendered, reason: string) => rt('{player} was warned: "{reason}"', { player, reason }))

export const playersWarned = def((players: Rendered, reason: string) => rt('{players} were warned: "{reason}"', { players, reason }))

export const playerCountWarned = def((count: number, reason: string) =>
	rt('{count, plural, one {# player} other {# players}} were warned: "{reason}"', { count, reason }),
)

export const playerChangedTeam = def((player: Rendered, team: Rendered) => rt('{player} changed to {team}', { player, team }))

export const playerLeftSquad = def((player: Rendered, squad: Rendered, wasLeader: boolean) =>
	rt('{player} left {squad}{wasLeader, select, yes { (was leader)} other {}}', { player, squad, wasLeader: wasLeader ? 'yes' : 'no' }),
)

export const playerJoinedSquad = def((player: Rendered, squad: Rendered) => rt('{player} joined {squad}', { player, squad }))

export const playerPromotedToLeader = def((player: Rendered) => rt('{player} promoted to squad leader', { player }))

export const playerPromotedToCommander = def((player: Rendered) => rt('{player} became commander', { player }))

export const flagCaptured = def((team: Rendered, flag: Rendered) => rt('{team} captured {flag}', { team, flag }))

export const flagCaptureInferred = def((team: Rendered, opponent: Rendered, fromOpponent: boolean) =>
	rt('{team} captured {fromOpponent, select, yes {a flag {opponent} held} other {a neutral flag}}', {
		team,
		opponent,
		fromOpponent: fromOpponent ? 'yes' : 'no',
	}),
)

export const fobRadioLostInferred = def((team: Rendered) => rt('{team} lost a FOB radio', { team }))

export const flagNeutralized = def((team: Rendered, flag: Rendered, previousTeam: Rendered) =>
	rt('{team} neutralized {flag}, which {previousTeam} held', { team, flag, previousTeam }),
)

export const squadWasDisbanded = def((squad: Rendered) => rt('{squad} was disbanded', { squad }))

export const squadLockChanged = def((squad: Rendered, locked: boolean) =>
	rt('{squad} {locked, select, yes {locked} other {unlocked}}', { squad, locked: locked ? 'yes' : 'no' }),
)

// the new name is emphasised, which is part of the sentence; the feed styles `strong` itself
export const squadRenamed = def((squad: Rendered, newName: string) =>
	rt('{squad} renamed to <strong>"{newName}"</strong>', { squad, newName }),
)

export const playerSuicide = def((victim: Rendered, wounded: boolean, weapon?: Rendered) =>
	rt('{victim} {wounded, select, yes {wounded themselves} other {killed themselves}}{weapon}', {
		victim,
		wounded: wounded ? 'yes' : 'no',
		weapon,
	}),
)

export const playerTeamkilled = def((victim: Rendered, attacker: Rendered, weapon?: Rendered) =>
	rt('{victim} teamkilled by {attacker}{weapon}', { victim, attacker, weapon }),
)

export const playerDowned = def((victim: Rendered, wounded: boolean, attacker: Rendered, weapon?: Rendered) =>
	rt('{victim} {wounded, select, yes {wounded by} other {killed by}} {attacker}{weapon}', {
		victim,
		wounded: wounded ? 'yes' : 'no',
		attacker,
		weapon,
	}),
)

// the server log named no attacker, or the attacker had left
export const playerHarmedByUnknown = def((victim: Rendered, wounded: boolean, weapon?: Rendered) =>
	rt('{victim} {wounded, select, yes {was wounded} other {was killed}}{weapon}', {
		victim,
		wounded: wounded ? 'yes' : 'no',
		weapon,
	}),
)

export const playerDiedOfWoundsByUnknown = def((victim: Rendered) => rt('{victim} died of wounds', { victim }))

export const playerDiedOfWounds = def((victim: Rendered, variant: 'normal' | 'suicide' | 'teamkill', attacker: Rendered) =>
	rt(
		'{victim} {variant, select, suicide {died after wounding themselves} teamkill {died after being teamkilled by {attacker}} other {died after being wounded by {attacker}}}',
		{ victim, variant, attacker },
	),
)

export const playerRevived = def((reviver: Rendered, revived: Rendered) => rt('{reviver} revived {revived}', { reviver, revived }))

export const diedOfWoundsTip = def('Bled out, or gave up while wounded. The server log does not record which.')

export const withWeapon = def(' with {weapon}', (weapon: string) => ({ weapon }))

// -------- vehicles and deployables --------

type DestroyedCause = 'weapon' | 'fire' | 'ammo' | 'collision'

export const targetDestroyedBy = def((target: Rendered, attacker: Rendered, teammate: boolean, weapon?: Rendered) =>
	rt('{target} destroyed by {teammate, select, yes {teammate } other {}}{attacker}{weapon}', {
		target,
		attacker,
		teammate: teammate ? 'yes' : 'no',
		weapon,
	}),
)

// the attacker was aboard: a crash, most of the time
export const targetDestroyedByCrew = def((target: Rendered, attacker: Rendered, cause: DestroyedCause) =>
	rt('{target} {cause, select, collision {crashed by} other {destroyed by its own crew,}} {attacker}', { target, attacker, cause }),
)

export const targetDestroyedUnattributed = def((target: Rendered, cause: DestroyedCause) =>
	rt('{target} {cause, select, fire {burned out} ammo {cooked off} collision {crashed} other {destroyed}}', { target, cause }),
)

export const destroyedCrew = def((crew: Rendered) => rt(' · crew: {crew}', { crew }))

export const destroyedCrewCount = def(' · crew of {count}', (count: number) => ({ count }))

export const vehicleHit = def((attacker: Rendered, vehicle: Rendered, damage: number, weapon?: Rendered) =>
	rt('{attacker} hit {vehicle} for {damage}{weapon}', { attacker, vehicle, damage, weapon }),
)

// -------- bursts: one player's run of alike events, shown as one entry --------

export const playersHarmed = def((attacker: Rendered, died: boolean, teamkill: boolean, count: number, weapon?: Rendered) =>
	rt(
		'{attacker} {died, select, yes {killed} other {wounded}} {count, plural, one {# player} other {# players}}{teamkill, select, yes { of their own team} other {}}{weapon}',
		{ attacker, died: died ? 'yes' : 'no', teamkill: teamkill ? 'yes' : 'no', count, weapon },
	),
)

// the target is a vehicle or a FOB radio
export const targetHitRepeatedly = def((attacker: Rendered, target: Rendered, count: number, damage: number, weapon?: Rendered) =>
	rt('{attacker} hit {target} {count} times for {damage}{weapon}', { attacker, target, count, damage, weapon }),
)

export const targetsDestroyed = def((attacker: Rendered, vehicles: boolean, count: number, teamkill: boolean, weapon?: Rendered) =>
	rt(
		'{attacker} destroyed {vehicles, select, yes {{count, plural, one {# vehicle} other {# vehicles}}} other {{count, plural, one {# deployable} other {# deployables}}}}{teamkill, select, yes { of their own team} other {}}{weapon}',
		{ attacker, vehicles: vehicles ? 'yes' : 'no', count, teamkill: teamkill ? 'yes' : 'no', weapon },
	),
)

// `moved` is to another seat of the same vehicle
export const vehicleChanged = def((player: Rendered, kind: 'entered' | 'exited' | 'moved', vehicle: Rendered, seat?: Rendered) =>
	rt(
		'{kind, select, entered {{player} got into {vehicle}, {seat}} exited {{player} got out of {vehicle}} other {{player} moved to {seat} of {vehicle}}}',
		{ player, kind, vehicle, seat },
	),
)

export const vehicleSeat = def('seat {seat}', (seat: number) => ({ seat }))

export const fobRadio = def('FOB radio')

// `bottomedOut` is the radio reaching the minimum health a radio is ever logged at
export const radioDamagedBy = def((radio: Rendered, bottomedOut: boolean, attacker: Rendered, teammate: boolean, weapon?: Rendered) =>
	rt(
		'{radio} {bottomedOut, select, yes {taken down to minimum health} other {under attack}} by {teammate, select, yes {teammate } other {}}{attacker}{weapon}',
		{ radio, bottomedOut: bottomedOut ? 'yes' : 'no', attacker, teammate: teammate ? 'yes' : 'no', weapon },
	),
)

export const radioDamagedUnattributed = def((radio: Rendered, bottomedOut: boolean) =>
	rt('{radio} {bottomedOut, select, yes {taken down to minimum health} other {under attack}}', {
		radio,
		bottomedOut: bottomedOut ? 'yes' : 'no',
	}),
)

// -------- match boundaries --------

export const newGameStarted = def('New game started')

export const newGameOnAppStart = def('New game detected on Application Start')

export const newGameOnRconReconnect = def('New game detected on RCON Reconnect')

export const currentMatch = def('Current Match')

// heads a match's events in a queue item's history
export const matchHeading = def((id: number, layer: Rendered, day: string) => rt('Match {id} · {layer} · {day}', { id, layer, day }))

// `{label} ({which}): {layer}` -- which is either "Current Match" or how many matches back this one is
export const newGameLine = def((label: string, which: Rendered, layer: Rendered) =>
	rt('{label} ({which}): {layer}', { label, which, layer }),
)

// the draw readout is coloured on its own rather than by the container, which the winner line also uses
export const draw = def('Draw')

export const roundEndedDraw = def((layer: Rendered, outcome: Rendered) => rt('Round ended ({layer}) {outcome}', { layer, outcome }))

// the ticket score is emphasised, which is part of the sentence; the feed styles `strong` itself
export const roundEndedWinner = def((layer: Rendered, winner: Rendered, winnerTickets: number, loserTickets: number, loser: Rendered) =>
	rt('Round ended ({layer}) {winner} won <strong>{winnerTickets} to {loserTickets}</strong> against {loser}', {
		layer,
		winner,
		winnerTickets,
		loserTickets,
		loser,
	}),
)

// how the round was ended, when something ended it rather than the tickets running out
export const roundEndAction = def((action: string, source: Rendered, nextLayer?: Rendered) =>
	rt('({action} {source}{nextLayer})', { action, source, nextLayer }),
)

export const roundEndBy = def((who: Rendered) => rt('by {who}', { who }))

export const roundEndVia = def((tool: Rendered) => rt('via {tool}', { tool }))

export const roundEndSwitchingTo = def((layer: Rendered) => rt(', switching to {layer}', { layer }))

export const rconTool = def('RCON')

export const slmTool = def('SLM')

// -------- the layer the server is about to play --------

export const observedNextLayer = def((layer: Rendered) => rt("Server's next layer is {layer}", { layer }))

export const nextLayerSetBy = def((who: Rendered, layer: Rendered) => rt('{who} set the next layer to {layer}', { who, layer }))

export const nextLayerSet = def((layer: Rendered) => rt('Next layer set to {layer}', { layer }))

export const ingameAdmin = def('an in-game admin')

export const anotherRconTool = def('another RCON tool')

// -------- connection and in-game voting --------

export const ingameVoteStarted = def('In-game vote started on the Squad server')

export const ingameVoteChoices = def(' ({choices})', (choices: readonly string[]) => ({ choices: choices.join(', ') }))

export const rconReconnected = def('RCON reconnected')

export const rconFirstConnected = def('Application started, RCON connection established')

export const rconDisconnected = def('RCON disconnected')

export const copyTimestampIso = def('Copy timestamp (ISO 8601)')
export const timestampNoun = def('timestamp')
export const copyLinkToSelection = def('Copy link to selection')
export const copyLinkToRow = def('Copy link to this event')
export const copySelectionAsText = def('Copy selection as text')
export const copyRowAsText = def('Copy event as text')

// the keys a row selection copies with, which take ⌘ and ⌥ in place of Ctrl and Alt on a Mac
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
export const selectionShortcuts = IS_MAC ? { copyText: '⌘+C', copyLink: '⌥+⌘+C' } : { copyText: 'Ctrl+C', copyLink: 'Ctrl+Alt+C' }
export const rowsNoun = def((n: number) => t('{n, plural, one {# event} other {# events}}', { n }))
export const linkOmitsSelectedOnly = def('Selected Only is not included')
