import { createFileRoute, Outlet, useMatch } from '@tanstack/react-router'
import React from 'react'

import AnnouncementBanner from '@/components/announcement-banner'
import DesktopOnly from '@/components/desktop-only'
import NavBar from '@/components/nav-bar'
import { PermissionDeniedPanel } from '@/components/permission-denied-tooltip'
import Snowfall from '@/components/snowfall'
import { useCoarsePointer, useIsSmallViewport } from '@/lib/browser'
import { orUndef } from '@/lib/types'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as ConfigClient from '@/systems/config.client'
import * as LayerQueriesClient from '@/systems/layer-queries.client'
import * as PageAccess from '@/systems/page-access.client'
import * as SettingsClient from '@/systems/settings.client'
import * as SiteMode from '@/systems/site-mode.client'
import * as TextEntryFocus from '@/systems/text-entry-focus.client'

export const Route = createFileRoute('/_app')({
	loader: async () => {
		void LayerQueriesClient.ensureFullSetup()
		await Promise.all([ConfigClient.fetchConfig(), SettingsClient.fetchSettings()])
	},
	component: RouteComponent,
})

function RouteComponent() {
	const isOnServerDashboard = useMatch({ from: '/_app/servers/$serverId', shouldThrow: false })
	const isPhone = useIsSmallViewport()
	const isTouch = useCoarsePointer()
	// A narrow viewport with a mouse is a small or zoomed desktop window, which can't widen its viewport, so it gets
	// the page as-is
	const desktopOnly = Zus.useStore(SiteMode.Store, SiteMode.Sel.showDesktopOnlyPortal) && isPhone && isTouch
	const denied = PageAccess.useCurrentPageDenial()
	const chromeHidden = TextEntryFocus.usePhoneChromeHidden()
	return (
		<div
			className="data-on-dashboard:h-screen w-full flex flex-col data-on-dashboard:overflow-hidden data-phone:h-screen data-phone:overflow-hidden"
			data-on-dashboard={orUndef(!!isOnServerDashboard)}
			data-phone={orUndef(isPhone)}
		>
			<div className={chromeHidden ? 'hidden' : 'contents'}>
				<NavBar />
				<AnnouncementBanner />
			</div>
			<div className={cn('flex flex-1 min-h-0 overflow-hidden', isPhone ? '' : 'p-2.5')}>
				{desktopOnly ? <DesktopOnly /> : denied ? <PermissionDeniedPanel denied={denied} /> : <Outlet />}
			</div>
			<Snowfall />
		</div>
	)
}
