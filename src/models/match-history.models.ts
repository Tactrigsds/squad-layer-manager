import type { Mutex } from 'async-mutex'
import superjson from 'superjson'

import type * as SchemaModels from '$root/drizzle/schema.models'
import * as CD from '@/lib/ctx-def'
import * as Obj from '@/lib/object-utils'
import type * as Rx from '@/lib/rxjs'
import type { Parts } from '@/lib/types'
import { z } from '@/lib/zod'
import type * as CHAT from '@/models/chat.models'
import * as CS from '@/models/context-shared.models'
import type * as LL from '@/models/layer-list.models'
import type * as SM from '@/models/squad.models'
import * as USR from '@/models/users.models'

import { assertNever, isNullOrUndef } from '../lib/type-guards'
import * as L from './layer.models'

export type NewMatchHistory = Omit<SchemaModels.NewMatchHistory, 'ordinal'>

/** How many matches the in-memory window getRecentMatches reads from holds. */
export const MAX_RECENT_MATCHES = 100

type MatchDetailsCommon = {
	layerSource: LL.Source
	ordinal: number
	// parsed layerId may be from NewMatchHistory.rawLayerCommandText if the layerId is not known
	layerId: L.LayerId
	serverId: string
	rawLayerCommandText?: string
	lqItemId?: string
	historyEntryId: number
	startTime?: Date
	isCurrentMatch: boolean
	createdAt: Date | null
	// Tallied from the match's feed once, server-side, and stored on the row. Absent while the match is still the
	// current one, and on a match the backfill has not reached yet.
	combatStats?: MatchCombatStats
}

// Details about current match besides the layer
export type MatchDetails =
	| ({
			status: 'in-progress'
	  } & MatchDetailsCommon)
	| ({
			status: 'post-game'
			endTime: Date | 'unknown'
			outcome: MatchOutcome
	  } & MatchDetailsCommon)

export const MatchOutcomeSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('team1'), team1Tickets: z.number(), team2Tickets: z.number() }),
	z.object({ type: z.literal('team2'), team1Tickets: z.number(), team2Tickets: z.number() }),
	z.object({ type: z.literal('draw') }),
	z.object({ type: z.literal('unknown') }),
])
export type MatchOutcome = z.infer<typeof MatchOutcomeSchema>
export type NormalizedMatchOutcome =
	| {
			type: NormedTeamProp
			teamATickets: number
			teamBTickets: number
	  }
	| {
			type: 'draw'
	  }
	| {
			type: 'unknown'
	  }

export type PostGameMatchDetails = Extract<MatchDetails, { status: 'post-game' }>

/**
 * One team's scoreline over a match: what it dealt, and what it lost. `deaths` is not the other team's `kills` --
 * a teamkill or a suicide is a death nobody is credited with.
 */
export type TeamCombatStats = { kills: number; wounds: number; deaths: number }
export type MatchCombatStats = { team1: TeamCombatStats; team2: TeamCombatStats }

/** The scoreline as it sits on a match row: six columns, so the history query engine can filter and order on it. */
export type CombatStatsColumns = {
	team1Kills: number | null
	team1Wounds: number | null
	team1Deaths: number | null
	team2Kills: number | null
	team2Wounds: number | null
	team2Deaths: number | null
}

export function combatStatsToColumns(stats: MatchCombatStats | undefined): CombatStatsColumns {
	if (!stats) {
		return { team1Kills: null, team1Wounds: null, team1Deaths: null, team2Kills: null, team2Wounds: null, team2Deaths: null }
	}
	return {
		team1Kills: stats.team1.kills,
		team1Wounds: stats.team1.wounds,
		team1Deaths: stats.team1.deaths,
		team2Kills: stats.team2.kills,
		team2Wounds: stats.team2.wounds,
		team2Deaths: stats.team2.deaths,
	}
}

/** The scoreline back off a row, or undefined for a match that has none. The six are written as a set, so one says. */
export function combatStatsFromColumns(row: CombatStatsColumns): MatchCombatStats | undefined {
	if (row.team1Kills === null) return undefined
	return {
		team1: { kills: row.team1Kills, wounds: row.team1Wounds ?? 0, deaths: row.team1Deaths ?? 0 },
		team2: { kills: row.team2Kills ?? 0, wounds: row.team2Wounds ?? 0, deaths: row.team2Deaths ?? 0 },
	}
}

