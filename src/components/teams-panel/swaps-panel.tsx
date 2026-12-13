import * as TSR from '@tanstack/react-router'
import * as Icons from 'lucide-react'
import React from 'react'

import { PermissionDeniedTooltip } from '@/components/permission-denied-tooltip'
import { PlayerName } from '@/components/player-name'
import { MatchTeamDisplay } from '@/components/teams-display'
import { teamCountsAfterSwap } from '@/components/teams-panel/teams-panel.helpers'
import type { TeamswapsHelpWindowProps } from '@/components/teamswaps-help-window.helpers'
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
	AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { ButtonGroup } from '@/components/ui/button-group'
import { OpenWindowInteraction } from '@/components/ui/draggable-window'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip.tsx'
import type * as ChatPrt from '@/frame-partials/chat.partial'
import * as ServerSettingsPrt from '@/frame-partials/server-settings.partial'
import type * as SquadServerFrame from '@/frames/squad-server.frame'
import * as MapUtils from '@/lib/map-utils'
import { useNow } from '@/lib/react'
import { cn } from '@/lib/utils.ts'
import * as Zus from '@/lib/zustand'
import * as SM_Msgs from '@/messages/squad.messages'
import * as TSW_Msgs from '@/messages/teamswaps.messages'
import * as UI_Msgs from '@/messages/ui.messages'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import type * as MH from '@/models/match-history.models'
import * as SETTINGS from '@/models/settings.models'
import * as SM from '@/models/squad.models'
import * as TSWCB from '@/models/teamswap-counterbalance.models'
import * as RBAC from '@/rbac.models.ts'
import * as MatchHistoryClient from '@/systems/match-history.client'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsNav from '@/systems/settings-nav.client'
import * as TSWClient from '@/systems/teamswaps.client'
import * as UPClient from '@/systems/user-presence.client'

function TeamsAfterSwap(props: { leftTeam: MH.NormedTeamId; rightTeam: MH.NormedTeamId; stores: SquadServerFrame.KeyProp }) {
	const counts = Zus.useStore(
		props.stores.squadServer!,
		MatchHistoryClient.currentMatch$(props.stores.squadServer!.serverId),
		teamCountsAfterSwap,
	)
	return (
		<div className="flex flex-col items-center">
			<span className="text-xs text-text-3">{tr.text(SM_Msgs.teamsAfterSwap())}</span>
			<span className="inline-flex font-mono">
				<span>{counts[props.leftTeam]}</span>v<span>{counts[props.rightTeam]}</span>
			</span>
		</div>
	)
}

