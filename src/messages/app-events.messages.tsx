// see settings.messages.tsx on why a messages module with a react target keeps React in scope
import * as React from 'react'

import { assertNever } from '@/lib/type-guards'
import * as ZodUtils from '@/lib/zod-utils'
import * as I18n from '@/messages/i18n'
import type * as AMS from '@/models/admin-message-shorthands.models'
import * as AppEvents from '@/models/app-events.models'
import type * as CHAT from '@/models/chat.models'
import * as DH from '@/models/display-helpers.models'
import * as LL from '@/models/layer-list.models'
import { def, join, raw, rt, t, type TString } from '@/models/messages.models'
import type * as SM from '@/models/squad.models'

// The audit log, rendered on the settings page. `describeAppEvent` in the models still builds each row's summary
// line itself.

export const auditLog = def('Audit Log')

export const auditLogBlurb = def('Recent actions taken across SLM.')

export const noEvents = def('No events yet.')

// what a row calls the actor when it cannot name them: an SLM user whose account no longer resolves, an in-game
// admin missing from the players table, or the system, which has no name to resolve in the first place
export const unnamedActors: Record<AppEvents.Actor['type'], TString> = {
	'slm-user': t('Admin'),
	'ingame-user': t('An in-game admin'),
	system: t('System'),
	plugin: t('A plugin'),
}

// -------- the activity feed's app-event lines --------
//
// One message per app-event type, each taking the nodes the feed renders inline. The actor is always a node
// because it may be a rendered player display or a resolved SLM user's name.

export const unnamedSlmUser = def('An admin')

export const systemActor = def('SLM')

export const unnamedIngameAdmin = def('An in-game admin')

// "a, b and c" -- the list a feed line names in prose rather than as a column. Intl knows each locale's own
// conjunction and separators, which no ICU pattern could hold for a list of unknown length.
export const joinNames = def((names: readonly string[]) => ({
	text: ({ locale }) => raw(I18n.listFormat(locale).format(names)),
}))

export const squadDisbanded = def(
	(actor: React.ReactNode, squadName: string, teamId: number, reasonLabel: string | undefined, memberCount: number) =>
		rt(
			'{actor} disbanded {squadName} (Team {teamId}){hasReason, select, yes { for {reasonLabel}} other {}}{memberCount, plural, =0 {} one {, # player} other {, # players}}',
			{ actor, squadName, teamId, reasonLabel, hasReason: reasonLabel ? 'yes' : 'no', memberCount },
		),
)

export const squadRenamed = def((actor: React.ReactNode, squadName: string, teamId: number) =>
	rt('{actor} renamed {squadName} (Team {teamId})', { actor, squadName, teamId }),
)

export const commanderDemoted = def((actor: React.ReactNode, target: React.ReactNode, reasonLabel?: string) =>
	rt('{actor} demoted {target}{hasReason, select, yes { for {reasonLabel}} other {}}', {
		actor,
		target,
		reasonLabel,
		hasReason: reasonLabel ? 'yes' : 'no',
	}),
)

export const theCommander = def('the commander')

export const aPlayer = def('a player')

export const fogOfWarToggled = def((actor: React.ReactNode, enabled: boolean) =>
	rt('{actor} turned fog of war {enabled, select, yes {on} other {off}}', { actor, enabled: enabled ? 'yes' : 'no' }),
)

export const rconCommandRun = def((actor: React.ReactNode, command: string, error?: string) =>
	error
		? rt('{actor} ran the rcon command "{command}", which failed: {error}', { actor, command, error })
		: rt('{actor} ran the rcon command "{command}"', { actor, command }),
)

export const broadcastSent = def((actor: React.ReactNode, message: string) => rt('{actor} broadcast "{message}"', { actor, message }))

export const playerTimedOut = def((actor: React.ReactNode, target: React.ReactNode, duration: string, reasonLabel?: string) =>
	rt('{actor} timed out {target} for {duration}{hasReason, select, yes { for {reasonLabel}} other {}}', {
		actor,
		target,
		duration,
		reasonLabel,
		hasReason: reasonLabel ? 'yes' : 'no',
	}),
)

export const timeoutCancelled = def((actor: React.ReactNode, target: React.ReactNode) =>
	rt("{actor} cancelled {target}'s timeout", { actor, target }),
)

export const matchEnded = def((actor: React.ReactNode) => rt('{actor} ended the match', { actor }))

export const voteStarted = def((actor: React.ReactNode, choiceCount: number) =>
	rt('{actor} started a vote ({choiceCount, plural, one {# option} other {# options}})', { actor, choiceCount }),
)

