import { useMutation } from '@tanstack/react-query'

import * as LayerQueuePrt from '@/frame-partials/layer-queue.partial'
import { frameManager } from '@/frames/frame-manager'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import type * as Cleanup from '@/lib/cleanup'
import * as ReactRx from '@/lib/react-rxjs'
import * as Rx from '@/lib/rxjs'
import * as Zus from '@/lib/zustand'
import * as LQY from '@/models/layer-queries.models'
import type * as LQ from '@/models/layer-queue.models'
import * as RPC from '@/orpc.client'
import * as MatchHistoryClient from '@/systems/match-history.client'

export const [useNextLayerSyncState, nextLayerSyncState$] = ReactRx.bindWithDefault(
	(serverId: string) =>
		RPC.observe('layerQueue.watchNextLayerSyncState', () => RPC.orpc.layerQueue.watchNextLayerSyncState.call({ serverId })).pipe(
			RPC.dropUnavailable(),
		),
	{ code: 'synced' } as LQ.NextLayerSyncState,
)

export const [useIngameVote, ingameVote$] = ReactRx.bindWithDefault(
	(serverId: string) =>
		RPC.observe('layerQueue.watchIngameVote', () => RPC.orpc.layerQueue.watchIngameVote.call({ serverId })).pipe(RPC.dropUnavailable()),
	null as LQ.IngameVote | null,
)

// serverId === '' is used as a sentinel by consumers (e.g. LayerDisplay) rendered outside any squadServer frame context
export const [useLayerItemsState, layerItemsState$] = ReactRx.bind('layerQueue.layerItemsState', (serverId: string) => {
	if (!serverId) return Rx.of({ layerItems: [], firstLayerItemParity: 0 } satisfies LQY.LayerItemsState)
	const key = frameManager.ensureSetup(SquadServerFrame.frame, SquadServerFrame.createInput(serverId))
	return Rx.combineLatest([
		Zus.toStream(Zus.resolveReadStore(key), undefined, { fireImmediately: true }).pipe(
			Rx.map(LayerQueuePrt.Sel.layerList),
			Rx.distinctUntilChanged(),
		),
		MatchHistoryClient.recentMatches$(serverId),
	]).pipe(
		Rx.map(([layerList, history]) => {
			return LQY.resolveLayerItemsState(layerList, history)
		}),
		Rx.Ext.distinctDeepEquals(),
	)
})

export function watchServer(serverId: string, cleanup: Cleanup.Tasks) {
	cleanup.push(nextLayerSyncState$(serverId).subscribe())
	cleanup.push(ingameVote$(serverId).subscribe())
	cleanup.push(layerItemsState$(serverId).pipe(ReactRx.retryHot()).subscribe())
}

export function useToggleSquadServerUpdates(serverId: string) {
	const saveChangesMutation = useMutation(RPC.orpc.layerQueue.toggleUpdatesToSquadServer.mutationOptions())

	return {
		disableUpdates: () => {
			saveChangesMutation.mutate({ serverId, disabled: true })
		},
		enableUpdates: () => {
			saveChangesMutation.mutate({ serverId, disabled: false })
		},
	}
}

export function useEnableIngameVoting(serverId: string) {
	const mutation = useMutation(RPC.orpc.layerQueue.enableIngameVoting.mutationOptions())
	return () => mutation.mutate({ serverId })
}