export function SwapsPanel({
	className,
	leftTeam,
	rightTeam,
	stores,
}: {
	className?: string
	leftTeam: MH.NormedTeamId
	rightTeam: MH.NormedTeamId
	stores: SquadServerFrame.KeyProp
}) {
	const canExecute = Zus.useStore(stores.squadServer!, TSWClient.Sel.canExecuteSavedTeamswaps)
	const swapsModified = Zus.useStore(stores.squadServer!, TSWClient.Sel.swapsModified)
	const [isEditing, setIsEditing] = UPClient.useEditingTeamswapsState(stores.squadServer!.serverId)
	const numEditors = Zus.useStore(UPClient.Store, (s) => s.teamswapEditors.size)
	const [forceSave, setForceSave] = React.useState(false)
	const startEditingDenied = RbacClient.usePermsCheck(RBAC.perm('squad-server:manage-players', { serverId: stores.squadServer!.serverId }))

	const handleFinishOrSave = () => {
		const shouldSave = swapsModified && (numEditors <= 1 || forceSave)
		// clears teamswap editing across all of this user's clients via the presence reducer fan-out
		setIsEditing(false)
		if (shouldSave) {
			TSWClient.Actions.save(stores)
		}
		setForceSave(false)
	}

	const saveButtonLabel = tr.text(
		forceSave ? UI_Msgs.forceSave() : numEditors <= 1 && swapsModified ? UI_Msgs.save() : UI_Msgs.finishEditing(),
	)

	return (
		<div data-tour="swaps-panel" className={cn('grid grid-cols-[1fr_auto_1fr] items-start divide-x divide-line', className)}>
			<TeamSwapsDisplay teamId={leftTeam} className="pe-2" stores={stores} />
			<div className="flex flex-col items-center gap-1 px-2">
				<div className="flex items-center gap-1">
					<Tooltip help>
						<TooltipTrigger asChild>
							<Button
								variant="ghost"
								size="icon-sm"
								disabled={!isEditing || !swapsModified}
								onClick={() => TSWClient.Actions.revertToSaved(stores)}
							>
								<Icons.Undo2 className="rtl:-scale-x-100" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{tr.text(SM_Msgs.revertToSaved())}</TooltipContent>
					</Tooltip>
					{isEditing ? (
						<ButtonGroup>
							<Tooltip help>
								<TooltipTrigger asChild>
									<Button size="icon-sm" variant={forceSave ? 'destructive' : 'default'} onClick={() => setForceSave(!forceSave)}>
										<Icons.Sword />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{tr.text(SM_Msgs.toggleForceSaveHint())}</TooltipContent>
							</Tooltip>
							<Button data-tour="swaps-save" size="sm" variant={forceSave ? 'destructive' : 'primary'} onClick={handleFinishOrSave}>
								{saveButtonLabel}
							</Button>
						</ButtonGroup>
					) : (
						<PermissionDeniedTooltip denied={startEditingDenied}>
							<Button size="sm" disabled={!!startEditingDenied} onClick={() => setIsEditing(true)}>
								<Icons.Edit />
								{tr.text(SM_Msgs.startEditing())}
							</Button>
						</PermissionDeniedTooltip>
					)}
					<AlertDialog>
						<AlertDialogTrigger asChild>
							<Button data-tour="swaps-execute" size="sm" className="text-[#ef7c7a]" disabled={!canExecute || numEditors > 0}>
								{tr.text(SM_Msgs.swapNowLabel())}
							</Button>
						</AlertDialogTrigger>
						<AlertDialogContent>
							<AlertDialogHeader>
								<AlertDialogTitle>{tr.text(SM_Msgs.executeSwapsTitle())}</AlertDialogTitle>
								<AlertDialogDescription>{tr.text(SM_Msgs.executeSwapsBlurb())}</AlertDialogDescription>
							</AlertDialogHeader>
							<AlertDialogFooter>
								<AlertDialogCancel>{tr.text(SM_Msgs.cancel())}</AlertDialogCancel>
								<AlertDialogAction
									submitChord
									className={buttonVariants({ variant: 'destructive' })}
									onClick={() => TSWClient.Actions.executeTeamswaps(stores)}
								>
									{tr.text(SM_Msgs.swapNowLabel())}
								</AlertDialogAction>
							</AlertDialogFooter>
						</AlertDialogContent>
					</AlertDialog>
					<OpenWindowInteraction
						windowId={WINDOW_ID.enum['teamswaps-help']}
						windowProps={{} satisfies TeamswapsHelpWindowProps}
						preload="intent"
						render={({ ref, ...props }: { ref?: React.Ref<HTMLButtonElement> } & React.ButtonHTMLAttributes<HTMLButtonElement>) => (
							<Button ref={ref} variant="ghost" size="icon-sm" title={tr.text(SM_Msgs.help())} {...props}>
								<Icons.CircleHelp />
							</Button>
						)}
					/>
				</div>
				<CounterbalanceSwitch stores={stores} />
				<CounterbalanceCountdown stores={stores} />
				<TeamsAfterSwap leftTeam={leftTeam} rightTeam={rightTeam} stores={stores} />
			</div>
			<TeamSwapsDisplay teamId={rightTeam} align="end" className="ps-2" stores={stores} />
		</div>
	)
}

const ENABLED_PATH = TSWCB.ENABLED_SETTING_PATH.join('.')