export const simpleVoteStarted = def((actor: React.ReactNode, choices: string[]) =>
	rt('{actor} started a vote: {choices}', { actor, choices: choices.map((c) => `"${c}"`).join(', ') }),
)

// the disclosure under an ended vote that shows what it broadcast to the server
export const voteBroadcastsShown = def('{count, plural, one {Broadcast} other {# broadcasts}}', (count: number) => ({ count }))

export const voteEndedEarly = def((actor: React.ReactNode) => rt('{actor} ended the vote early', { actor }))

export const voteEnded = def('The vote ended')

export const voteWinner = def((layer: React.ReactNode) => rt(': {layer} won', { layer }))

export const voteNoWinner = def(' (no winner)')

export const voteTallyFooter = def(
	'{total, plural, one {# vote} other {# votes}}{hasTurnout, select, yes { · {turnout}% turnout} other {}}',
	(total: number, turnout: number | null) => ({
		total,
		hasTurnout: turnout !== null ? 'yes' : 'no',
		turnout: turnout !== null ? Math.round(turnout) : 0,
	}),
)

export const voteAborted = def((actor: React.ReactNode) => rt('{actor} aborted the vote', { actor }))

// -------- layer requests --------

export const layerRequestsFulfilled = def((count: number, layer: React.ReactNode) =>
	rt('{count, plural, one {A layer request was} other {# layer requests were}} fulfilled by {layer}', { count, layer }),
)

export const layerRequestBy = def((description: string, who: React.ReactNode) =>
	rt('"{description}", requested by {who}', { description, who }),
)

// a requester SLM cannot name: an in-game player who left before the request was fulfilled
export const unnamedRequester = def('a player')

// a generic line for the types the feed has no renderer of its own for; the description comes from the models
// one failing node of a filter that a generation left out
export const skippedFilterProblem = def('"{filter}": {reason}', (filter: string, reason: TString) => ({ filter, reason }))

export const genericLine = def((actor: React.ReactNode, description: string) => rt('{actor} {description}', { actor, description }))

// a plugin's own rendering of one of its events. Same shape as genericLine, but the predicate is a node the
// plugin supplied rather than a string, and the plugin's name is still the prefix.
export const pluginLine = def((actor: React.ReactNode, content: React.ReactNode) => rt('{actor} {content}', { actor, content }))

// -------- SLM_MAP_SET --------

export const nextLayerRestored = def((layer: React.ReactNode) => rt("SLM restored the queue's next layer, set to {layer}", { layer }))

export const nextLayerOverrode = def((who: React.ReactNode, layer: React.ReactNode) =>
	rt('SLM overrode a layer set by {who}, next layer set to {layer}', { who, layer }),
)

// an in-game or external set, folded together with what SLM did about it

export const externalSetQueued = def((who: React.ReactNode, layer: React.ReactNode, ahead?: React.ReactNode) =>
	rt('{who} set the next layer to {layer}, added to the queue{hasAhead, select, yes { ahead of {ahead}} other {}}', {
		who,
		layer,
		ahead,
		hasAhead: ahead !== undefined ? 'yes' : 'no',
	}),
)

export const externalSetQueuedAnonymous = def((layer: React.ReactNode, ahead?: React.ReactNode) =>
	rt('The next layer was set to {layer} outside SLM, added to the queue{hasAhead, select, yes { ahead of {ahead}} other {}}', {
		layer,
		ahead,
		hasAhead: ahead !== undefined ? 'yes' : 'no',
	}),
)

export const externalSetRestored = def((who: React.ReactNode, layer: React.ReactNode, restored: React.ReactNode) =>
	rt('{who} set the next layer to {layer}. SLM restored {restored} as the next layer.', { who, layer, restored }),
)

// -------- the queue --------

export const queueAdvancedOnRoll = def('Queue advanced on map change')

export const queueSyncedTo = def((who: React.ReactNode) => rt('Queue synced to a layer change by {who}', { who }))

export const queueSyncedOutsideSlm = def('Queue synced to a layer change made outside SLM')

export const queueGenerated = def('SLM generated the next layer')

export const queueVoteApplied = def('Vote result applied to the queue')

export const queueSaved = def((actor: React.ReactNode, force: boolean, overrode?: string) =>
	rt('{actor} {force, select, yes {force-saved} other {saved}} the queue{hasOverride, select, yes {, overriding {overrode}} other {}}', {
		actor,
		force: force ? 'yes' : 'no',
		overrode,
		hasOverride: overrode !== undefined ? 'yes' : 'no',
	}),
)

