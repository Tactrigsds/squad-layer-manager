import React from 'react'

import { ServerConsolePanel } from '@/components/server-console-panel'
import { Spinner } from '@/components/ui/spinner'
import { useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager'
import * as ConsoleFrame from '@/frames/server-console.frame'

// A server's console filling its own browser window, opened by the console window's popout button.
export function ServerConsolePopout(props: { serverId: string }) {
	const frameKey = useFrameLifecycle(ConsoleFrame.frame, { input: { serverId: props.serverId } })
	useFrameTeardownOnUnmount(frameKey)
	const stores: ConsoleFrame.KeyProp = { serverConsole: frameKey }
	return (
		<main className="flex h-screen flex-col p-2">
			<React.Suspense
				fallback={
					<div className="grid grow place-items-center">
						<Spinner className="h-10 w-10" />
					</div>
				}
			>
				<ServerConsolePanel stores={stores} className="grow" />
			</React.Suspense>
		</main>
	)
}
