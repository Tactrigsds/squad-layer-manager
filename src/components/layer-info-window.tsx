import { useQuery } from '@tanstack/react-query'
import React from 'react'

import * as Browser from '@/lib/browser'
import * as L_Msgs from '@/messages/layer.messages'
import * as DH from '@/models/display-helpers.models'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import * as LC from '@/models/layer-columns.models.ts'
import * as L from '@/models/layer.models'
import * as TUT from '@/models/tutorial.models'
import * as RPC from '@/orpc.client'
import * as ConfigClient from '@/systems/config.client'
import { DraggableWindowStore } from '@/systems/draggable-window.client'
import type * as LayerInfoDialogClient from '@/systems/layer-info-dialog.client'
import * as LayerInfoClient from '@/systems/layer-info.client'
import { tr } from '@/systems/messages.client'
import * as TutorialsClient from '@/systems/tutorials.client'

import { LayerInfo } from './layer-info'
import type { LayerInfoWindowProps } from './layer-info-window.helpers'
import {
	DraggableWindowClose,
	DraggableWindowDragBar,
	DraggableWindowPinToggle,
	DraggableWindowTitle,
	OpenWindowInteraction,
} from './ui/draggable-window'
import TabsList from './ui/tabs-list.tsx'

type LayerInfoProps = {
	// expected to be known layer id
	layerId: L.LayerId
	tab?: LayerInfoDialogClient.Tab
	children: React.ReactNode
}

type Tab = LayerInfoDialogClient.Tab
type WindowTab = Tab | 'team1' | 'team2'

// Register the draggable window definition
DraggableWindowStore.getState().registerDefinition<LayerInfoWindowProps, unknown>({
	type: WINDOW_ID.enum['layer-info'],
	component: LayerInfoWindow,
	initialPosition: 'above',
	getId: (props) => String(props.layerId),
	loadAsync: async ({ props }) => {
		await RPC.queryClient.fetchQuery(LayerInfoClient.getLayerInfoQueryOptions(props.layerId))
	},
})

function LayerInfoTrigger(props: React.HTMLAttributes<HTMLElement> & { ref?: React.Ref<HTMLElement> }) {
	return <span ref={props.ref} {...props} />
}

export default function LayerInfoDialog(props: LayerInfoProps) {
	const isKnownLayer = L.isKnownLayer(L.toLayer(props.layerId))
	if (!isKnownLayer) return null

	return (
		<OpenWindowInteraction
			windowId={WINDOW_ID.enum['layer-info']}
			windowProps={{ layerId: props.layerId, tab: props.tab }}
			preload="intent"
			render={LayerInfoTrigger}
		>
			{props.children}
		</OpenWindowInteraction>
	)
}

function LayerInfoWindow({ layerId, tab: initialTab }: LayerInfoWindowProps) {
	const phone = Browser.useIsSmallViewport()
	const [selectedTab, setTab] = TutorialsClient.useState_withGlobalHandle<WindowTab>(
		TUT.TOUR_HANDLES.layerInfoTab,
		initialTab || 'details',
	)
	const layerRes = useQuery(LayerInfoClient.getLayerInfoQueryOptions(layerId))
	const cfg = ConfigClient.useEffectiveColConfig()
	const layer = L.toLayer(layerId)

	let scores: LC.PartitionedScores | undefined
	if (layerRes.data && cfg) {
		scores = LC.partitionScores(layerRes.data as L.KnownLayer, cfg)
	}

	const hasScores = scores && Object.values(scores).some((type) => Object.values(type).some((score) => typeof score === 'number'))

	// the scores tab has nothing to show for a layer without scores, so fall back rather than render it empty
	const availableTab = !hasScores && selectedTab === 'scores' ? (phone ? 'team1' : 'details') : selectedTab
	const tab: Tab = availableTab === 'scores' ? 'scores' : 'details'
	const detailsTeam = availableTab === 'team2' ? 2 : 1

	return (
		<div data-tour="layer-details-window" className="min-w-0 min-h-0 flex flex-col">
			<DraggableWindowDragBar>
				<DraggableWindowTitle>{DH.displayLayer(layerId)}</DraggableWindowTitle>
				{!phone && (
					<span data-tour="layer-info-tabs">
						<TabsList
							options={[
								{ value: 'details', label: tr.text(L_Msgs.detailsTab()) },
								{
									value: 'scores',
									label: tr.text(L_Msgs.scoresTab()),
									disabled: !hasScores && tr.text(L_Msgs.scoresUnavailable()),
								},
							]}
							active={tab}
							setActive={setTab}
							className="h-7 ms-2"
						/>
					</span>
				)}
				<DraggableWindowPinToggle />
				<DraggableWindowClose />
			</DraggableWindowDragBar>
			{phone && (
				<span data-tour="layer-info-tabs" className="border-b">
					<TabsList
						options={[
							{ value: 'team1', label: `1 ${layer.Faction_1}` },
							{ value: 'team2', label: `2 ${layer.Faction_2}` },
							{ value: 'scores', label: tr.text(L_Msgs.scoresTab()), disabled: !hasScores && tr.text(L_Msgs.scoresUnavailable()) },
						]}
						active={availableTab === 'details' ? 'team1' : availableTab}
						setActive={setTab}
						className="w-full [&>button]:flex-1"
					/>
				</span>
			)}
			<div className="px-3 overflow-auto">
				<LayerInfo layerId={layerId} tab={tab} setTab={setTab} detailsTeam={phone ? detailsTeam : undefined} hideTabs hideLayerName />
			</div>
		</div>
	)
}