// the net effect of a save, as a parenthetical after the headline
export const queueChangeCounts = def((counts: { added: number; removed: number; edited: number; moved: number }) => {
	const parts = [
		counts.added > 0 ? t('+{added}', { added: counts.added }) : undefined,
		counts.removed > 0 ? t('−{removed}', { removed: counts.removed }) : undefined,
		counts.edited > 0 ? t('{edited} changed', { edited: counts.edited }) : undefined,
		counts.moved > 0 ? t('reordered') : undefined,
	].filter((part) => part !== undefined)
	return parts.length > 0 ? t(' ({parts})', { parts: join(parts, ', ') }) : raw('')
})

// a queue save's headline, its net effect as a parenthetical, and where it left the next layer: "now" where the
// server moved first and SLM followed, "set to" where SLM decided it
export const queueSummary = def((headline: React.ReactNode, counts: string, nextLayer?: { external: boolean; layer: React.ReactNode }) =>
	rt('{headline}{counts}{next, select, now {, next layer now {layer}} set {, next layer set to {layer}} other {}}', {
		headline,
		counts,
		next: nextLayer ? (nextLayer.external ? 'now' : 'set') : 'none',
		layer: nextLayer?.layer,
	}),
)

// the last item of a truncated list of layers
export const queueMore = def('{count} more', (count: number) => ({ count }))

export const queueVoteChoices = def('a vote ({count, plural, one {# choice} other {# choices}}): ', (count: number) => ({ count }))

// -------- an edit session: each op a queue save committed, in order --------

export const sessionAdded = def((who: React.ReactNode, index: number, vote: React.ReactNode, layers: React.ReactNode) =>
	rt('{who} added #{index} {vote}{layers}', { who, index, vote, layers }),
)

export const sessionCloned = def((who: React.ReactNode, index: number, layers: React.ReactNode) =>
	rt('{who} added #{index} {layers}, a copy', { who, index, layers }),
)

export const sessionGenerated = def((index: number, layers: React.ReactNode) => rt('SLM generated #{index} {layers}', { index, layers }))

export const sessionSyncedBy = def((who: React.ReactNode, layers: React.ReactNode) =>
	rt('{who} set the next layer to {layers} in-game, added to the queue at #1', { who, layers }),
)

export const sessionSynced = def((layers: React.ReactNode) =>
	rt('The next layer was set to {layers} outside SLM, added to the queue at #1', { layers }),
)

export const sessionRemoved = def((who: React.ReactNode, vote: React.ReactNode, layers: React.ReactNode) =>
	rt('{who} removed {vote}{layers}', { who, vote, layers }),
)

export const sessionAdvanced = def((layers: React.ReactNode) => rt('{layers} left the queue on map change', { layers }))

export const sessionMoved = def((who: React.ReactNode, layers: React.ReactNode, fromIndex: number, toIndex: number) =>
	rt('{who} moved {layers} from #{fromIndex} to #{toIndex}', { who, layers, fromIndex, toIndex }),
)

export const sessionFactionsSwapped = def((who: React.ReactNode, layers: React.ReactNode) =>
	rt('{who} swapped factions on {layers}', { who, layers }),
)

export const sessionLayerEdited = def((who: React.ReactNode, from: React.ReactNode, to: React.ReactNode) =>
	rt('{who} changed {from} to {to}', { who, from, to }),
)

export const sessionTagAdded = def((who: React.ReactNode, layers: React.ReactNode, tag: string) =>
	rt('{who} tagged {layers} "{tag}"', { who, layers, tag }),
)

export const sessionTagRemoved = def((who: React.ReactNode, layers: React.ReactNode, tag: string) =>
	rt('{who} removed the tag "{tag}" from {layers}', { who, layers, tag }),
)

export const sessionNoteAdded = def((who: React.ReactNode, layers: React.ReactNode, text: string) =>
	rt('{who} added a note to {layers}: "{text}"', { who, layers, text }),
)

export const sessionNoteEdited = def((who: React.ReactNode, layers: React.ReactNode, text: string) =>
	rt('{who} edited a note on {layers}: "{text}"', { who, layers, text }),
)

export const sessionNoteDeleted = def((who: React.ReactNode, layers: React.ReactNode) =>
	rt('{who} deleted a note from {layers}', { who, layers }),
)

export const sessionVoteConfigured = def((who: React.ReactNode, layers: React.ReactNode) =>
	rt('{who} changed the vote settings of {layers}', { who, layers }),
)

export const sessionVoteResult = def((layers: React.ReactNode) => rt('The vote result was applied to {layers}', { layers }))

export const sessionReverted = def((who: React.ReactNode, count: number) =>
	rt('{who} undid {count, plural, one {an edit} other {# edits}}', { who, count }),
)