export function CounterbalanceSwitch({ stores }: { stores: SquadServerFrame.KeyProp }) {
	const serverId = stores.squadServer!.serverId
	const enabled = Zus.useStore(stores.squadServer!, (s) => ServerSettingsPrt.Sel.saved(s).teamswapCounterbalance.enabled)
	const writeDenied = RbacClient.usePermsCheck(SETTINGS.Grants.writeServerSettingsPaths(serverId, [ENABLED_PATH]))
	const canReadSettings = RbacClient.useServerSettingsAccess(serverId).canRead
	const id = React.useId()
	return (
		<div className="flex items-center gap-1.5">
			<PermissionDeniedTooltip denied={writeDenied}>
				<Switch
					id={id}
					checked={enabled}
					disabled={!!writeDenied}
					onCheckedChange={(next) => void TSWClient.Actions.setCounterbalanceEnabled(stores, next)}
				/>
			</PermissionDeniedTooltip>
			<Tooltip help>
				<TooltipTrigger asChild>
					<Label htmlFor={id} className="inline-flex cursor-pointer items-center gap-1 text-xs">
						<Icons.Scale className="size-3.5 text-info" />
						{tr.text(TSW_Msgs.counterbalance())}
					</Label>
				</TooltipTrigger>
				<TooltipContent>{tr.text(TSW_Msgs.counterbalanceHint())}</TooltipContent>
			</Tooltip>
			{canReadSettings && (
				<TSR.Link
					to="/settings"
					hash={SettingsNav.serverSettingAnchor(serverId, 'teamswapCounterbalance')}
					className="text-text-3 hover:text-text"
					title={tr.text(TSW_Msgs.counterbalanceRules())}
					aria-label={tr.text(TSW_Msgs.counterbalanceRules())}
				>
					<Icons.SlidersHorizontal className="size-3.5" />
				</TSR.Link>
			)}
		</div>
	)
}

// the server's pending re-pick of the saved counterbalance swaps, shown only while one is due
export function CounterbalanceCountdown({ stores }: { stores: SquadServerFrame.KeyProp }) {
	const dueAt = Zus.useStore(stores.squadServer!, TSWClient.Sel.counterbalanceDueAt)
	if (dueAt === null) return null
	return <CounterbalanceCountdownLine dueAt={dueAt} stores={stores} />
}

function CounterbalanceCountdownLine({ dueAt, stores }: { dueAt: number; stores: SquadServerFrame.KeyProp }) {
	const serverId = stores.squadServer!.serverId
	const now = useNow(1000)
	const counts = Zus.useStore(stores.squadServer!, TSWClient.Sel.savedTeamCounts)
	const denied = RbacClient.useAccess('teamswaps.counterbalanceNow', { serverId })
	const seconds = Math.max(0, Math.ceil((dueAt - now) / 1000))
	const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
	return (
		<div className="flex flex-wrap items-center justify-center gap-1 text-xs">
			<Tooltip help>
				<TooltipTrigger asChild>
					<span role="timer" className="inline-flex items-center gap-1 tabular-nums text-warn">
						<Icons.Timer className="size-3.5" />
						{tr.text(TSW_Msgs.counterbalanceRepickIn(time))}
					</span>
				</TooltipTrigger>
				<TooltipContent>
					{tr.richText(
						TSW_Msgs.counterbalanceRepickReason(
							<MatchTeamDisplay teamId="A" stores={stores} />,
							counts.A,
							<MatchTeamDisplay teamId="B" stores={stores} />,
							counts.B,
						),
					)}
				</TooltipContent>
			</Tooltip>
			<PermissionDeniedTooltip denied={denied}>
				<Button size="sm" variant="ghost" disabled={!!denied} onClick={() => void TSWClient.Actions.counterbalanceNow(stores)}>
					{tr.text(TSW_Msgs.counterbalanceRepickNow())}
				</Button>
			</PermissionDeniedTooltip>
			<PermissionDeniedTooltip denied={denied}>
				<Button
					size="sm"
					variant="ghost"
					disabled={!!denied}
					title={tr.text(TSW_Msgs.counterbalanceSkipHint())}
					onClick={() => void TSWClient.Actions.skipCounterbalance(stores)}
				>
					{tr.text(TSW_Msgs.counterbalanceSkip())}
				</Button>
			</PermissionDeniedTooltip>
		</div>
	)
}