/**
 * Tally a match's scoreline from its feed. Costs a walk of every event the match produced, which is why a finished
 * match's tally is computed once on the server and stored (see backfillCombatStats) rather than per reader.
 *
 * `matchId` scopes the walk to one match, for a list of events spanning several. A replayed match's events are
 * already its own. The live match is tallied an event at a time instead, as it plays (see CHAT.ChatState.combatTally).
 */
export function tallyCombatStats(events: Iterable<CHAT.EventEnriched>, matchId?: number): MatchCombatStats {
	const kills = [0, 0]
	const wounds = [0, 0]
	const deaths = [0, 0]
	for (const event of events) {
		if (matchId !== undefined && event.matchId !== matchId) continue
		const credit = combatCredit(event)
		if (!credit) continue
		if (credit.deathTo !== -1) deaths[credit.deathTo]++
		if (credit.creditTo === -1) continue
		if (event.type === 'PLAYER_DIED') kills[credit.creditTo]++
		else wounds[credit.creditTo]++
	}
	const team = (idx: number): TeamCombatStats => ({ kills: kills[idx], wounds: wounds[idx], deaths: deaths[idx] })
	return { team1: team(0), team2: team(1) }
}

export const EMPTY_COMBAT_STATS: MatchCombatStats = {
	team1: { kills: 0, wounds: 0, deaths: 0 },
	team2: { kills: 0, wounds: 0, deaths: 0 },
}

/** The scoreline with one more event counted: `stats` itself when the event counts for neither team. */
export function addCombatEvent(stats: MatchCombatStats, event: CHAT.EventEnriched): MatchCombatStats {
	const credit = combatCredit(event)
	if (!credit) return stats
	const teams = [{ ...stats.team1 }, { ...stats.team2 }]
	if (credit.deathTo !== -1) teams[credit.deathTo].deaths++
	if (credit.creditTo !== -1) {
		if (event.type === 'PLAYER_DIED') teams[credit.creditTo].kills++
		else teams[credit.creditTo].wounds++
	}
	return { team1: teams[0], team2: teams[1] }
}

// the team index (0 or 1) a combat event's death and its kill or wound count towards, -1 for neither; null when the
// event counts for nothing at all
export function combatCredit(event: CHAT.EventEnriched): { deathTo: number; creditTo: number } | null {
	if (event.type !== 'PLAYER_DIED' && event.type !== 'PLAYER_WOUNDED') return null
	// unknown team ids fall outside 0..1 and so count towards neither side
	const victimIdx = (event.victim.teamId ?? 0) - 1
	const attackerIdx = (event.attacker?.teamId ?? 0) - 1
	const deathTo = event.type === 'PLAYER_DIED' && (victimIdx === 0 || victimIdx === 1) ? victimIdx : -1
	// teamkills and suicides are still deaths, but they are not the attacking team's doing
	const creditTo = event.variant === 'normal' && (attackerIdx === 0 || attackerIdx === 1) ? attackerIdx : -1
	if (deathTo === -1 && creditTo === -1) return null
	return { deathTo, creditTo }
}

/** Whether a match recorded any combat at all. One SLM saw nothing of has a stored tally like any other, all zeros. */
export function hasCombat(stats: MatchCombatStats) {
	return stats.team1.kills > 0 || stats.team2.kills > 0 || stats.team1.deaths > 0 || stats.team2.deaths > 0
}

export type PublicMatchHistoryState = {
	recentMatches: MatchDetails[]
}

// What a watcher of the match history receives: the whole window once, then only the entries that changed since
// the last thing it was sent, along with the ordinal range the window now covers. A roll touches two or three
// entries of a hundred, and it fans out to every watcher several times.
export type PublicMatchHistoryUpdate =
	| { code: 'state'; recentMatches: MatchDetails[] }
	| { code: 'patch'; upserts: MatchDetails[]; firstOrdinal: number | null; lastOrdinal: number | null }

export function diffRecentMatches(prev: MatchDetails[], next: MatchDetails[]): PublicMatchHistoryUpdate & { code: 'patch' } {
	const prevByOrdinal = new Map(prev.map((match) => [match.ordinal, match]))
	const upserts: MatchDetails[] = []
	for (const match of next) {
		const before = prevByOrdinal.get(match.ordinal)
		if (before !== match && !Obj.deepEqual(before, match)) upserts.push(match)
	}
	return { code: 'patch', upserts, firstOrdinal: next[0]?.ordinal ?? null, lastOrdinal: next.at(-1)?.ordinal ?? null }
}