export const sessionDiscardedBy = def((who: React.ReactNode, count: number) =>
	rt('{who} discarded {count, plural, one {an unsaved edit} other {# unsaved edits}}', { who, count }),
)

export const sessionAbandoned = def(
	'{count, plural, one {An unsaved edit was} other {# unsaved edits were}} discarded after every editor left',
	(count: number) => ({ count }),
)

// marks, in one item's history, the save that made the item the next layer
export const nowNextLayer = def('Next layer')

// the disclosure on a queue save that expands its edit session
export const sessionEditCount = def('{count, plural, one {# edit} other {# edits}}', (count: number) => ({ count }))

// in one item's history, the edits the same save made to the rest of the queue
export const sessionOtherChanges = def(
	'{count, plural, one {# change to another item} other {# changes to other items}}',
	(count: number) => ({
		count,
	}),
)

// -------- teamswaps --------

export const teamswapsExecutedOnRoll = def(
	'Queued teamswaps executed on map change ({playerCount, plural, one {# player} other {# players}})',
	(playerCount: number) => ({ playerCount }),
)

export const teamswapsExecuted = def((actor: React.ReactNode, playerCount: number) =>
	rt('{actor} executed the queued teamswaps ({playerCount, plural, one {# player} other {# players}})', { actor, playerCount }),
)

export const teamswapsDropped = def(
	'{count, plural, one {# queued teamswap dropped, the player} other {# queued teamswaps dropped, those players}} left or changed teams',
	(count: number) => ({ count }),
)

// the team sizes are the ones after the saved swaps, before and after the re-pick, which is the reason it happened
export const teamswapsCounterbalanced = def(
	(
		added: number,
		removed: number,
		teams: { A: React.ReactNode; B: React.ReactNode },
		balance?: { before: { A: number; B: number }; after: { A: number; B: number } },
		// the admin who asked for the re-pick early, when it was not the timer
		actor?: React.ReactNode,
	) => {
		const delta = [added > 0 ? `+${added}` : null, removed > 0 ? `−${removed}` : null].filter(Boolean).join(', ')
		if (!balance) {
			return actor
				? rt('{actor} had counterbalance re-pick the queued teamswaps ({delta}) after players joined, left or switched teams', {
						actor,
						delta,
					})
				: rt('Counterbalance re-picked the queued teamswaps ({delta}) after players joined, left or switched teams', { delta })
		}
		const sizes = {
			delta,
			teamA: teams.A,
			teamB: teams.B,
			beforeA: balance.before.A,
			afterA: balance.after.A,
			beforeB: balance.before.B,
			afterB: balance.after.B,
		}
		return actor
			? rt(
					'{actor} had counterbalance re-pick the queued teamswaps ({delta}) after players joined, left or switched teams. Teams after the swaps: {teamA} {beforeA} to {afterA}, {teamB} {beforeB} to {afterB}',
					{ actor, ...sizes },
				)
			: rt(
					'Counterbalance re-picked the queued teamswaps ({delta}) after players joined, left or switched teams. Teams after the swaps: {teamA} {beforeA} to {afterA}, {teamB} {beforeB} to {afterB}',
					sizes,
				)
	},
)

export const teamswapsCleared = def((actor: React.ReactNode) => rt('{actor} cleared the queued teamswaps', { actor }))

export const teamswapsUpdated = def((actor: React.ReactNode, added: number, removed: number, queued: number) =>
	rt('{actor} updated the queued teamswaps ({delta}), {queued} queued for next map', {
		actor,
		delta: [added > 0 ? `+${added}` : null, removed > 0 ? `−${removed}` : null].filter(Boolean).join(', '),
		queued,
	}),
)

export const teamswapLine = def((player: React.ReactNode, team: React.ReactNode, queuedBy?: string) =>
	rt('{player} to {team}{hasQueuedBy, select, yes { (queued by {queuedBy})} other {}}', {
		player,
		team,
		queuedBy,
		hasQueuedBy: queuedBy !== undefined ? 'yes' : 'no',
	}),
)

// -------- warns --------

export const warnChannel = def((actor: React.ReactNode, warnee: React.ReactNode) => rt('({actor} warned {warnee})', { actor, warnee }))

export const warnChannelHint = def('who sent this warning and who received it')

export const allAdmins = def('all admins')

