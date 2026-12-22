import { z } from '@/lib/zod'
import * as CHAT from '@/models/chat.models'
import { t } from '@/models/messages.models'
import * as SDoc from '@/models/schema-docs.models'
import * as SM from '@/models/squad.models'

// Which team a historical match's players count for: the team they spent the most time on, replayed from the
// match's event stream. The thresholds below carve marginal players out of the team breakdown chart; carved-out
// players still appear in the full teams view, flagged. Players who never took part in any kill, wound or vehicle or
// deployable destruction are always carved out, and so are players without a squad on their team at the end of the
// round. For a player who left early, the end of the round is the moment they left.
export const SettingsSchema = z.object({
	minTimeOnTeamMinutes: z
		.number()
		.min(0)
		.prefault(10)
		.meta(
			SDoc.of({
				label: t('Minimum Time on Team (minutes)'),
				description: t(
					'Minimum time (minutes) a player must have spent on the team they are attributed to for the team breakdown chart to count them. 0 disables this cutoff.',
				),
			}),
		),
	minTeamTimeShare: z
		.number()
		.min(0.5)
		.max(1)
		.prefault(0.6)
		.meta(
			SDoc.of({
				label: t('Minimum Share of Match Time'),
				description: t(
					'Minimum fraction of a player\'s total team time spent on the team they are attributed to, for players who switched teams mid-match. 0.6 means "at least 60% of their time on that team". 0.5 disables this cutoff.',
				),
			}),
		),
})
export type Settings = z.infer<typeof SettingsSchema>

export const DEFAULT_SETTINGS: Settings = SettingsSchema.parse({})

export type ExclusionReason = 'low-team-time' | 'split-team-time' | 'no-squad' | 'no-combat'

export type PlayerAttribution = {
	playerId: SM.PlayerId
	// the last-seen full player record, carrying the grouping facts (name, admin status, discord roles) as they
	// were during the match
	player: SM.Player
	// tracked time on team 1 / team 2, ms
	teamMs: [number, number]
	// the team the player spent the most time on; null when no team time was tracked at all
	primaryTeamId: SM.TeamId | null
	// primary team time over total team time, in [0.5, 1]; null when no team time was tracked
	share: number | null
	exclusionReasons: ExclusionReason[]
	// counted into the breakdown chart. Equivalent to exclusionReasons being empty.
	eligible: boolean
	// per-match combat scoreline, tallied by the same rules as the live roster's playerStats
	stats: CHAT.PlayerStats
	// the squad the player was in when the round ended, or when they left if they left early
	finalSquad: SM.RecentSquad | null
}

export type MatchAttribution = {
	players: PlayerAttribution[]
}

type Tracked = {
	player: SM.Player
	teamMs: [number, number]
	present: boolean
	openTeam: SM.TeamId | null
	openSince: number
	combatEventCount: number
	stats: CHAT.PlayerStats
	// uniqueId of the squad the player is in now
	squad: number | null
	// the squad held when the player last left the match
	exitSquad: number | null
	// a disconnect is preceded by a PLAYER_LEFT_SQUAD at the same time, which must not count as leaving the squad
	lastLeave: { uniqueId: number; time: number } | null
}