export function applyRecentMatchesUpdate(prev: MatchDetails[], update: PublicMatchHistoryUpdate): MatchDetails[] {
	switch (update.code) {
		case 'state':
			return update.recentMatches
		case 'patch': {
			const { firstOrdinal, lastOrdinal } = update
			if (firstOrdinal === null || lastOrdinal === null) return []
			const byOrdinal = new Map<number, MatchDetails>()
			for (const match of prev) {
				if (match.ordinal >= firstOrdinal && match.ordinal <= lastOrdinal) byOrdinal.set(match.ordinal, match)
			}
			for (const match of update.upserts) byOrdinal.set(match.ordinal, match)
			return [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal)
		}
		default:
			assertNever(update)
	}
}

export const NormedTeamIdSchema = z.enum(['A', 'B'])
export type NormedTeamId = z.infer<typeof NormedTeamIdSchema>

export const NormedTeamPropSchema = z.enum(['teamA', 'teamB'])
export type NormedTeamProp = z.infer<typeof NormedTeamPropSchema>

export const NormedTeamIdOrPropSchema = z.union([NormedTeamIdSchema, NormedTeamPropSchema])
export type NormedTeamIdOrProp = z.infer<typeof NormedTeamIdOrPropSchema>

/** 'teamA' | 'A' -> 'A'. Neither form says which in-game team that is; see getDenormedTeamId. */
export function toNormedTeamId(team: NormedTeamIdOrProp): NormedTeamId {
	return team.slice(team.length - 1) as NormedTeamId
}
/** 'A' | 'teamA' -> 'teamA'. The property-name form, as stored on layers and settings. */
export function toNormedTeamProp(team: NormedTeamIdOrProp): NormedTeamProp {
	if (team.startsWith('team')) {
		return team as NormedTeamProp
	}
	return `team${team}` as NormedTeamProp
}

/**
 * The team1/team2 <-> A/B mapping for a match `offset` matches after this one, since sides swap every
 * match. Every norm/denorm function below takes this rather than a match, so callers can ask about
 * the next match as easily as the current one. Pass offset 0 for this match.
 */
export function getTeamParityForOffset(matchDetails: Pick<MatchDetails, 'ordinal'>, offset: number) {
	return (matchDetails.ordinal + offset) % 2
}

/** Restates a finished match's outcome in terms of team A and team B. Draws and unknowns pass through. */
export function getTeamNormalizedOutcome(matchDetails: Extract<MatchDetails, { status: 'post-game' }>): NormalizedMatchOutcome {
	if (matchDetails.outcome.type === 'draw' || matchDetails.outcome.type === 'unknown') {
		return matchDetails.outcome
	}
	const teamATickets = matchDetails.ordinal % 2 === 0 ? matchDetails.outcome.team1Tickets : matchDetails.outcome.team2Tickets
	const teamBTickets = matchDetails.ordinal % 2 === 0 ? matchDetails.outcome.team2Tickets : matchDetails.outcome.team1Tickets
	switch (matchDetails.outcome.type) {
		case 'team1':
			return {
				type: matchDetails.ordinal % 2 === 0 ? ('teamA' as const) : ('teamB' as const),
				teamATickets,
				teamBTickets,
			}
		case 'team2':
			return {
				type: matchDetails.ordinal % 2 === 0 ? ('teamB' as const) : ('teamA' as const),
				teamATickets,
				teamBTickets,
			}
		default:
			assertNever(matchDetails.outcome)
	}
}

/** The inverse of getTeamNormalizedOutcome: back to the raw team1/team2 the game reported. */
export function getTeamDenormalizedOutcome(matchDetails: { ordinal: number }, normalizedOutcome: NormalizedMatchOutcome): MatchOutcome {
	if (normalizedOutcome.type === 'draw' || normalizedOutcome.type === 'unknown') {
		return normalizedOutcome
	}

	const [team1Tickets, team2Tickets] =
		matchDetails.ordinal % 2 === 0
			? [normalizedOutcome.teamATickets, normalizedOutcome.teamBTickets]
			: [normalizedOutcome.teamBTickets, normalizedOutcome.teamATickets]

	switch (normalizedOutcome.type) {
		case 'teamA':
			return {
				type: matchDetails.ordinal % 2 === 0 ? ('team1' as const) : ('team2' as const),
				team1Tickets: team1Tickets!,
				team2Tickets: team2Tickets!,
			}
		case 'teamB':
			return {
				type: matchDetails.ordinal % 2 === 0 ? ('team2' as const) : ('team1' as const),
				team1Tickets: team1Tickets!,
				team2Tickets: team2Tickets!,
			}
		default:
			assertNever(normalizedOutcome)
	}
}

