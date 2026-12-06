import * as AR from '@/app-routes'
import { useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager'
import * as ConsoleFrame from '@/frames/server-console.frame'
import * as SC_Msgs from '@/messages/server-console.messages'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import { DraggableWindowStore } from '@/systems/draggable-window.client'
import { tr } from '@/systems/messages.client'

import { ServerConsolePanel } from './server-console-panel'
import type { ServerConsoleWindowProps } from './server-console-window.helpers'
import {
	DraggableWindowClose,
	DraggableWindowDragBar,
	DraggableWindowMaximizeToggle,
	DraggableWindowPinToggle,
	DraggableWindowPopout,
	DraggableWindowTitle,
	useDraggableWindow,
} from './ui/draggable-window'

DraggableWindowStore.getState().registerDefinition<ServerConsoleWindowProps, unknown>({
	type: WINDOW_ID.enum['server-console'],
	component: ServerConsoleWindow,
	initialPosition: 'left',
	resizable: true,
	minWidth: 420,
	minHeight: 240,
	defaultWidth: 780,
	defaultHeight: 520,
	// the console is opened to watch what a server does while you act on it elsewhere, and the actions worth watching
	// (connecting a server from the settings list, running a command) are all clicks outside the window
	defaultPinned: true,
	getId: (props) => `server-console:${props.serverId}`,
})

function ServerConsoleWindow(props: ServerConsoleWindowProps) {
	useDraggableWindow()
	const frameKey = useFrameLifecycle(ConsoleFrame.frame, { input: { serverId: props.serverId } })
	useFrameTeardownOnUnmount(frameKey, true)
	const stores: ConsoleFrame.KeyProp = { serverConsole: frameKey }
	return (
		<div className="min-w-0 min-h-0 flex-1 flex flex-col">
			<DraggableWindowDragBar>
				<DraggableWindowTitle>{tr.text(SC_Msgs.windowTitle(props.serverId))}</DraggableWindowTitle>
				<DraggableWindowPopout href={AR.link('/servers/:id/console', props.serverId)} />
				<DraggableWindowPinToggle />
				<DraggableWindowMaximizeToggle />
				<DraggableWindowClose />
			</DraggableWindowDragBar>
			<div className="min-h-0 grow p-2">
				<ServerConsolePanel stores={stores} className="h-full" />
			</div>
		</div>
	)
}