export function computeTeamAttribution(events: readonly CHAT.EventEnriched[], settings: Settings): MatchAttribution {
	const tracked = new Map<SM.PlayerId, Tracked>()
	const squads = new Map<number, SM.RecentSquad>()
	let endTime = 0

	const get = (player: SM.Player): Tracked => {
		const id = SM.PlayerIds.getPlayerId(player.ids)
		let entry = tracked.get(id)
		if (!entry) {
			entry = {
				player,
				teamMs: [0, 0],
				present: false,
				openTeam: null,
				openSince: 0,
				combatEventCount: 0,
				stats: { kills: 0, wounds: 0, deaths: 0, teamkills: 0 },
				squad: null,
				exitSquad: null,
				lastLeave: null,
			}
			tracked.set(id, entry)
		} else {
			entry.player = player
		}
		return entry
	}

	const close = (entry: Tracked, time: number) => {
		if (entry.present && entry.openTeam !== null && time > entry.openSince) {
			entry.teamMs[entry.openTeam - 1] += time - entry.openSince
		}
		entry.openSince = time
	}

	const open = (entry: Tracked, teamId: SM.TeamId | null, time: number) => {
		close(entry, time)
		entry.present = true
		entry.openTeam = teamId
		entry.openSince = time
	}

	const recordSquad = (squad: SM.RecentSquad) => squads.set(squad.uniqueId, SM.toRecentSquad(squad))

	const leaveMatch = (entry: Tracked, time: number) => {
		close(entry, time)
		entry.present = false
		entry.exitSquad = entry.lastLeave?.time === time ? entry.lastLeave.uniqueId : entry.squad
		entry.squad = null
	}

	const applyRoster = (roster: SM.UniqueTeams, time: number) => {
		for (const squad of roster.squads) recordSquad(squad)
		const seen = new Set<SM.PlayerId>()
		for (const player of roster.players) {
			seen.add(SM.PlayerIds.getPlayerId(player.ids))
			const entry = get(player)
			if (!entry.present || entry.openTeam !== player.teamId) open(entry, player.teamId, time)
			const squad =
				player.squadId === null ? undefined : roster.squads.find((s) => s.teamId === player.teamId && s.squadId === player.squadId)
			entry.squad = squad?.uniqueId ?? null
		}
		// the roster is definitive: anyone we thought was present but who is missing from it left while we
		// weren't watching, and their open interval ends here
		for (const [id, entry] of tracked) {
			if (entry.present && !seen.has(id)) leaveMatch(entry, time)
		}
	}

	for (const event of CHAT.serverEventsInOrder(events)) {
		if (event.time > endTime) endTime = event.time
		switch (event.type) {
			case 'RESET': {
				applyRoster(event.state, event.time)
				break
			}
			case 'NEW_GAME': {
				if (event.state) applyRoster(event.state, event.time)
				break
			}
			case 'PLAYER_CONNECTED':
			case 'PLAYER_RECONCILED': {
				open(get(event.player), event.player.teamId, event.time)
				break
			}
			case 'PLAYER_DISCONNECTED': {
				leaveMatch(get(event.player), event.time)
				break
			}
			case 'PLAYER_CHANGED_TEAM': {
				const entry = get(event.player)
				open(entry, event.newTeamId, event.time)
				entry.squad = null
				break
			}
			case 'SQUAD_CREATED': {
				recordSquad(event.squad)
				// a creator who has left is off the roster, with no team. A synthesized or resync creation carries no
				// membership: the join and promote events that follow establish it
				if (event.synthesized || event.resync) break
				if (event.creator && event.creator.teamId !== null) get(event.creator).squad = event.squad.uniqueId
				break
			}
			case 'PLAYER_JOINED_SQUAD': {
				recordSquad(event.squad)
				get(event.player).squad = event.squad.uniqueId
				break
			}
			case 'PLAYER_LEFT_SQUAD': {
				const entry = get(event.player)
				if (entry.squad === event.squad.uniqueId) entry.squad = null
				entry.lastLeave = { uniqueId: event.squad.uniqueId, time: event.time }
				break
			}
			case 'PLAYER_DIED':
			case 'PLAYER_WOUNDED': {
				// combat participation, on either end of it. Tracked without opening a presence interval: a combat
				// event is evidence the player existed, not of when they arrived or left. Scoreline rules match the
				// live roster's (see interpolateEvent): deaths always land, kills only for normal kills, teamkills
				// tallied separately, wounds credited to the attacker on a normal wound.
				const victim = get(event.victim)
				victim.combatEventCount++
				if (event.type === 'PLAYER_DIED') victim.stats.deaths++
				if (event.attacker && event.variant !== 'suicide') {
					const attacker = get(event.attacker)
					attacker.combatEventCount++
					if (event.type === 'PLAYER_DIED') {
						if (event.variant === 'normal') attacker.stats.kills++
						else attacker.stats.teamkills++
					} else if (event.variant === 'normal') {
						attacker.stats.wounds++
					}
				}
				break
			}
			case 'VEHICLE_DESTROYED':
			case 'DEPLOYABLE_DESTROYED':
			case 'FOB_RADIO_DAMAGED': {
				if (event.attacker) get(event.attacker).combatEventCount++
				break
			}
			default:
				break
		}
	}

	const minTimeMs = settings.minTimeOnTeamMinutes * 60_000
	const players: PlayerAttribution[] = []
	for (const [playerId, entry] of tracked) {
		close(entry, endTime)
		const [t1, t2] = entry.teamMs
		const total = t1 + t2
		let primaryTeamId: SM.TeamId | null
		if (total === 0) primaryTeamId = null
		else if (t1 !== t2) primaryTeamId = t1 > t2 ? 1 : 2
		else primaryTeamId = entry.openTeam ?? entry.player.teamId ?? 1
		const primaryMs = primaryTeamId === null ? 0 : entry.teamMs[primaryTeamId - 1]
		const share = total === 0 ? null : primaryMs / total

		const exclusionReasons: ExclusionReason[] = []
		// a player with no tracked team time can never be attributed, whatever the threshold
		if (total === 0 || primaryMs < minTimeMs) exclusionReasons.push('low-team-time')
		if (share !== null && share < settings.minTeamTimeShare) exclusionReasons.push('split-team-time')
		const finalSquadId = entry.present ? entry.squad : entry.exitSquad
		const finalSquad = finalSquadId === null ? null : (squads.get(finalSquadId) ?? null)
		if (!finalSquad || finalSquad.teamId !== primaryTeamId) exclusionReasons.push('no-squad')
		if (entry.combatEventCount === 0) exclusionReasons.push('no-combat')

		players.push({
			playerId,
			player: entry.player,
			teamMs: entry.teamMs,
			primaryTeamId,
			share,
			exclusionReasons,
			eligible: exclusionReasons.length === 0,
			stats: entry.stats,
			finalSquad,
		})
	}

	return { players }
}