export type MatchHistoryPart = {
	matchHistory: Map<number, MatchDetails>
}

/**
 * Converts a match history entry to current match details and validates the data
 */
export function matchHistoryEntryToMatchDetails(entry: SchemaModels.MatchHistory, isCurrentMatch: boolean): MatchDetails {
	let layerSource: LL.Source

	switch (entry.setByType) {
		case 'gameserver':
		case 'unknown':
		case 'ingame-vote':
		case 'generated': {
			layerSource = { type: entry.setByType }
			break
		}

		case 'plugin': {
			if (!entry.setByPluginId) throw new Error("Invalid match history: match setByPluginId is null but type is 'plugin'")
			layerSource = { type: entry.setByType, pluginId: entry.setByPluginId }
			break
		}

		case 'manual': {
			if (!entry.setByUserId) throw new Error("Invalid match history: match setByUserId is null but type is 'manual'")
			layerSource = { type: entry.setByType, userId: entry.setByUserId }
			break
		}

		case 'layer-request': {
			if (!entry.setByRequesters) throw new Error("Invalid match history: match setByRequesters is null but type is 'layer-request'")
			layerSource = {
				type: entry.setByType,
				requesters: USR.GuiOrChatUserIdSchema.array().parse(superjson.parse(entry.setByRequesters)),
			}
			break
		}
		default: {
			assertNever(entry.setByType)
		}
	}
	const shared = {
		layerSource: layerSource,
		layerId: L.readStoredLayerId(entry.layerId),
		rawLayerCommandText: entry.rawLayerCommandText ?? undefined,
		startTime: entry.startTime ?? undefined,
		historyEntryId: entry.id,
		ordinal: entry.ordinal,
		lqItemId: entry.lqItemId ?? undefined,
		serverId: entry.serverId,
		isCurrentMatch,
		createdAt: entry.createdAt,
		combatStats: combatStatsFromColumns(entry),
	} satisfies Partial<MatchDetailsCommon>

	if (!isNullOrUndef(entry.endTime) && isNullOrUndef(entry.outcome)) throw new Error('Match ended without an outcome')
	else if (isNullOrUndef(entry.endTime) && !isNullOrUndef(entry.outcome)) throw new Error('Match not ended but outcome is not null')
	else if (!isNullOrUndef(entry.endTime) && entry.outcome === 'draw') {
		if (!isNullOrUndef(entry.team1Tickets) || !isNullOrUndef(entry.team2Tickets)) {
			throw new Error('Match ended in a draw but tickets were not null')
		}

		return {
			status: 'post-game',
			...shared,
			endTime: entry.endTime,
			outcome: {
				type: 'draw',
			},
		}
	} else if (entry.endTime && entry.outcome !== 'draw') {
		if (isNullOrUndef(entry.team1Tickets) || isNullOrUndef(entry.team2Tickets)) {
			throw new Error('Match ended in a win but tickets were null or empty')
		}

		return {
			status: 'post-game',
			...shared,
			endTime: entry.endTime,
			outcome: {
				type: entry.outcome!,
				team1Tickets: entry.team1Tickets,
				team2Tickets: entry.team2Tickets,
			},
		}
	} else if (isNullOrUndef(entry.endTime) && isNullOrUndef(entry.outcome)) {
		if (!isNullOrUndef(entry.team1Tickets) || !isNullOrUndef(entry.team2Tickets)) {
			throw new Error('Match not ended but tickets were not null')
		}
		if (!isCurrentMatch) {
			return {
				status: 'post-game',
				endTime: 'unknown',
				outcome: { type: 'unknown' },
				...shared,
			}
		}

		return {
			status: 'in-progress',
			...shared,
		}
	}

	throw new Error('Invalid match state: unknown')
}