// How a warn's targets are named when they are not listed individually. A plain function rather than a message:
// a bare list of players has no descriptor at all, and a target that can return nothing is not a message (see
// the teamswap rejection lookup).
export function warnTargetDescriptor(summary: CHAT.WarnSummary): string | null {
	switch (summary.type) {
		case 'everyone':
			return 'the entire server'
		case 'all-admins':
			return 'all admins'
		case 'teams':
			return summary.teamIds.length === 2 ? 'both teams' : `everyone on Team ${summary.teamIds[0]}`
		case 'squads': {
			const names = summary.squads.map((s) => s.squadName).join(', ')
			if (summary.otherPlayerCount > 0) {
				return `${names} and ${summary.otherPlayerCount} other ${summary.otherPlayerCount === 1 ? 'player' : 'players'}`
			}
			return names
		}
		case 'players':
			return null
	}
}

export const warnPlayerCount = def('{count, plural, one {# player} other {# players}}', (count: number) => ({ count }))

// a grouping plus the count it covers, where naming the group alone would hide how many it reached
export const warnDescriptorWithCount = def('{descriptor} ({players})', (descriptor: string, players: string) => ({
	descriptor,
	players,
}))

// -------- the shared "{actor} {verb} {targets}{suffix}" entries --------

export const removedFromSquadSuffix = def(
	' from their squad{hasReason, select, yes { for {reasonLabel}} other {}}',
	(reasonLabel?: string) => ({ reasonLabel, hasReason: reasonLabel ? 'yes' : 'no' }),
)

export const forReasonSuffix = def(' for {reasonLabel}', (reasonLabel: string) => ({ reasonLabel }))

export const killReasonSuffix = def(': "{reason}"', (reason: string) => ({ reason }))

export const swappedTeamsSuffix = def(' to the other team')

export const switchRequestFulfilledSuffix = def(' to the other team (switch request)')

export type TargetVerb = 'removed' | 'kicked' | 'killed' | 'swapped'

export const actionOnNamedTargets = def(
	(actor: React.ReactNode, verb: TargetVerb, targets: React.ReactNode, count: number, suffix: React.ReactNode) =>
		rt(
			'{actor} {verb, select, removed {removed} kicked {kicked} killed {killed} other {swapped}} {targets}{many, select, yes { ({count, plural, one {# player} other {# players}})} other {}}{suffix}',
			{
				actor,
				verb,
				targets,
				count,
				many: count > 1 ? 'yes' : 'no',
				suffix,
			},
		),
)

export const actionOnCountedTargets = def((actor: React.ReactNode, verb: TargetVerb, count: number, suffix: React.ReactNode) =>
	rt(
		'{actor} {verb, select, removed {removed} kicked {kicked} killed {killed} other {swapped}} {count, plural, one {a player} other {# players}}{suffix}',
		{
			actor,
			verb,
			count,
			suffix,
		},
	),
)

// ---- the audit log's summary line ----
//
// A short description of the action WITHOUT the actor, which the caller prepends. Read by the audit log on the
// settings page, by the activity feed for the types it has no renderer of its own for, and by the in-game
// warn-all-admins notice, so it stays a plain string rather than a react target.
// `playerName` resolves an eos id for the types that name a player the caller cannot otherwise identify.

const QUEUE_UPDATE_VERBS: Record<AppEvents.QueueUpdateKind, TString> = {
	roll: t('advanced the queue on map change'),
	'external-layer-change': t('synced the queue to an external layer change'),
	generated: t('generated the next layer'),
	'vote-result': t('applied the vote result to the queue'),
	'force-save': t('force-saved the queue'),
	save: t('updated the queue'),
}

// the paths are the point of the entry; the values are in the expanded payload
function describeSettingChanges(scope: string, changes: AppEvents.SettingsUpdated['changes']): string {
	if (!changes || changes.length === 0) return `updated ${scope}`
	const shown = changes
		.slice(0, 3)
		.map((c) => c.path)
		.join(', ')
	const rest = changes.length > 3 ? ` and ${changes.length - 3} more` : ''
	return `updated ${scope}: ${shown}${rest}`
}

