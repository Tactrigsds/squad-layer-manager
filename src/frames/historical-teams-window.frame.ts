import * as HistoricalTeamsPrt from '@/frame-partials/historical-teams.partial'
import type * as FRM from '@/lib/frame'

import { frameManager } from './frame-manager'

// The state of one match's historical teams window.

export type Input = { matchId: number }
export type Types = {
	name: 'historicalTeamsWindow'
	key: FRM.RawInstanceKey<{ matchId: number }>
	input: Input
	state: HistoricalTeamsPrt.Store
}

export type Key = FRM.InstanceKey<Types>
export type Frame = FRM.Frame<Types>

export const frame: Frame = frameManager.createFrame<Types>({
	name: 'historicalTeamsWindow',
	createKey: (frameId, input) => ({ frameId, matchId: input.matchId }),
	setup(args) {
		HistoricalTeamsPrt.initHistoricalTeams(args)
	},
})
