import type * as AINC from '@/models/admin-incidents.models'
import { def, t, type TString } from '@/models/messages.models'

export const kindNames: Record<AINC.IncidentKind, TString> = {
	warn: t('warn'),
	'squad-warn': t('squad warn'),
	message: t('message'),
	kick: t('kick'),
	timeout: t('timeout'),
	kill: t('kill'),
	'remove-from-squad': t('removed from squad'),
	demote: t('demoted'),
}

// why an entry is shown dimmed and left out of the counts
export const uncountedHints: Partial<Record<AINC.IncidentKind, TString>> = {
	'squad-warn': t('A warn to the whole squad. Not counted against the player.'),
	message: t('A warn without a message shorthand. Not counted against the player.'),
}

export const countOf = def('{label} {count}', (label: string, count: number) => ({ label, count }))

export const repeated = def('×{count}', (count: number) => ({ count }))

export const sectionTitle = def('Admin Incidents')

export const summaryTitle = def('Incident totals')

export const ranges = {
	'30d': t('30 days'),
	'90d': t('90 days'),
	all: t('All time'),
} satisfies Record<string, TString>

export const rangeLabel = def('Period')

export const noneInRange = def('No incidents in this period.')

export const timelineTitle = def('Timeline')

export const incidentWindowTitle = def('Admin incident')

export const loadOlder = def('Load older')

export const noMatch = def('Outside a recorded match')

export const searchAllPlayers = def('Search all players for "{reason}"', (reason: string) => ({ reason }))

export const showInActivity = def('Open the activity around this action')

export const showActions = def('Show each action')

export const windowTitle = def('{player}: {incident}', (player: string, incident: string) => ({ player, incident }))

export const activityTitle = def('Activity')

export const activityScope = def('Whose activity')

export const othersFeedHint = def("Filters the other players' events. The player's own events are always shown.")

export const activityScopes = {
	everyone: t('Everyone'),
	player: t('This player'),
} satisfies Record<string, TString>

export const incidentGone = def('This incident can no longer be found.')

export const loadNewer = def('Load newer')

export const openInHistory = def('Open in History')

export const kindFilter = def('Show kind')

export const countAction = def('Counts as an incident')

export const countActionHint = def(
	"A counted action is added to the player's admin incidents: the totals in their details window, /stalk, and the history page's incident counts and filters. Clear this for a routine action, such as kicking an AFK player to make room. The player sees the same message either way, and the action still appears on their incident timeline. An action taken with a message shorthand that does not count is never counted, even with this checked.",
)
