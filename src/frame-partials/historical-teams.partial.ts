import type * as FRM from '@/lib/frame'
import * as Zus from '@/lib/zustand'
import * as CHAT from '@/models/chat.models'

// How one historical teams view orders and filters its roster.

export type HistoricalTeamsSlice = {
	sort: CHAT.HistoricalTeamsSort
	search: string
	// hides the players the team breakdown leaves out
	countedOnly: boolean
}

export type Store = {
	historicalTeams: HistoricalTeamsSlice
}

export type Key = FRM.InstanceKeyOfState<Store>
export type KeyProp = { historicalTeams: Key }

export function initHistoricalTeams(args: FRM.SetupArgs<object, Store, Store>) {
	Zus.toPartialSetter(
		args.set,
		'historicalTeams',
	)({
		sort: CHAT.DEFAULT_HISTORICAL_TEAMS_SORT,
		search: '',
		countedOnly: false,
	} satisfies HistoricalTeamsSlice)
}

export const Slice = Zus.slice<Store>()('historicalTeams')

export namespace Sel {
	export const sort = Slice.select((store) => store.historicalTeams.sort)
	export const search = Slice.select((store) => store.historicalTeams.search)
	export const countedOnly = Slice.select((store) => store.historicalTeams.countedOnly)
}

export namespace Actions {
	export function setSort(stores: KeyProp, sort: CHAT.HistoricalTeamsSort) {
		Zus.toPartialStore(stores.historicalTeams, 'historicalTeams').setState({ sort })
	}

	export function setSearch(stores: KeyProp, search: string) {
		Zus.toPartialStore(stores.historicalTeams, 'historicalTeams').setState({ search })
	}

	export function setCountedOnly(stores: KeyProp, countedOnly: boolean) {
		Zus.toPartialStore(stores.historicalTeams, 'historicalTeams').setState({ countedOnly })
	}
}
