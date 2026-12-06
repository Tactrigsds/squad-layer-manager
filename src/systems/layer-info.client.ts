import type * as L from '@/models/layer.models'
import * as RPC from '@/orpc.client'

export function getLayerInfoQueryOptions(layer: L.LayerId | L.KnownLayer) {
	const input = { layerId: typeof layer === 'object' ? layer.id : layer }
	return RPC.orpc.layerQueries.getLayerInfo.queryOptions({ input, staleTime: Infinity })
}

export function fetchLayerInfo(layer: L.LayerId | L.KnownLayer) {
	return RPC.queryClient.getQueryCache().build(RPC.queryClient, getLayerInfoQueryOptions(layer)).fetch()
}
