import './index.css'
import './polyfills.client'

import * as AR from '@/app-routes'

// Picks the client this document runs. The server console popout loads only what the console needs, so it skips the
// router, the layer data and most systems.
switch (AR.resolveRoute(window.location.pathname)?.id) {
	case '/servers/:id/console':
		await import('./main.server-console.tsx')
		break
	default:
		await import('./main.app.tsx')
}
