import { DirectionProvider } from '@radix-ui/react-direction'
import { QueryClientProvider } from '@tanstack/react-query'
import { enableMapSet } from 'immer'
import React from 'react'
import { createRoot } from 'react-dom/client'

import * as AR from '@/app-routes'
import { LayerInfoPopout } from '@/components/layer-info-popout'
import { Toaster } from '@/components/ui/sonner'
import * as APP_Msgs from '@/messages/app.messages'
import * as Catalogues from '@/messages/catalogues'
import * as MsgFmt from '@/messages/format'
import * as DH from '@/models/display-helpers.models'
import * as L from '@/models/layer.models'
import * as RPC from '@/orpc.client'
import * as ConfigClient from '@/systems/config.client'
import * as LayerDataClient from '@/systems/layer-data.client'
import * as MessagesClient from '@/systems/messages.client'
import * as Readiness from '@/systems/readiness.client'
import * as ThemeClient from '@/systems/theme.client'

// The client for /layers/:id/scores and /layers/:id/details. It runs only the systems a layer's details need.

const layerDataLoaded = LayerDataClient.setup()
enableMapSet()
await MsgFmt.loadDurationFormat()
if (import.meta.env.DEV) await Catalogues.registerPseudo()
Catalogues.register()
MessagesClient.setup()
ThemeClient.setup()
ConfigClient.setup()
Readiness.setup(layerDataLoaded)
await layerDataLoaded

const route = AR.checkResolvedRouteInIds(AR.resolveRoute(window.location.pathname), '/layers/:id/scores', '/layers/:id/details')
if (!route) throw new Error(`not a layer details path: ${window.location.pathname}`)
const tab = route.id === '/layers/:id/scores' ? 'scores' : 'details'
let layerText = decodeURIComponent(route.params.id)
// links written before the URL took the command form carry an old abbreviated id or canonical text
const linked = layerText.includes(':') ? L.fromStoredLayerText(layerText) : undefined
if (linked !== undefined) {
	layerText = L.getLayerCommand(linked, 'none')
	window.history.replaceState(null, '', AR.link(route.id, layerText))
}
const parsed = L.parseRawLayerText(layerText)
const layer = parsed && !L.isRawLayer(parsed) ? parsed : null
if (layer) document.title = MessagesClient.tr.text(APP_Msgs.pageTitle(DH.displayLayer(layer)))

createRoot(document.getElementById('root')!).render(
	<React.StrictMode>
		<DirectionProvider dir={MessagesClient.textDirection()}>
			<QueryClientProvider client={RPC.queryClient}>
				<Toaster />
				<LayerInfoPopout layerId={layer?.id ?? null} tab={tab} />
			</QueryClientProvider>
		</DirectionProvider>
	</React.StrictMode>,
)
