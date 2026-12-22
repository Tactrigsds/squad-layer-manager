import type * as Cleanup from '@/lib/cleanup'
import * as ReactRx from '@/lib/react-rxjs'
import * as Rx from '@/lib/rxjs'
import * as CHAT from '@/models/chat.models'
import * as MH from '@/models/match-history.models'
import * as Pop from '@/models/population.models'
import * as RPC from '@/orpc.client'
import * as UsersClient from '@/systems/users.client'

const [initialized$, setInitialized] = ReactRx.createSignal<boolean>()

export const [useMatchHistoryState, matchHistoryState$] = ReactRx.bindWithDefault(
	(serverId: string) =>
		RPC.observe('matchHistory.watchMatchHistoryState', () => RPC.orpc.matchHistory.watchMatchHistoryState.call({ serverId })).pipe(
			RPC.dropUnavailable(),
			Rx.tap((update) => void UsersClient.stripParts(update)),
			// every (re)subscription opens with a whole state, so a patch is never applied to another stream's window
			Rx.scan(
				(state: MH.PublicMatchHistoryState, update) => ({ recentMatches: MH.applyRecentMatchesUpdate(state.recentMatches, update) }),
				{ recentMatches: [] },
			),
		),
	{ recentMatches: [] } satisfies MH.PublicMatchHistoryState,
)

export const [useRecentMatches, recentMatches$] = ReactRx.bind('matchHistory.recentMatches', (serverId: string) =>
	matchHistoryState$(serverId).pipe(
		Rx.map((state) => {
			return [...state.recentMatches]
		}),
	),
)

export const [useCurrentMatch, currentMatch$] = ReactRx.bind('matchHistory.currentMatch', (serverId: string) =>
	recentMatches$(serverId).pipe(Rx.map((matches) => matches[matches.length - 1] as MH.MatchDetails | undefined)),
)

export const [useInitializedRecentMatches, initializedRecentMatches$] = ReactRx.bind(
	'matchHistory.initializedRecentMatches',
	(serverId: string) => initialized$.pipe(Rx.map(() => recentMatches$(serverId).getValue())),
)

// Whether a match is over: not the server's current match. Asks the server, because the history page maps every
// unfinished match to a finished one with an unknown outcome. Suspends until the server's match history arrives.
export function useIsPastMatch(details: MH.MatchDetails) {
	const currentMatch = useCurrentMatch(details.serverId)
	return !details.isCurrentMatch && currentMatch?.historyEntryId !== details.historyEntryId
}

export async function resolveInitializedRecentMatches(serverId: string) {
	const recentMatches = await Rx.firstValueFrom(initializedRecentMatches$(serverId).pipe(Rx.filter((v) => !!v)))
	return recentMatches
}

export function watchServer(serverId: string, cleanup: Cleanup.Tasks) {
	cleanup.push(
		matchHistoryState$(serverId).subscribe(() => {
			setInitialized(true)
		}),
	)
	cleanup.push(initializedRecentMatches$(serverId).pipe(ReactRx.retryHot()).subscribe())
	cleanup.push(currentMatch$(serverId).pipe(ReactRx.retryHot()).subscribe())
}

/**
 * A finished match's feed, replayed by the server and decoded here.
 *
 * Shared options rather than a hook so the activity panel and the stats panel, which want the same match, agree on
 * the key and fetch it once between them.
 */
export function matchEventsQueryOptions(serverId: string, ordinal: number | null) {
	return {
		queryKey: [...RPC.orpc.matchHistory.getMatchEvents.key(), serverId, ordinal],
		queryFn: async () => {
			if (ordinal === null) return null
			const res = RPC.selectLoaded(await RPC.orpc.matchHistory.getMatchEvents.call({ serverId, ordinal }))
			if (res?.code !== 'ok') return null
			return { events: CHAT.Wire.decode(res.events) }
		},
		enabled: ordinal !== null,
		staleTime: Infinity,
	}
}

// how often a range refetches, so matches the backfill finishes and the live match's end show up. Faster while the
// backfill still owes matches in the range.
const POPULATION_REFRESH_MS = 60_000
const POPULATION_FILLING_REFRESH_MS = 10_000

/**
 * The server's stored matches in a population range. Keyed on the current match too, so the match that just ended
 * moves from the live feed to the server's data as soon as there is a newer one.
 */
export function populationQueryOptions(serverId: string, range: Pop.Range | null, currentOrdinal: number | undefined) {
	return {
		queryKey: [...RPC.orpc.matchHistory.getPopulation.key(), serverId, range, currentOrdinal],
		queryFn: async () => {
			if (range === null) return null
			return RPC.selectLoaded(await RPC.orpc.matchHistory.getPopulation.call({ serverId, range })) ?? null
		},
		enabled: range !== null,
		// across a roll, not across a change of range, whose buckets would not fit the chart it switched to
		placeholderData: (previous: Pop.RangeData | null | undefined) =>
			range !== null && previous?.buckets.bucketMs === Pop.BUCKET_MS[range] ? previous : undefined,
		refetchInterval: (query: { state: { data: Pop.RangeData | null | undefined } }) =>
			(query.state.data?.pending ?? 0) > 0 ? POPULATION_FILLING_REFRESH_MS : POPULATION_REFRESH_MS,
	}
}