function TeamSwapsDisplay(props: {
	teamId: MH.NormedTeamId
	align?: 'start' | 'end'
	className?: string
	stores: SquadServerFrame.KeyProp
}) {
	const swaps = Zus.useStore(props.stores.squadServer!, (frameState: TSWClient.Store & ChatPrt.Store) =>
		TSWClient.Sel.swapsToTeamEnrichedWithMutations(frameState, props.teamId),
	)

	const hasLocal = [...swaps.values()].some((s) => !s.mutation.removed)
	const alignEnd = props.align === 'end'

	return (
		<div className={cn('flex flex-col gap-0.5', alignEnd && 'items-end', props.className)}>
			<h3 className="text-sm">
				{tr.text(SM_Msgs.swapsToCurrent())} <MatchTeamDisplay teamId={props.teamId} showAltTeamIndicator={true} stores={props.stores} />
			</h3>
			<div className={cn('flex flex-wrap items-center gap-1', alignEnd && 'justify-end')}>
				{swaps.size > 0 && <span className="text-xs text-text-3 shrink-0">({swaps.size})</span>}
				{swaps.size === 0 && <span className="text-text-3">{tr.text(SM_Msgs.noSwapsYet())}</span>}
				{MapUtils.mapToArray(swaps, (playerId, s) => (
					<SwapBadge swap={s} key={playerId} stores={props.stores} />
				))}
				{hasLocal && (
					<Button
						variant="ghost"
						size="icon-sm"
						className="shrink-0"
						onClick={() => TSWClient.Actions.clearTeamSwaps(props.stores, props.teamId)}
						title={tr.text(SM_Msgs.clearAllSwaps())}
					>
						<Icons.Trash2 />
					</Button>
				)}
			</div>
		</div>
	)
}

function SwapBadge(props: { swap: TSWClient.Sel.EnrichedTeamswapWithMutation; stores: SquadServerFrame.KeyProp }) {
	const { mutation, counterbalance } = props.swap
	const playerId = SM.PlayerIds.getPlayerId(props.swap.player.ids)
	const variant = mutation.added ? 'added' : mutation.removed ? 'removed' : 'secondary'

	return (
		<Badge
			data-tour="swap-badge"
			data-counterbalance={counterbalance ?? false}
			variant={variant}
			className="flex items-center gap-1 data-[counterbalance=true]:border data-[counterbalance=true]:border-dashed data-[counterbalance=true]:border-info"
			title={mutation.removed ? undefined : tr.text(SM_Msgs.middleClickDeleteSwap())}
			onMouseDown={(e) => {
				// prevent middle-click autoscroll
				if (e.button === 1) e.preventDefault()
			}}
			onAuxClick={(e) => {
				if (e.button !== 1 || mutation.removed) return
				TSWClient.Actions.removeSwap(props.stores, [playerId])
			}}
		>
			{counterbalance && (
				<Icons.Scale className="size-3 shrink-0 text-info" role="img" aria-label={tr.text(TSW_Msgs.counterbalanceSwap())} />
			)}
			<span className={mutation.removed ? 'line-through opacity-60' : undefined}>
				<PlayerName
					username={props.swap.player.ids.username ?? ''}
					tag={SM.PlayerIds.getTag(props.swap.player.ids)}
					tagClassName="font-light"
				/>
			</span>
			{!mutation.removed && (
				<button
					type="button"
					onClick={() => TSWClient.Actions.removeSwap(props.stores, [playerId])}
					className="ms-0.5 opacity-70 hover:opacity-100"
					title={tr.text(SM_Msgs.deleteSwapAction())}
				>
					<Icons.X className="size-2.5" />
				</button>
			)}
		</Badge>
	)
}
