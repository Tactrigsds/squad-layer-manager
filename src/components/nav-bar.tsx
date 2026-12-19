import { useQuery } from '@tanstack/react-query'
import * as TSR from '@tanstack/react-router'
import * as Icons from 'lucide-react'
import React from 'react'
import * as ReactDOM from 'react-dom'

import * as AR from '@/app-routes.ts'
import ApiTokensDialog from '@/components/api-tokens-dialog'
import BmTokenDialog from '@/components/bm-token-dialog'
import LinkSteamAccountDialog from '@/components/link-steam-account-dialog'
import LogoMark from '@/components/logo-mark'
import NicknameDialog from '@/components/nickname-dialog'
import SantaHat from '@/components/santa-hat'
import SelectLayersDialog from '@/components/select-layers-dialog'
import { ServerActionMenuItems, ServerActionsDropdown } from '@/components/server-actions-dropdown'
import { dropdownMenuSlots } from '@/components/server-actions-dropdown'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import {
	DropdownMenu,
	DropdownMenuAccordion,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import TabsList from '@/components/ui/tabs-list'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import UserPermissionsDialog from '@/components/user-permissions-dialog'
import { frameManager, useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager.ts'
import * as SelectLayersFrame from '@/frames/select-layers.frame.ts'
import * as SquadServerFrame from '@/frames/squad-server.frame.ts'
import { useIsDesktopSize, useIsMediumViewport, useIsSmallViewport } from '@/lib/browser.ts'
import * as Obj from '@/lib/object-utils'
import { usePriorityPlus } from '@/lib/use-priority-plus'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as AT_Msgs from '@/messages/api-tokens.messages'
import * as APP_Msgs from '@/messages/app.messages'
import * as BM_Msgs from '@/messages/battlemetrics.messages'
import * as CL_Msgs from '@/messages/changelog.messages'
import * as ROT_Msgs from '@/messages/rotations.messages'
import * as SS_Msgs from '@/messages/server-state.messages'
import * as Project from '@/models/project.models'
import * as RPC from '@/orpc.client'
import * as ChangelogClient from '@/systems/changelog.client'
import * as Christmas from '@/systems/christmas.client'
import * as ClientOnlySettings from '@/systems/client-only-settings.client'
import * as Clipboard from '@/systems/clipboard.client'
import * as ConfigClient from '@/systems/config.client'
import * as FeatureFlags from '@/systems/feature-flags.client'
import * as MessagesClient from '@/systems/messages.client'
import { tr } from '@/systems/messages.client'
import * as PageAccess from '@/systems/page-access.client'
import * as PluginsClient from '@/systems/plugins.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'
import * as SiteMode from '@/systems/site-mode.client'
import * as SquadServerClient from '@/systems/squad-server.client'
import * as UsersClient from '@/systems/users.client'

const EXPLORE_LAYERS_FRAME_INSTANCE_ID = 'explore-layers'

type PageLink = { key: string; label: string; to: string; params?: Record<string, string>; search?: Record<string, string> }

/**
 * The bar folds by width rather than scrolling. Page links that do not fit, measured against their translated
 * labels, fold from the right into a More menu, or into a Pages menu when none fit. Below 1100 the dashboard's tab
 * switch takes the Server link's place, Server Actions becomes an icon and the server picker narrows. Below 900
 * Explore Layers is an icon. Below 640 the bar is the phone top bar: menu, the server name (or page title), Server
 * Actions and the avatar. With several servers, the server picker takes the server name's place.
 */
export default function NavBar() {
	const flags = FeatureFlags.useFeatureFlags()
	const wsStatus = RPC.useConnectStatus()
	const { simulate, setSimulate } = Zus.useStore(RbacClient.RbacStore, RbacClient.Sel.simulateControls)
	const user = UsersClient.useLoggedInUser()

	const avatarUrl = user?.avatarUrl
	const christmasCheer = Christmas.useActive()
	const changelogStatus = useQuery(ChangelogClient.statusQueryOptions)
	const unseenChanges = changelogStatus.data?.unseen ?? 0

	const isOnServerDashboard = TSR.useMatch({ from: '/_app/servers/$serverId', shouldThrow: false })
	const isDesktop = useIsDesktopSize()
	const isMedium = useIsMediumViewport()
	const isSmall = useIsSmallViewport()
	const activeDashboardTab = SquadServerClient.dashboardSide(SquadServerClient.useDashboardTab())
	// in single-column mode the dashboard has no room for its own tab cluster, so the switcher takes over the "Server" nav slot
	const showDashboardTabs = !!isOnServerDashboard && !isDesktop && !isSmall

	const [openState, setDropdownState] = React.useState<
		'primary' | 'permissions' | 'steam-link' | 'nickname' | 'bm-token' | 'api-tokens' | null
	>(null)
	const onPrimaryDropdownOpenChange = (newState: boolean) => {
		if (openState !== 'primary' && openState !== null) return
		setDropdownState(newState ? 'primary' : null)
	}
	const onPermissionsOpenChange = (newState: boolean) => {
		setDropdownState(newState ? 'permissions' : null)
	}
	const onNicknameOpenChange = (newState: boolean) => {
		setDropdownState(newState ? 'nickname' : null)
	}

	const onSteamLinkOpenChange = (newState: boolean) => {
		setDropdownState(newState ? 'steam-link' : null)
	}

	const onBmTokenOpenChange = (newState: boolean) => {
		setDropdownState(newState ? 'bm-token' : null)
	}

	const onApiTokensOpenChange = (newState: boolean) => {
		setDropdownState(newState ? 'api-tokens' : null)
	}

	const { choice: localeChoice, setChoice: setLocaleChoice } = MessagesClient.useLocale()
	const config = Zus.useStore(ConfigClient.Store)
	const settings = Zus.useStore(SettingsClient.PublicSettingsStore)
	const selectedServerId = Zus.useStore(SquadServerClient.SelectedServerStore, (s) => s.selectedServerId)
	const selectedServer = settings?.servers.find((server) => server.id === selectedServerId)
	// NavBar isn't a descendant of the servers/$serverId route, so it can't receive the frame via props --
	// ensureSetup just dedupes onto the instance the route already created. Only set up a frame for a usable server;
	// building one for a disabled/missing server would spam subscription errors against a managed server that doesn't exist.
	const squadServerKey = React.useMemo(
		() =>
			SettingsClient.isServerUsable(selectedServer)
				? frameManager.ensureSetup(SquadServerFrame.frame, SquadServerFrame.createInput(selectedServer.id))
				: undefined,
		[selectedServer],
	)
	const serverNavLinks = Zus.useStore(squadServerKey, (s) => s?.settings.saved.navLinks)
	// the menus mount their items only while open, so without this every icon pops in after the menu does
	for (const link of settings?.navLinks ?? []) ReactDOM.preload(navLinkIconUrl(link.url), { as: 'image' })
	for (const link of serverNavLinks ?? []) ReactDOM.preload(navLinkIconUrl(link.url), { as: 'image' })

	const showSettingsLink = !PageAccess.usePageDenial('/_app/settings')
	const historyDenied = PageAccess.usePageDenial('/_app/history')
	const [exploreLayersOpen, setExploreLayersOpen] = React.useState(false)
	// mounted on intent or on the first open, then kept, so the first open does not wait on the frame's setup and query
	const [exploreLayersMounted, setExploreLayersMounted] = React.useState(false)
	const exploreLayersIntent = useHoverIntent(() => setExploreLayersMounted(true))
	const openExploreLayers = () => {
		setExploreLayersMounted(true)
		setExploreLayersOpen(true)
	}
	const siteMode = Zus.useStore(SiteMode.Store, SiteMode.Sel.mode)
	const onPhoneLayoutPage = Zus.useStore(SiteMode.Store, SiteMode.Sel.onPhoneLayoutPage)
	const docsUrl = ConfigClient.useDocsUrl()
	// the desktop layout on a phone: offer the way back to the phone layout, which only the server pages have
	const showMobileSwitch = !isSmall && (siteMode === 'desktop' || (onPhoneLayoutPage && SiteMode.isMobileDevice()))

	const pageLinks: PageLink[] = [
		selectedServer
			? { key: 'server', label: tr.text(APP_Msgs.navServer()), to: '/servers/$serverId', params: { serverId: selectedServer.id } }
			: { key: 'server', label: tr.text(APP_Msgs.navServer()), to: '/servers' },
		{ key: 'commands', label: tr.text(APP_Msgs.navCommands()), to: '/commands' },
		{ key: 'filters', label: tr.text(APP_Msgs.navFilters()), to: '/filters' },
		{ key: 'rotations', label: tr.text(ROT_Msgs.navRotations()), to: '/rotations' },
		...(historyDenied
			? []
			: [{ key: 'history', label: tr.text(APP_Msgs.navHistory()), to: '/history', search: { type: 'events', mode: 'basic' } }]),
		{ key: 'tutorials', label: tr.text(APP_Msgs.navTutorials()), to: '/tutorials' },
		...(showSettingsLink ? [{ key: 'settings', label: tr.text(APP_Msgs.navSettings()), to: '/settings' }] : []),
	]
	// the tab switcher already covers "Server" in single-column mode
	const visibleLinks = pageLinks.filter((link) => !(showDashboardTabs && link.key === 'server'))
	const {
		fitCount,
		boxRef: linksBoxRef,
		measureRef: linksMeasureRef,
		trailingRef: linksTrailingRef,
	} = usePriorityPlus(visibleLinks.length, !isSmall)
	const inlineLinks = visibleLinks.slice(0, fitCount)
	const foldedLinks = visibleLinks.slice(fitCount)

	const pageMenuItems = (links: PageLink[]) =>
		links.map((link) => (
			<DropdownMenuItem key={link.key} asChild className="cursor-pointer">
				<TSR.Link to={link.to} params={link.params} search={link.search}>
					{link.label}
				</TSR.Link>
			</DropdownMenuItem>
		))

	const mobileSwitchItem = showMobileSwitch && (
		<DropdownMenuItem onClick={() => SiteMode.Actions.setMode('auto')}>
			<Icons.Smartphone />
			{tr.text(APP_Msgs.switchToMobileSite())}
		</DropdownMenuItem>
	)

	const languageItems = (
		<DropdownMenuRadioGroup value={localeChoice} onValueChange={setLocaleChoice}>
			<DropdownMenuRadioItem value={MessagesClient.AUTO}>
				<Icons.Languages className="me-2" />
				{tr.text(APP_Msgs.languageAuto())}
			</DropdownMenuRadioItem>
			{MessagesClient.availableLocales().map((locale) => (
				<DropdownMenuRadioItem key={locale} value={locale}>
					{MessagesClient.endonym(locale)}
				</DropdownMenuRadioItem>
			))}
		</DropdownMenuRadioGroup>
	)

	// the user-avatar menu items, shared between the avatar dropdown (>= sm) and the hamburger (< sm). Rendered in exactly one
	// of those two places (gated by isSmall) so the controlled dialogs below aren't mounted twice.
	const userMenuContent = user && (
		<>
			<DropdownMenuLabel className="truncate max-w-50">{user.displayName}</DropdownMenuLabel>
			{simulate && (
				<DropdownMenuItem onClick={() => setSimulate(false)} className="sm:hidden">
					<Icons.X />
					{tr.text(APP_Msgs.stopSimulating())}
				</DropdownMenuItem>
			)}
			{wsStatus === 'closed' && (
				<DropdownMenuItem disabled className="md:hidden fd-mi-dng">
					<Spinner />
					{tr.text(APP_Msgs.disconnectedFromServer())}
				</DropdownMenuItem>
			)}
			{isSmall ? (
				<DropdownMenuAccordion label={tr.text(APP_Msgs.language())}>{languageItems}</DropdownMenuAccordion>
			) : (
				<DropdownMenuSub>
					<DropdownMenuSubTrigger chevronLeft>{tr.text(APP_Msgs.language())}</DropdownMenuSubTrigger>
					<DropdownMenuSubContent>{languageItems}</DropdownMenuSubContent>
				</DropdownMenuSub>
			)}
			<NormalizeTeamsToggle />
			<HidePluginUiToggle />
			<ChristmasCheerToggle />
			<DropdownMenuSeparator />
			<NicknameDialog onOpenChange={onNicknameOpenChange} open={openState === 'nickname'}>
				<DropdownMenuItem onClick={() => setDropdownState('nickname')}>
					<Icons.User />
					{tr.text(APP_Msgs.setNickname())}
				</DropdownMenuItem>
			</NicknameDialog>
			<LinkSteamAccountDialog onOpenChange={onSteamLinkOpenChange} open={openState === 'steam-link'}>
				<DropdownMenuItem onClick={() => setDropdownState('steam-link')}>
					<Icons.Link />
					{tr.text(APP_Msgs.linkedSteamAccounts())}
				</DropdownMenuItem>
			</LinkSteamAccountDialog>
			<React.Suspense fallback={null}>
				<BmTokenMenuItem
					open={openState === 'bm-token'}
					onOpenChange={onBmTokenOpenChange}
					onLinkSteam={() => setDropdownState('steam-link')}
				/>
			</React.Suspense>
			<ApiTokensDialog onOpenChange={onApiTokensOpenChange} open={openState === 'api-tokens'}>
				<DropdownMenuItem onClick={() => setDropdownState('api-tokens')}>
					<Icons.KeySquare />
					{tr.text(AT_Msgs.menuItem())}
				</DropdownMenuItem>
			</ApiTokensDialog>
			<UserPermissionsDialog onOpenChange={onPermissionsOpenChange} open={openState === 'permissions'}>
				<DropdownMenuItem onClick={() => setDropdownState('permissions')}>
					<Icons.Shield />
					{tr.text(APP_Msgs.permissions())}
				</DropdownMenuItem>
			</UserPermissionsDialog>
			<DropdownMenuItem asChild>
				<TSR.Link to="/changelog">
					<Icons.Sparkles />
					<span className="grow">{tr.text(CL_Msgs.menuItem())}</span>
					{unseenChanges > 0 && (
						<span className="rounded-full bg-primary px-1.5 text-xs font-bold text-primary-foreground">{unseenChanges}</span>
					)}
				</TSR.Link>
			</DropdownMenuItem>
			<DropdownMenuItem asChild>
				<TSR.Link to="/about">
					<Icons.Info />
					{tr.text(APP_Msgs.about())}
				</TSR.Link>
			</DropdownMenuItem>
			{docsUrl && (
				<DropdownMenuItem asChild>
					<a href={docsUrl} target="_blank" rel="noopener noreferrer">
						<Icons.BookOpen />
						{tr.text(APP_Msgs.documentation())}
					</a>
				</DropdownMenuItem>
			)}
			<DropdownMenuItem asChild className="text-pink-400">
				<a href={Project.DONATION_URL} target="_blank" rel="noopener noreferrer">
					<Icons.Heart />
					{tr.text(APP_Msgs.supportSlm())}
				</a>
			</DropdownMenuItem>
			{mobileSwitchItem && (
				<>
					<DropdownMenuSeparator />
					{mobileSwitchItem}
				</>
			)}
			<DropdownMenuSeparator />
			<form action={AR.route('/logout')} method="POST">
				{/* selecting an item closes the menu, which would unmount this form before the click submits it */}
				<DropdownMenuItem asChild onSelect={(e) => e.preventDefault()}>
					<button className="w-full" type="submit">
						<Icons.LogOut className="rtl:-scale-x-100" />
						{tr.text(APP_Msgs.logOut())}
					</button>
				</DropdownMenuItem>
			</form>
		</>
	)

	const avatar = user && (
		<span className="relative shrink-0">
			<Avatar
				style={{ backgroundColor: user.displayHexColor ?? undefined }}
				className="select-none size-6 max-phone:size-8 shrink-0 border border-line"
			>
				<AvatarImage src={avatarUrl} crossOrigin="anonymous" />
				<AvatarFallback className="text-2xs">{user.displayName.slice(0, 2).toUpperCase()}</AvatarFallback>
			</Avatar>
			{christmasCheer && (
				<SantaHat className="absolute -top-[27%] start-1/2 w-[110%] -translate-x-1/2 rtl:translate-x-1/2 -rotate-10 rtl:rotate-10 rtl:-scale-x-100" />
			)}
			{unseenChanges > 0 && (
				<span aria-hidden className="absolute -top-0.5 -inset-e-0.5 size-2 rounded-full bg-primary ring-2 ring-background" />
			)}
		</span>
	)

	const navBorderStyle = isOnServerDashboard && selectedServer?.color ? { borderBottomColor: selectedServer.color } : undefined

	const serverPicker =
		isOnServerDashboard &&
		selectedServer &&
		settings &&
		(settings.servers.length <= 1 ? (
			<span data-tour="server-name" className="fd-cond font-bold text-sm truncate">
				{selectedServer.displayName}
			</span>
		) : (
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<Button
						data-tour="server-name"
						size="sm"
						className={cn(
							'fd-sel font-semibold',
							selectedServer.color && 'fd-tint',
							isDesktop ? 'w-[190px]' : isMedium ? 'w-[150px]' : isSmall ? 'max-w-full' : 'w-[120px]',
						)}
						style={SettingsClient.serverTintStyle(selectedServer.color)}
					>
						<span className="truncate">{selectedServer.displayName}</span>
						<Icons.ChevronDown />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="start" className="min-w-[--radix-dropdown-menu-trigger-width] ">
					<ServerMenuItems servers={settings.servers} selectedServerId={selectedServer.id} />
				</DropdownMenuContent>
			</DropdownMenu>
		))

	const statusCluster = (
		<>
			{simulate && !isSmall && (
				<div className="flex items-center gap-1 shrink-0">
					<span className="text-sm font-medium">{tr.text(APP_Msgs.simulating())}</span>
					<Button size="icon-sm" variant="ghost" onClick={() => setSimulate(false)}>
						<Icons.X />
					</Button>
				</div>
			)}
			{wsStatus === 'closed' && (
				<span className="fd-badge fd-badge-dng hidden md:inline-flex">
					<Spinner className="size-3" />
					{tr.text(APP_Msgs.disconnectedFromServer())}
				</span>
			)}
			{(wsStatus === 'reconnecting' || wsStatus === 'pending') && (
				<div title={tr.text(APP_Msgs.connectingToServer())}>
					<Spinner />
				</div>
			)}
			{flags.displayWsClientId && config && (
				<span className="text-xs cursor-pointer" onClick={() => void Clipboard.copy(config.wsClientId, config.wsClientId)}>
					{config.wsClientId}
				</span>
			)}
		</>
	)

	if (isSmall) {
		return (
			<nav className="fd-nav gap-2 px-2" style={navBorderStyle}>
				<PhoneMenu
					open={openState !== null}
					onOpenChange={onPrimaryDropdownOpenChange}
					pageItems={pageMenuItems(pageLinks)}
					onExploreLayers={openExploreLayers}
					onExploreLayersIntent={() => setExploreLayersMounted(true)}
					serverName={selectedServer?.displayName}
					squadServerKey={isOnServerDashboard ? squadServerKey : undefined}
					serverColor={selectedServer?.color ?? null}
					globalLinks={settings?.navLinks}
					serverLinks={serverNavLinks}
				>
					{userMenuContent}
				</PhoneMenu>
				{isOnServerDashboard && selectedServer && settings && settings.servers.length > 1 ? (
					<div className="flex min-w-0 flex-1">{serverPicker}</div>
				) : (
					<span data-tour="server-name" className="fd-cond font-bold text-base truncate min-w-0 flex-1">
						{isOnServerDashboard && selectedServer ? selectedServer.displayName : <CurrentPageTitle links={pageLinks} />}
					</span>
				)}
				{statusCluster}
				{isOnServerDashboard && squadServerKey && <ServerActionsDropdown stores={{ squadServer: squadServerKey }} iconOnly />}
				<ExploreLayersDialog mounted={exploreLayersMounted} open={exploreLayersOpen} onOpenChange={setExploreLayersOpen} />
				{avatar}
			</nav>
		)
	}

	return (
		<nav className="fd-nav gap-3 px-2.5" style={navBorderStyle}>
			<TSR.Link
				to="/about"
				aria-label={tr.text(APP_Msgs.about())}
				className="shrink-0 grid place-items-center pointer-coarse:size-(--ctl)"
			>
				<LogoMark className="size-6" />
			</TSR.Link>
			{/* on the dashboard's single-column layout the tab switcher takes over the "Server" nav slot at every width */}
			{showDashboardTabs && (
				<TabsList
					variant="seg"
					options={[
						{ value: 'layers', label: tr.text(APP_Msgs.dashboardLayersTab()) },
						{ value: 'activity', label: tr.text(APP_Msgs.dashboardActivityTab()) },
						{ value: 'charts', label: tr.text(APP_Msgs.dashboardChartsTab()) },
					]}
					active={activeDashboardTab}
					setActive={SquadServerClient.DashboardTabActions.setSide}
				/>
			)}
			<div ref={linksBoxRef} className="relative flex min-w-0 flex-1 items-center gap-3 overflow-x-clip">
				<div ref={linksMeasureRef} aria-hidden className="invisible absolute inset-s-0 top-0 flex w-max">
					{visibleLinks.map((link) => (
						<span key={link.key} className="fd-nav-link fd-nav-link-on">
							{link.label}
						</span>
					))}
					{[tr.text(APP_Msgs.navMore()), tr.text(APP_Msgs.navPages())].map((label) => (
						<Button key={label} variant="ghost" size="sm" tabIndex={-1}>
							{label}
							<Icons.ChevronDown className="size-2.5!" />
						</Button>
					))}
				</div>
				{inlineLinks.map((link) => (
					<NavLink key={link.key} to={link.to} params={link.params} search={link.search}>
						{link.label}
					</NavLink>
				))}
				{foldedLinks.length > 0 && (
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button variant="ghost" size="sm" className="shrink-0">
								{inlineLinks.length > 0 ? tr.text(APP_Msgs.navMore()) : tr.text(APP_Msgs.navPages())}
								<Icons.ChevronDown className="size-2.5!" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="start">
							{pageMenuItems(foldedLinks)}
							{mobileSwitchItem && inlineLinks.length === 0 && (
								<>
									<DropdownMenuSeparator />
									{mobileSwitchItem}
								</>
							)}
						</DropdownMenuContent>
					</DropdownMenu>
				)}
				<Button
					ref={linksTrailingRef}
					size={isMedium ? 'sm' : 'icon-sm'}
					className="shrink-0"
					title={isMedium ? undefined : tr.text(APP_Msgs.exploreLayers())}
					{...exploreLayersIntent}
					onClick={openExploreLayers}
				>
					<Icons.Map />
					{isMedium && tr.text(APP_Msgs.exploreLayers())}
				</Button>
			</div>
			<ExploreLayersDialog mounted={exploreLayersMounted} open={exploreLayersOpen} onOpenChange={setExploreLayersOpen} />
			{statusCluster}
			{isOnServerDashboard && squadServerKey && <ServerActionsDropdown stores={{ squadServer: squadServerKey }} iconOnly={!isDesktop} />}
			{isOnServerDashboard && squadServerKey && <JoinServerButton serverId={squadServerKey.serverId} />}
			{settings && <NavLinksDropdown globalLinks={settings.navLinks} serverLinks={serverNavLinks} />}
			{serverPicker}
			{user && (
				<DropdownMenu modal={false} open={openState !== null} onOpenChange={onPrimaryDropdownOpenChange}>
					<DropdownMenuTrigger asChild>
						<button
							type="button"
							aria-label={tr.text(unseenChanges > 0 ? CL_Msgs.accountMenuUnseen(unseenChanges) : APP_Msgs.userMenu())}
							className="grid place-items-center rounded-full pointer-coarse:size-(--ctl) hover:cursor-pointer focus-visible:outline-2 focus-visible:outline-pri-hi"
						>
							{avatar}
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end">{userMenuContent}</DropdownMenuContent>
				</DropdownMenu>
			)}
		</nav>
	)
}

function CurrentPageTitle(props: { links: PageLink[] }) {
	const pathname = TSR.useRouterState({ select: (s) => s.location.pathname })
	const link = props.links.find((l) => pathname.startsWith(l.to.replace('/$serverId', '')))
	return link?.label ?? tr.text(APP_Msgs.productName())
}

function ServerMenuItems(props: {
	servers: { id: string; displayName: string; enabled: boolean; broken?: boolean; color: string | null }[]
	selectedServerId: string
}) {
	return (
		<>
			{props.servers
				.filter((server) => server.id !== props.selectedServerId)
				.map((server) => (
					<DropdownMenuItem
						className={cn('cursor-pointer', server.color && 'fd-tint')}
						style={SettingsClient.serverTintStyle(server.color)}
						asChild
						key={server.id}
					>
						<TSR.Link disabled={!server.enabled || server.broken} to="/servers/$serverId" params={{ serverId: server.id }}>
							{server.displayName} <Icons.Dot className={cn(server.enabled ? 'text-ok' : 'text-danger')} />
						</TSR.Link>
					</DropdownMenuItem>
				))}
		</>
	)
}

// A button rather than a link: the url is fetched on the click (the lookups are rate-limited per server), so
// there is nothing to put in an href beforehand. Shown whenever an integration is configured, since finding out
// that a server cannot be resolved costs the same request the click would spend.
function JoinServerButton(props: { serverId: string; asMenuItem?: boolean }) {
	const joinLinkEnabled = Zus.useStore(ConfigClient.Store, ConfigClient.Sel.joinLinkEnabled)
	const isSandbox = Zus.useStore(
		SettingsClient.PublicSettingsStore,
		(s) => !!s?.servers.find((server) => server.id === props.serverId)?.sandbox,
	)
	const joinServer = SquadServerClient.useJoinServer()
	if (!joinLinkEnabled || isSandbox) return null

	const label = tr.text(SS_Msgs.joinServer())
	if (props.asMenuItem) {
		return (
			<DropdownMenuItem disabled={joinServer.isPending} onClick={() => joinServer.mutate(props.serverId)}>
				<Icons.Gamepad2 />
				{label}
			</DropdownMenuItem>
		)
	}
	return (
		<Tooltip help>
			<TooltipTrigger asChild>
				<Button
					variant="ghost"
					size="icon-sm"
					className="shrink-0"
					aria-label={label}
					disabled={joinServer.isPending}
					onClick={() => joinServer.mutate(props.serverId)}
				>
					{joinServer.isPending ? <Spinner /> : <Icons.Gamepad2 />}
				</Button>
			</TooltipTrigger>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	)
}

// The switch is presentational: the menu item owns the toggle so it also responds to keyboard selection, and
// preventing the default select keeps the menu open across flips.
// only for a user who can write flags or notes, since those are the only requests the token is used for
function BmTokenMenuItem(props: { open: boolean; onOpenChange: (open: boolean) => void; onLinkSteam: () => void }) {
	const bmEnabled = Zus.useStore(ConfigClient.Store, ConfigClient.Sel.battlemetricsEnabled)
	const flagsDenied = RbacClient.useAccess('battlemetrics.updateFlags')
	const notesDenied = RbacClient.useAccess('battlemetrics.addNote')
	if (!bmEnabled || (flagsDenied && notesDenied)) return null
	return (
		<BmTokenDialog open={props.open} onOpenChange={props.onOpenChange} onLinkSteam={props.onLinkSteam}>
			<DropdownMenuItem onClick={() => props.onOpenChange(true)}>
				<Icons.KeyRound />
				{tr.text(BM_Msgs.tokenMenuItem())}
			</DropdownMenuItem>
		</BmTokenDialog>
	)
}

function NormalizeTeamsToggle() {
	const displayTeamsNormalized = Zus.useStore(ClientOnlySettings.Store, (s) => s.displayTeamsNormalized)
	return (
		<DropdownMenuItem
			role="menuitemcheckbox"
			aria-checked={displayTeamsNormalized}
			className="justify-between gap-4"
			title={tr.text(APP_Msgs.normalizeTeamsHint())}
			onSelect={(e) => {
				e.preventDefault()
				ClientOnlySettings.Actions.setDisplayTeamsNormalized(!displayTeamsNormalized)
			}}
		>
			<span className="flex items-center gap-2">
				<Icons.ArrowLeftRight />
				{tr.text(APP_Msgs.normalizeTeams())}
			</span>
			<Switch checked={displayTeamsNormalized} tabIndex={-1} className="pointer-events-none" />
		</DropdownMenuItem>
	)
}

// only offered while some running plugin has a client, since nothing else puts plugin UI on a page
function HidePluginUiToggle() {
	const hasPluginUi = Zus.useStore(PluginsClient.Store, (s) => s.plugins.some((p) => p.status === 'active' && p.hasClient))
	const hidden = Zus.useStore(ClientOnlySettings.Store, (s) => s.pluginUiDisabled)
	if (!hasPluginUi && !hidden) return null
	return (
		<DropdownMenuItem
			role="menuitemcheckbox"
			aria-checked={hidden}
			className="justify-between gap-4"
			title={tr.text(APP_Msgs.hidePluginUiHint())}
			onSelect={(e) => {
				e.preventDefault()
				ClientOnlySettings.Actions.setPluginUiDisabled(!hidden)
			}}
		>
			<span className="flex items-center gap-2">
				<Icons.Puzzle />
				{tr.text(APP_Msgs.hidePluginUi())}
			</span>
			<Switch checked={hidden} tabIndex={-1} className="pointer-events-none" />
		</DropdownMenuItem>
	)
}

// only offered in December, or when the christmasCheer feature flag is on
function ChristmasCheerToggle() {
	const available = Christmas.useAvailable()
	const disabled = Zus.useStore(ClientOnlySettings.Store, (s) => s.christmasCheerDisabled)
	if (!available) return null
	return (
		<DropdownMenuItem
			role="menuitemcheckbox"
			aria-checked={!disabled}
			className="justify-between gap-4"
			title={tr.text(APP_Msgs.christmasCheerHint())}
			onSelect={(e) => {
				e.preventDefault()
				ClientOnlySettings.Actions.setChristmasCheerDisabled(!disabled)
			}}
		>
			<span className="flex items-center gap-2">
				<Icons.Snowflake />
				{tr.text(APP_Msgs.christmasCheer())}
			</span>
			<Switch checked={!disabled} tabIndex={-1} className="pointer-events-none" />
		</DropdownMenuItem>
	)
}

// the explore frame is scoped to the selected server, since its pool filters and repeat-rule constraints come from that
// server's settings. Switching servers therefore builds a fresh instance and drops the previous one, rather than leaving
// the dialog constrained by the server the page happened to load with
function ExploreLayersDialog(props: { mounted: boolean; open: boolean; onOpenChange: (open: boolean) => void }) {
	// the frame stays once mounted, so the dialog reopens where it was left
	if (!props.mounted) return null
	return <ExploreLayersDialogBody open={props.open} onOpenChange={props.onOpenChange} />
}

// waits as StartActivityInteraction's intent preload does, so a pointer sweeping past does nothing. Keyboard focus is
// deliberate and counts at once.
const HOVER_INTENT_DELAY_MS = 150
function useHoverIntent(onIntent: () => void) {
	const timer = React.useRef<number | null>(null)
	React.useEffect(
		() => () => {
			if (timer.current !== null) clearTimeout(timer.current)
		},
		[],
	)
	return {
		onPointerEnter: () => {
			if (timer.current !== null) return
			timer.current = window.setTimeout(() => {
				timer.current = null
				onIntent()
			}, HOVER_INTENT_DELAY_MS)
		},
		onPointerLeave: () => {
			if (timer.current === null) return
			clearTimeout(timer.current)
			timer.current = null
		},
		onFocus: onIntent,
	}
}

function ExploreLayersDialogBody(props: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const input = SelectLayersFrame.createInput({ sharedInstanceId: EXPLORE_LAYERS_FRAME_INSTANCE_ID })
	const frameKey = useFrameLifecycle(SelectLayersFrame.frame, { input, equalityFn: Obj.deepEqual })
	useFrameTeardownOnUnmount(frameKey)

	return (
		<SelectLayersDialog
			stores={{ selectLayers: frameKey }}
			open={props.open}
			onOpenChange={props.onOpenChange}
			title={tr.text(APP_Msgs.layersDialogTitle())}
			pinMode="layers"
		/>
	)
}

// The phone top bar's one menu: pages, Explore Layers, the server's actions and links, the account
// items, and the way to the desktop site. Controlled by the shared openState so the appended user-menu dialogs
// keep it open.
function PhoneMenu(props: {
	open: boolean
	onOpenChange: (open: boolean) => void
	pageItems: React.ReactNode
	onExploreLayers: () => void
	onExploreLayersIntent: () => void
	serverName?: string
	squadServerKey?: SquadServerFrame.Key
	serverColor: string | null
	globalLinks?: { label: string; url: string }[]
	serverLinks?: { label: string; url: string }[]
	children?: React.ReactNode
}) {
	const hasLinks = (props.globalLinks?.length ?? 0) + (props.serverLinks?.length ?? 0) > 0
	return (
		<DropdownMenu modal={false} open={props.open} onOpenChange={props.onOpenChange}>
			<DropdownMenuTrigger asChild>
				<Button variant="ghost" size="icon-sm" className="shrink-0">
					<Icons.Menu />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent
				align="start"
				sideOffset={0}
				className="w-[290px] max-w-[calc(100vw-32px)] h-[calc(100dvh-var(--nav-h))] overflow-y-auto rounded-none border-s-0 border-b-0"
			>
				<DropdownMenuLabel>{tr.text(APP_Msgs.navPages())}</DropdownMenuLabel>
				{props.pageItems}
				<DropdownMenuSeparator />
				<DropdownMenuItem className="cursor-pointer" onFocus={props.onExploreLayersIntent} onClick={props.onExploreLayers}>
					<Icons.Map />
					{tr.text(APP_Msgs.exploreLayers())}
				</DropdownMenuItem>
				{props.serverName && props.squadServerKey && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuLabel
							className={cn('truncate', props.serverColor && 'fd-tint')}
							style={SettingsClient.serverTintStyle(props.serverColor)}
						>
							{props.serverName}
						</DropdownMenuLabel>
						<DropdownMenuAccordion label={tr.text(SS_Msgs.serverActions())}>
							<ServerActionMenuItems stores={{ squadServer: props.squadServerKey }} slots={dropdownMenuSlots} />
						</DropdownMenuAccordion>
						<JoinServerButton serverId={props.squadServerKey.serverId} asMenuItem />
						{hasLinks && (
							<DropdownMenuAccordion label={tr.text(APP_Msgs.navLinks())}>
								<NavLinkItems globalLinks={props.globalLinks} serverLinks={props.serverLinks} />
							</DropdownMenuAccordion>
						)}
					</>
				)}
				{props.children && (
					<>
						<DropdownMenuSeparator />
						{props.children}
					</>
				)}
				<DropdownMenuSeparator />
				<DropdownMenuItem onClick={() => SiteMode.Actions.setMode('desktop')}>
					<Icons.Monitor />
					{tr.text(APP_Msgs.switchToDesktopSite())}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function NavLinkItems({
	globalLinks,
	serverLinks,
}: {
	globalLinks?: { label: string; url: string }[]
	serverLinks?: { label: string; url: string }[]
}) {
	const hasGlobal = globalLinks && globalLinks.length > 0
	const hasServer = serverLinks && serverLinks.length > 0
	return (
		<>
			{hasGlobal &&
				globalLinks.map((link) => (
					<DropdownMenuItem key={link.url} asChild className="cursor-pointer">
						<a href={link.url} target="_blank" rel="noopener noreferrer">
							<NavLinkFavicon url={link.url} />
							{link.label}
						</a>
					</DropdownMenuItem>
				))}
			{hasGlobal && hasServer && <DropdownMenuSeparator />}
			{hasServer &&
				serverLinks.map((link) => (
					<DropdownMenuItem key={link.url} asChild className="cursor-pointer">
						<a href={link.url} target="_blank" rel="noopener noreferrer">
							<NavLinkFavicon url={link.url} />
							{link.label}
						</a>
					</DropdownMenuItem>
				))}
		</>
	)
}

function NavLinksDropdown({
	globalLinks,
	serverLinks,
}: {
	globalLinks?: { label: string; url: string }[]
	serverLinks?: { label: string; url: string }[]
}) {
	const hasGlobal = globalLinks && globalLinks.length > 0
	const hasServer = serverLinks && serverLinks.length > 0
	if (!hasGlobal && !hasServer) return null

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="ghost" size="icon-sm" className="shrink-0" title={tr.text(APP_Msgs.navLinks())}>
					<Icons.Link2 />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<NavLinkItems globalLinks={globalLinks} serverLinks={serverLinks} />
			</DropdownMenuContent>
		</DropdownMenu>
	)
}

function NavLinkFavicon({ url }: { url: string }) {
	const [errored, setErrored] = React.useState(false)
	if (errored) return <Icons.ExternalLink className="shrink-0" />
	// the light tile keeps dark icons such as GitHub's visible on the dark theme
	return (
		<span className="flex size-4 shrink-0 items-center justify-center rounded-[3px] dark:bg-white">
			<img src={navLinkIconUrl(url)} alt="" className="size-3.5" onError={() => setErrored(true)} />
		</span>
	)
}

function navLinkIconUrl(url: string) {
	return `${AR.link('/nav-link-icon')}?url=${encodeURIComponent(url)}`
}

const NavLink: typeof TSR.Link = (props) => {
	return (
		<TSR.Link
			activeProps={{ className: cn('fd-nav-link', 'fd-nav-link-on', props.className) }}
			preload="intent"
			className={cn('fd-nav-link', props.className)}
			{...props}
		>
			{props.children}
		</TSR.Link>
	)
}