// The parsed layer parts stored alongside a match, for the layer-config searches that run over history. All
// null for a layer this build's engine can't resolve -- a RAW: id, or one retired from the layer components --
// which is what keeps such a match out of layer-filtered results rather than silently mismatching one.
// reconcileLayerParts fills them in later if a newer engine artifact recognises the id.
export type LayerParts = Pick<
	SchemaModels.MatchHistory,
	'layerMap' | 'layerGamemode' | 'layerVersion' | 'layerTeam1Faction' | 'layerTeam1Unit' | 'layerTeam2Faction' | 'layerTeam2Unit'
>

export const NO_LAYER_PARTS: LayerParts = {
	layerMap: null,
	layerGamemode: null,
	layerVersion: null,
	layerTeam1Faction: null,
	layerTeam1Unit: null,
	layerTeam2Faction: null,
	layerTeam2Unit: null,
}

export function layerParts(layerId: L.LayerId): LayerParts {
	let layer: L.UnvalidatedLayer
	try {
		layer = L.toLayer(layerId)
	} catch {
		// toLayer reaches the layer components, which throw when layer data isn't loaded yet
		return NO_LAYER_PARTS
	}
	if (!layer || !L.isKnownLayer(layer)) return NO_LAYER_PARTS
	return {
		layerMap: layer.Map,
		layerGamemode: layer.Gamemode,
		layerVersion: layer.LayerVersion,
		layerTeam1Faction: layer.Faction_1,
		layerTeam1Unit: layer.Unit_1,
		layerTeam2Faction: layer.Faction_2,
		layerTeam2Unit: layer.Unit_2,
	}
}

function serializeRequesters(source: LL.Source) {
	return source.type === 'layer-request' ? superjson.stringify(source.requesters) : undefined
}

export function matchHistoryEntryFromMatchDetails(matchDetails: MatchDetails): SchemaModels.MatchHistory {
	let layerId = matchDetails.layerId
	if (!L.isKnownLayer(layerId) && matchDetails.rawLayerCommandText) {
		const layer = L.parseRawLayerText(matchDetails.rawLayerCommandText)
		if (layer && L.isKnownLayer(layer)) layerId = layer.id
	}
	const entry: SchemaModels.MatchHistory = {
		id: matchDetails.historyEntryId,
		layerId: L.toLayerText(layerId),
		serverId: matchDetails.serverId,
		rawLayerCommandText: matchDetails.rawLayerCommandText ?? null,
		lqItemId: matchDetails.lqItemId ?? null,
		ordinal: matchDetails.ordinal,
		startTime: matchDetails.startTime ?? null,
		setByType: matchDetails.layerSource.type,
		setByUserId: matchDetails.layerSource.type === 'manual' ? matchDetails.layerSource.userId : null,
		setByPluginId: matchDetails.layerSource.type === 'plugin' ? matchDetails.layerSource.pluginId : null,
		setByRequesters: serializeRequesters(matchDetails.layerSource) ?? null,
		...combatStatsToColumns(matchDetails.combatStats),
		...layerParts(layerId),
		endTime: null,
		outcome: null,
		team1Tickets: null,
		team2Tickets: null,
		createdAt: matchDetails.createdAt,
	}

	if (matchDetails.status === 'post-game') {
		if (matchDetails.endTime === 'unknown') {
			entry.endTime = null
		} else {
			entry.endTime = matchDetails.endTime
		}

		if (matchDetails.outcome.type === 'draw') {
			entry.outcome = 'draw'
		} else if (matchDetails.outcome.type === 'unknown') {
			entry.outcome = null
		} else {
			entry.outcome = matchDetails.outcome.type
			entry.team1Tickets = matchDetails.outcome.team1Tickets
			entry.team2Tickets = matchDetails.outcome.team2Tickets
		}
	}

	return entry
}

/** Which of a layer's Faction_1/Faction_2 belongs to the given normalized team. */
export function getTeamNormalizedFactionProp(offset: number, team: NormedTeamIdOrProp) {
	const props = ['Faction_1', 'Faction_2'] as const
	const normedTeam = toNormedTeamId(team)
	return props[(offset + Number(normedTeam === 'B')) % 2]
}

/** Which of a layer's Unit_1/Unit_2 belongs to the given normalized team. */
export function getTeamNormalizedUnitProp(offset: number, team: NormedTeamIdOrProp) {
	const props = ['Unit_1', 'Unit_2'] as const
	const normedTeam = toNormedTeamId(team)
	return props[(offset + Number(normedTeam === 'B')) % 2]
}

