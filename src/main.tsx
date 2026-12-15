// imported here, not from index.css: tailwind inlines an @import without rebasing its url()s, which drops the icons
import './assets/kit-icons/kit-icons.css'
import './index.css'
import './polyfills.client'

import * as AR from '@/app-routes'

// Picks the client this document runs. A popout loads only what its page needs, so it skips the router and most
// systems.
switch (AR.resolveRoute(window.location.pathname)?.id) {
	case '/servers/:id/console':
		await import('./main.server-console.tsx')
		break
	case '/layers/:id/scores':
	case '/layers/:id/details':
		await import('./main.layer-info.tsx')
		break
	default:
		await import('./main.app.tsx')
}
