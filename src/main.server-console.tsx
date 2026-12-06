import { DirectionProvider } from '@radix-ui/react-direction'
import { QueryClientProvider } from '@tanstack/react-query'
import { enableMapSet } from 'immer'
import React from 'react'
import { createRoot } from 'react-dom/client'

import * as AR from '@/app-routes'
import { ServerConsolePopout } from '@/components/server-console-popout'
import { Toaster } from '@/components/ui/sonner'
import * as Catalogues from '@/messages/catalogues'
import * as MsgFmt from '@/messages/format'
import * as SC_Msgs from '@/messages/server-console.messages'
import * as RPC from '@/orpc.client'
import * as ConfigClient from '@/systems/config.client'
import * as MessagesClient from '@/systems/messages.client'
import * as Readiness from '@/systems/readiness.client'
import * as ThemeClient from '@/systems/theme.client'
import * as UsersClient from '@/systems/users.client'

// The client for /servers/:id/console. It runs only the systems the console needs, and connects its socket without
// layer data.

enableMapSet()
await MsgFmt.loadDurationFormat()
if (import.meta.env.DEV) await Catalogues.registerPseudo()
Catalogues.register()
MessagesClient.setup()
ThemeClient.setup()
ConfigClient.setup()
Readiness.setup(null)
UsersClient.setupLoggedInUser()

const route = AR.checkResolvedRouteInIds(AR.resolveRoute(window.location.pathname), '/servers/:id/console')
if (!route) throw new Error(`not a server console path: ${window.location.pathname}`)
const serverId = decodeURIComponent(route.params.id)
document.title = MessagesClient.tr.text(SC_Msgs.windowTitle(serverId))

createRoot(document.getElementById('root')!).render(
	<React.StrictMode>
		<DirectionProvider dir={MessagesClient.textDirection()}>
			<QueryClientProvider client={RPC.queryClient}>
				<Toaster />
				<ServerConsolePopout serverId={serverId} />
			</QueryClientProvider>
		</DirectionProvider>
	</React.StrictMode>,
)