// a short human-readable description of the action, WITHOUT the actor (the caller prepends the actor's name).
// used by the audit log; the activity feed has its own richer per-type renderers.
// `playerName` resolves an eos id for the types that name a player the caller can't otherwise identify.
export function describeAppEvent(e: AppEvents.AppEvent, playerName?: (id: SM.PlayerId) => string | undefined): string {
	const players = (n: number) => `${n} ${n === 1 ? 'player' : 'players'}`
	const forReason = (reason: AMS.AppliedReason | undefined) => (reason?.label ? ` for ${reason.label}` : '')
	switch (e.type) {
		case 'SLM_PLAYER_WARNED':
			// preset-reason warns embed the label in the delivered message, so it isn't repeated here
			return `warned ${players(e.targets.length)}: ${e.message}`
		case 'SLM_SQUAD_DISBANDED':
			return `disbanded ${e.squadName} (Team ${e.teamId})${forReason(e.reason)}`
		case 'SLM_PLAYER_REMOVED_FROM_SQUAD':
			return `removed ${players(e.targets.length)} from squad${forReason(e.reason)}`
		case 'SLM_TEAM_CHANGE_FORCED':
			return `swapped ${players(e.targets.length)} to the other team`
		case 'SLM_SWITCH_REQUESTS_FULFILLED':
			return `switched ${players(e.targets.length)} at their request${e.movedConnector ? ', moving a connecting player aside' : ''}`
		case 'SLM_PLAYER_KILLED':
			// preset-reason kills embed the label in the delivered reason, so it isn't repeated here
			return `killed ${players(e.targets.length)}${e.reason ? `: "${e.reason}"` : ''}`
		case 'SLM_SQUAD_RENAMED':
			return `renamed ${e.squadName} (Team ${e.teamId})`
		case 'SLM_COMMANDER_DEMOTED':
			return `demoted a commander${forReason(e.reason)}`
		case 'SLM_FOG_OF_WAR_TOGGLED':
			return `turned fog of war ${e.enabled ? 'on' : 'off'}`
		case 'SLM_RCON_COMMAND_RUN':
			return `ran the rcon command "${e.command}"${e.error ? `, which failed: ${e.error}` : ''}`
		case 'SLM_BROADCAST_SENT':
			// preset broadcasts embed nothing extra; the label is implicit in the configured message
			return `broadcast: "${e.message}"`
		case 'SLM_PLAYER_KICKED':
			if (e.timeout) return `timed out 1 player for ${ZodUtils.formatHumanTime(e.timeout.durationMs)}${forReason(e.reason)}`
			return `kicked ${players(e.targets.length)}${forReason(e.reason)}`
		case 'SLM_TIMEOUT_CANCELLED':
			return `cancelled a player's timeout`
		case 'SLM_MATCH_ENDED':
			return 'ended the match'
		case 'SLM_PLUGIN_EVENT':
			return e.message
		case 'SLM_PLUGIN_DATA_PURGED':
			return `deleted ${e.pluginId}'s leftover data (${e.tables.length} ${e.tables.length === 1 ? 'table' : 'tables'})`
		case 'SLM_SCHEDULED_JOB_SUCCESS':
			return `ran ${e.pluginId}'s scheduled job ${e.jobId}${e.manual ? ' by hand' : ''}`
		case 'SLM_SCHEDULED_JOB_FAILED': {
			const attempts = e.attempt === 1 ? '' : ` after ${e.attempt} attempts`
			return `${e.pluginId}'s scheduled job ${e.jobId} failed${e.manual ? ' when run by hand' : ''}${attempts}: ${e.error}`
		}
		case 'SLM_SCHEDULED_JOB_CANCELLED':
			return `stopped ${e.pluginId}'s running job ${e.jobId}`
		case 'SLM_VOTE_STARTED':
			return e.vote.kind === 'simple'
				? `started a vote: ${e.vote.choices.map((c) => `"${c}"`).join(', ')}`
				: `started a vote (${e.choiceCount} ${e.choiceCount === 1 ? 'option' : 'options'})`
		case 'SLM_VOTE_ENDED': {
			const verb = e.reason === 'ended-early' ? 'ended a vote early' : 'a vote ended'
			const winnerName =
				e.vote.kind === 'simple'
					? e.vote.winner !== null && `"${e.vote.winner}"`
					: e.vote.winnerLayerId && DH.toShortLayerNameFromId(e.vote.winnerLayerId)
			const winner = winnerName ? `, ${winnerName} won` : ''
			const turnout = e.totalVotes !== undefined ? ` (${e.totalVotes} ${e.totalVotes === 1 ? 'vote' : 'votes'})` : ''
			return `${verb}${winner}${turnout}`
		}
		case 'SLM_VOTE_ABORTED':
			return 'aborted a vote'
		case 'SLM_QUEUE_UPDATED': {
			const verb = I18n.ambient.text(QUEUE_UPDATE_VERBS[AppEvents.queueUpdateKind(e)])
			// user-edit / roll saves have a companion SLM_MAP_SET row that states the next layer; external syncs don't
			if (e.trigger !== 'external-layer-change') return verb
			const nextBefore = LL.getNextLayerId(e.prevList)
			const nextAfter = LL.getNextLayerId(e.list)
			return nextAfter !== null && nextAfter !== nextBefore
				? I18n.ambient.text(t('{verb}, next layer now {nextLayer}', { verb, nextLayer: DH.toShortLayerNameFromId(nextAfter) }))
				: verb
		}
		case 'SLM_TEAMSWAPS_UPDATED': {
			const changes = AppEvents.summarizeTeamswapChanges(e)
			const added = changes.filter((c) => c.kind === 'added').length
			const removed = changes.filter((c) => c.kind === 'removed').length
			// the caller prepends the actor, which is 'SLM' when the map roll fired the queue
			if (e.trigger === 'executed' || e.trigger === 'swapped-now') {
				return `executed the queued teamswaps (${players(removed)})`
			}
			if (e.trigger === 'roster-change') return `dropped ${removed} queued teamswap${removed === 1 ? '' : 's'} (roster changed)`
			if (e.trigger === 'counterbalance') {
				const parts = [added > 0 ? `+${added}` : null, removed > 0 ? `−${removed}` : null].filter(Boolean).join(', ')
				const b = e.balance
				const sizes = b ? `, teams after swaps ${b.before.A}v${b.before.B} -> ${b.after.A}v${b.after.B}` : ''
				return `re-picked the counterbalance teamswaps (${parts}) after the roster changed${sizes}`
			}
			if (e.swaps.size === 0) return 'cleared the queued teamswaps'
			const parts = [added > 0 ? `+${added}` : null, removed > 0 ? `−${removed}` : null].filter(Boolean)
			return `updated the queued teamswaps (${parts.join(', ')})`
		}
		case 'SLM_LAYER_REQUEST_ADDED':
			return `requested a layer: "${e.description}"`
		case 'SLM_LAYER_REQUEST_REMOVED': {
			const n = e.itemIds.length
			return `removed ${n} layer request${n === 1 ? '' : 's'} (${e.descriptions.join('; ')})`
		}
		case 'SLM_LAYER_REQUEST_CONSUMED': {
			const n = e.itemIds.length
			return `satisfied ${n} layer request${n === 1 ? '' : 's'} (${e.descriptions.join('; ')}), next layer ${DH.toShortLayerNameFromId(
				e.layerId,
			)}`
		}
		case 'SLM_LAYER_GENERATED_WITHOUT_FILTERS': {
			const names = e.skipped.map((s) => `"${s.filterName ?? s.filterId ?? s.constraintId}"`).join(', ')
			const filters = `${e.skipped.length === 1 ? 'the filter' : 'the filters'} ${names}, which cannot be applied`
			if (e.vote) return `generated a vote (${e.layerIds.map((id) => DH.toShortLayerNameFromId(id)).join(', ')}) without ${filters}`
			return `generated next layer ${DH.toShortLayerNameFromId(e.layerIds[0])} without ${filters}`
		}
		case 'SLM_LAYER_GENERATOR_FAILED': {
			const why = {
				error: 'failed',
				timeout: 'took too long',
				'invalid-result': 'returned an invalid result',
				unavailable: 'is not running',
			}[e.reason]
			return `generated the next queue item itself, because the ${e.pluginId} plugin's generator ${why}${e.detail ? `: ${e.detail}` : ''}`
		}
		case 'SLM_MAP_SET': {
			const layer = DH.toShortLayerNameFromId(e.layerId)
			if (e.reason === 'override') {
				// nothing was witnessed being overridden in the 'unknown' case: the layer was simply already set
				if (!e.overrode || e.overrode.type === 'unknown') return `restored the queue's next layer, set to ${layer}`
				const who =
					e.overrode.type === 'player' ? ` by ${playerName?.(e.overrode.playerId) ?? 'an in-game admin'}` : ' by another RCON tool'
				return `overrode an external layer set${who}, next layer set to ${layer}`
			}
			return `set next layer to ${layer}`
		}
		case 'SLM_SETTINGS_UPDATED':
			return describeSettingChanges(e.serverId ? 'server settings' : 'global settings', e.changes)
		case 'SLM_PLUGIN_SETTINGS_UPDATED':
			return describeSettingChanges(`${e.pluginId}'s plugin settings`, e.changes)
		case 'SLM_SERVER_REGISTRY_CHANGED': {
			const verb = e.action === 'set-default' ? 'set default' : e.action
			return `${verb} server "${e.targetServerName ?? e.targetServerId}"`
		}
		case 'SLM_FILTER_CHANGED': {
			const name = e.filterName ? `"${e.filterName}"` : e.filterId
			const fields = e.action === 'updated' && e.changedFields?.length ? ` (${e.changedFields.join(', ')})` : ''
			return `${e.action} filter ${name}${fields}`
		}
		case 'SLM_FILTER_BROKEN': {
			const name = e.filterName ? `"${e.filterName}"` : e.filterId
			return `filter ${name} can no longer be applied: ${e.errors.map((error) => I18n.ambient.text(error.msg)).join('; ')}`
		}
		case 'SLM_FILTER_CONTRIBUTOR_CHANGED': {
			const name = e.filterName ? `"${e.filterName}"` : e.filterId
			const who = e.contributor?.type === 'role' ? `role ${e.contributor.roleId}` : 'a contributor'
			return e.action === 'added' ? `added ${who} to filter ${name}` : `removed ${who} from filter ${name}`
		}
		case 'SLM_ROTATION_CHANGED': {
			const name = e.rotationName ? `"${e.rotationName}"` : e.rotationId
			if (e.action === 'created' && e.clonedFrom) return `cloned rotation ${e.clonedFrom} as ${name}`
			const fields = e.action === 'updated' && e.changedFields?.length ? ` (${e.changedFields.join(', ')})` : ''
			return `${e.action} rotation ${name}${fields}`
		}
		case 'SLM_ROTATION_CONTRIBUTOR_CHANGED': {
			const name = e.rotationName ? `"${e.rotationName}"` : e.rotationId
			const who = e.contributor?.type === 'role' ? `role ${e.contributor.roleId}` : 'a contributor'
			return e.action === 'added' ? `added ${who} to rotation ${name}` : `removed ${who} from rotation ${name}`
		}
		case 'SLM_USER_ACCOUNT_CHANGED': {
			const count = e.steamIds?.length ?? 0
			const accounts = count > 1 ? `${count} Steam accounts` : 'their Steam account'
			if (e.action === 'steam-linked') return `linked ${accounts}`
			if (e.action === 'steam-unlinked') return `unlinked ${accounts}`
			if (e.action === 'bm-token-set') return 'set their Battlemetrics token'
			if (e.action === 'bm-token-removed') return 'removed their Battlemetrics token'
			if (e.nickname === undefined) return 'updated their nickname'
			return e.nickname === null ? 'cleared their nickname' : `set their nickname to "${e.nickname}"`
		}
		case 'SLM_API_TOKEN_CHANGED': {
			const tokenAction = e.action
			switch (tokenAction) {
				case 'created':
					return `created the access token "${e.name}"`
				case 'access-changed':
					return `changed the access of the token "${e.name}"`
				case 'revoked':
					return `revoked the access token "${e.name}"`
				default:
					return assertNever(tokenAction)
			}
		}
		case 'SLM_OAUTH_GRANT_CHANGED': {
			const grantAction = e.action
			switch (grantAction) {
				case 'authorized':
					return `connected "${e.clientName}" over OAuth`
				case 'access-changed':
					return `changed the access of "${e.clientName}"`
				case 'revoked':
					return `disconnected "${e.clientName}"`
				default:
					return assertNever(grantAction)
			}
		}
		case 'SLM_PLAYER_FLAGS_UPDATED': {
			const describe = (sign: string) => (f: { name: string; reason?: string }) => `${sign}${f.name}${f.reason ? ` (${f.reason})` : ''}`
			const changes = [...e.added.map(describe('+')), ...e.removed.map(describe('−'))].join(', ')
			return `updated Battlemetrics flags for ${playerName?.(e.playerId) ?? `player ${e.playerId}`}${changes ? `: ${changes}` : ''}`
		}
		case 'SLM_PLAYER_NOTE_ADDED':
			return `added a Battlemetrics note for ${playerName?.(e.playerId) ?? `player ${e.playerId}`}: "${e.note}"`
		case 'SLM_APP_STARTED':
			return `SLM started${e.version ? ` (${e.version})` : ''}`
		case 'SLM_APP_RESTARTED':
			return 'restarted SLM'
		case 'SLM_ANNOUNCEMENT_SENT':
			return `announced: "${e.message}"`
		case 'SLM_PERMISSION_DENIED':
			return `was refused ${e.procedure}: ${e.failures.join(', ')}`
		case 'SLM_BACKUP_CREATED': {
			const size = `${(e.sizeBytes / 1024 / 1024).toFixed(1)} MB`
			const upload = e.uploaded === undefined ? '' : e.uploaded ? ', uploaded offsite' : ', offsite upload FAILED'
			const what = e.reason === 'pre-migration' ? 'backed up the database before migrating it' : 'backed up the database'
			return `${what}, to ${e.fileName} (${size})${upload}`
		}
		case 'SLM_MATCH_LAYERS_RECONCILED': {
			const matches = `${e.matchesUpdated} ${e.matchesUpdated === 1 ? 'match' : 'matches'}`
			const remaining = e.unresolvedRemaining > 0 ? `, ${e.unresolvedRemaining} still unrecognised` : ''
			return `recognised the layers of ${matches} after a layer data update${remaining}`
		}
	}
}