/** Which of a layer's Alliance_1/Alliance_2 belongs to the given normalized team. */
export function getTeamNormalizedAllianceProp(offset: number, team: NormedTeamIdOrProp) {
	const props = ['Alliance_1', 'Alliance_2'] as const
	const normedTeam = toNormedTeamId(team)
	return props[(offset + Number(normedTeam === 'B')) % 2]
}

/** The faction the given normalized team is playing in this match, e.g. "GFI". */
export function getNormedTeamFaction(match: Pick<MatchDetails, 'ordinal' | 'layerId'>, team: NormedTeamId): string | undefined {
	return L.toLayer(match.layerId)[getTeamNormalizedFactionProp(match.ordinal, team)] ?? undefined
}

/** The faction the given in-game (denormalized) team is playing in this match, e.g. "PLA". */
export function getTeamFaction(match: Pick<MatchDetails, 'ordinal' | 'layerId'>, teamId: SM.TeamId): string | undefined {
	return getNormedTeamFaction(match, getNormedTeamId(teamId, match.ordinal))
}

/**
 * The left-to-right order teams should be laid out in. Normalized display keeps team A on the left
 * across matches, denormalized display keeps in-game team 1 on the left.
 */
export function getDisplayedTeamOrder(parity: number, displayTeamsNormalized: boolean): [NormedTeamId, NormedTeamId] {
	if (displayTeamsNormalized) return ['A', 'B']
	return [getNormedTeamId(1, parity), getNormedTeamId(2, parity)]
}

/** In-game team 1|2 -> the persistent side A|B that held it, for a match with the given parity. */
export function getNormedTeamId(teamId: SM.TeamId, parity: number) {
	const normIds = ['A', 'B'] as const
	return normIds[(parity + teamId - 1) % 2]
}
/** A|B -> the in-game team 1|2 that side holds in a match with the given parity. Passes 1|2 through. */
export function getDenormedTeamId(normedTeamId: NormedTeamId | SM.TeamId, parity: number) {
	if (typeof normedTeamId === 'number') return normedTeamId
	if (parity % 2 === 0) {
		return normedTeamId === 'A' ? 1 : 2
	} else {
		return normedTeamId === 'A' ? 2 : 1
	}
}

// `source` attributes a match no queue item accounts for -- the server picked the layer itself.
export function getNewMatchHistoryEntry(opts: {
	layerId: L.LayerId
	serverId: string
	startTime: Date
	lqItem?: LL.Item
	source?: LL.Source
}) {
	const source = opts.lqItem?.source ?? opts.source
	const newEntry: Omit<SchemaModels.NewMatchHistory, 'ordinal'> = {
		layerId: L.toLayerText(opts.lqItem?.layerId ?? opts.layerId),
		serverId: opts.serverId,
		rawLayerCommandText: L.getLayerCommand(opts.layerId, 'set-next'),
		startTime: opts.startTime,
		setByType: source?.type ?? 'unknown',
		setByUserId: source?.type === 'manual' ? source.userId : undefined,
		setByPluginId: source?.type === 'plugin' ? source.pluginId : undefined,
		setByRequesters: source ? serializeRequesters(source) : undefined,
		lqItemId: opts.lqItem?.itemId,
	}
	return newEntry
}

export const RECENT_HISTORY_ITEMS_PER_PAGE = 10

export namespace Ctx {
	export type Recent = CS.Ctx & {
		recentMatches: MatchDetails[]
	}
	export const RecentDef = CD.defCtx<Recent>()(['recentMatches'], { name: 'recentMatches' })
}

export type Ctx = CS.Ctx & { matchHistory: Ctx.Payload } & CS.ServerId
export const CtxDef = CD.defCtx<Ctx>()(['matchHistory'], { name: 'matchHistory', extends: [CS.ServerIdDef] })

export namespace Ctx {
	export type Payload = {
		mtx: Mutex
		update$: Rx.Subject<void>
		dispatchUpdate: () => void
		// fires once per match that reaches post-game, after the outcome is persisted and state reloaded
		finalized$: Rx.Subject<{ matchId: number }>
		recentMatches: MatchDetails[]
	} & Parts<USR.UserPart>
}
