import React from 'react'

import * as AR from '@/app-routes'
import { LayerInfo } from '@/components/layer-info'
import * as L_Msgs from '@/messages/layer.messages'
import * as L from '@/models/layer.models'
import type * as LayerInfoDialogClient from '@/systems/layer-info-dialog.client'
import { tr } from '@/systems/messages.client'

type Tab = LayerInfoDialogClient.Tab

// A layer's details filling its own browser window, opened by the layer info window's popout button.
export function LayerInfoPopout(props: { layerId: L.LayerId | null; tab: Tab }) {
	const [tab, setTab] = React.useState(props.tab)
	const layerId = props.layerId
	if (!layerId) return <p className="p-4 text-muted-foreground">{tr.text(L_Msgs.layerNotFound())}</p>
	return (
		<main className="h-screen w-screen p-4">
			<LayerInfo
				layerId={layerId}
				tab={tab}
				setTab={(next) => {
					setTab(next)
					showTabInUrl(layerId, next)
				}}
				hidePopoutButton
			/>
		</main>
	)
}

function showTabInUrl(layerId: L.LayerId, tab: Tab) {
	const route = tab === 'scores' ? '/layers/:id/scores' : '/layers/:id/details'
	window.history.replaceState(null, '', AR.link(route, L.getLayerCommand(layerId, 'none')))
}
