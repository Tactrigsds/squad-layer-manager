import React from 'react'

import * as ChatPrt from '@/frame-partials/chat.partial'
import * as SquadServerFrame from '@/frames/squad-server.frame'
import { toast } from '@/lib/toast'
import * as Zus from '@/lib/zustand'
import * as SM_Msgs from '@/messages/squad.messages'
import type * as Tgt from '@/messages/target'
import * as TSW_Msgs from '@/messages/teamswaps.messages'
import * as SM from '@/models/squad.models'
import * as RBAC from '@/rbac.models'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'
import * as SquadServerClient from '@/systems/squad-server.client'
import * as TSWClient from '@/systems/teamswaps.client'
import * as TimeoutsClient from '@/systems/timeouts.client'
import * as UPClient from '@/systems/user-presence.client'

import { AddPlayerFlagsMenuItem } from './bm-flag-workflows'
import { AddNoteMenuItem } from './bm-note-workflows'
import { PermissionDeniedTooltip } from './permission-denied-tooltip'
import { contextMenuSlots, type MenuSlots, PlayerCopyIdsSub, PlayerOpenLinksSub, TimeoutDialogContent } from './player-context-menu-options'
import { CountActionCheckbox, ReasonPicker } from './reason-picker'
import { ContextMenuShortcut } from './ui/context-menu'
import { useAlertDialog, useCloseAlertDialog } from './ui/lazy-alert-dialog'

// When the selection is exactly one squad's full membership (and nothing else), returns that squad so the
// warn tags the squad; otherwise null (mixed/partial selection).
export function detectFullSquadSelection(
	selectedIds: SM.PlayerId[],
	players: SM.Player[],
	squads: SM.UniqueSquad[],
): SM.UniqueSquad | null {
	if (selectedIds.length === 0) return null
	const first = SM.PlayerIds.find(players, (p) => p.ids, selectedIds[0])
	if (!first || first.squadId === null || first.teamId === null) return null
	const { squadId, teamId } = first
	for (const id of selectedIds) {
		const p = SM.PlayerIds.find(players, (p) => p.ids, id)
		if (!p || p.squadId !== squadId || p.teamId !== teamId) return null
	}
	const memberCount = players.filter((p) => p.squadId === squadId && p.teamId === teamId).length
	if (memberCount !== selectedIds.length) return null
	return squads.find((s) => s.squadId === squadId && s.teamId === teamId) ?? null
}

export default function PlayerBulkContextMenuOptions({
	playerIds,
	stores,
	slots = contextMenuSlots,
}: {
	playerIds: SM.PlayerId[]
	stores: SquadServerFrame.KeyProp
	slots?: MenuSlots
}) {
	const { Item, Label, Separator } = slots
	const openDialog = useAlertDialog()
	const closeDialog = useCloseAlertDialog()

	const removePlayersFromSquadMutation = SquadServerClient.useRemovePlayersFromSquadMutation()
	const serverId = stores.squadServer.serverId
	const killMutation = SquadServerClient.useKillMutation()
	const kickMutation = SquadServerClient.useKickPlayersMutation()
	const timeoutMutation = TimeoutsClient.useTimeoutPlayerMutation()
	const warnPlayersMutation = SquadServerClient.useWarnPlayersMutation()
	const maxTimeout = TimeoutsClient.useMaxTimeout(serverId)
	const killReasonRequired = SettingsClient.useReasonRequired('kill')
	const kickReasonRequired = SettingsClient.useReasonRequired('kick')
	const timeoutReasonRequired = SettingsClient.useReasonRequired('timeout')
	const removeReasonRequired = SettingsClient.useReasonRequired('remove-from-squad')
	// holds the latest custom-reason input value; the alert dialog only resolves a button id, so we read the
	// reason from here rather than the (unmounting) DOM input when the dialog confirms
	const customReasonRef = React.useRef('')
	// same mechanism for the preset-reason pick in the action confirmation dialogs; reset on each dialog open
	const presetReasonRef = React.useRef('')
	// whether the kick or timeout being confirmed counts against the players
	const countedRef = React.useRef(true)
	const timeoutDurationRef = React.useRef('')

	const manageDenied = RbacClient.usePermsCheck(RBAC.perm('squad-server:manage-players', { serverId: serverId }))
	const warnDenied = RbacClient.usePermsCheck(RBAC.perm('squad-server:warn-players', { serverId: serverId }))
	const kickDenied = RbacClient.usePermsCheck(RBAC.perm('squad-server:kick-players', { serverId: serverId }))
	const timeoutDenied = RbacClient.usePermsCheck(SM.Grants.anyTimeout(serverId))
	const canSwapNow = Zus.useStore(stores.squadServer, TSWClient.Sel.canSwapNow(playerIds))
	const canQueue = Zus.useStore(stores.squadServer, TSWClient.Sel.someCanQueue(playerIds))

	// when the selection is exactly one full squad, the warn action targets the squad details window and the
	// menu item reads "Warn Squad"; otherwise it routes to the server activity "selected" warn box
	const fullSquad = Zus.useStore(stores.squadServer, (chatStore: ChatPrt.Store) => {
		return detectFullSquadSelection(playerIds, ChatPrt.Sel.players(chatStore), ChatPrt.Sel.squads(chatStore))
	})

	const msgTarget = { kind: 'players', count: playerIds.length } as const satisfies Tgt.Target

	// scrollable list of the selected players' usernames, shown in the swap/kill confirmation dialogs so
	// the admin can see exactly who is affected
	function selectedPlayerList() {
		// recent rather than live, so a player who dropped since being selected is still named rather than
		// rendering as a bare id
		const players = ChatPrt.Sel.recentPlayers(Zus.getState(stores.squadServer))
		return (
			<ul className="max-h-48 space-y-0.5 overflow-y-auto rounded border bg-muted/30 p-2 text-sm">
				{playerIds.map((id) => {
					const p = SM.PlayerIds.find(players, (p) => p.ids, id)
					return (
						<li key={id} className="truncate">
							{p?.ids.usernameNoTag ?? p?.ids.username ?? id}
						</li>
					)
				})}
			</ul>
		)
	}

	async function swapNow() {
		const initialState = TSWClient.Sel.localState(Zus.getState(stores.squadServer))
		const initialTeams = new Map(playerIds.map((id) => [id, initialState.players.get(id)]))
		const unsubscribe = Zus.resolveReadStore(stores.squadServer).subscribe((state) => {
			const current = TSWClient.Sel.localState(state)
			if (playerIds.some((id) => current.players.get(id) !== initialTeams.get(id))) closeDialog()
		})
		try {
			await UPClient.Actions.withPlayerDialogue('SWITCHING_PLAYERS', async () => {
				const msg = tr.confirm(TSW_Msgs.swapNow(msgTarget))
				const result = await openDialog({
					title: msg.title,
					variant: 'destructive',
					description: msg.description,
					content: selectedPlayerList(),
					buttons: [{ id: 'confirm', label: msg.confirmLabel }],
				})
				if (result === 'dismissed') {
					toast.warning(...tr.toast(TSW_Msgs.swapCancelled(msgTarget)))
					return
				}
				if (result !== 'confirm') return
				TSWClient.Actions.swapNow(stores, playerIds)
			})
		} finally {
			unsubscribe()
		}
	}

	async function kill() {
		customReasonRef.current = ''
		presetReasonRef.current = ''
		await UPClient.Actions.withPlayerDialogue('SWITCHING_PLAYERS', async () => {
			const msg = tr.confirm(SM_Msgs.kill(msgTarget))
			const result = await openDialog({
				title: msg.title,
				variant: 'destructive',
				description: msg.description,
				content: (
					<div className="grid gap-3 py-2">
						{selectedPlayerList()}
						<ReasonPicker
							action="kill"
							presetRef={presetReasonRef}
							customRef={customReasonRef}
							required={killReasonRequired}
							squadName={fullSquad?.squadName}
						/>
					</div>
				),
				buttons: [{ id: 'confirm', label: msg.confirmLabel }],
			})
			if (result !== 'confirm') return
			const input = SquadServerClient.readReasonInput({
				action: 'kill',
				required: killReasonRequired,
				presetRef: presetReasonRef,
				customRef: customReasonRef,
			})
			if (!input) return
			// awaited inside withPlayerDialogue so the presence dialogue stays open until the kill settles
			const res = await killMutation.mutateAsync({ serverId, playerIds, squadName: fullSquad?.squadName, ...input })
			if (res.code !== 'ok') {
				toast.error(...tr.toast(SM_Msgs.killFailed('msg' in res && res.msg ? res.msg : res.code)))
				return
			}
			toast(...tr.toast(SM_Msgs.kill(msgTarget)))
		})
	}

	async function kick() {
		customReasonRef.current = ''
		presetReasonRef.current = ''
		countedRef.current = true
		await UPClient.Actions.withPlayerDialogue('SWITCHING_PLAYERS', async () => {
			const msg = tr.confirm(SM_Msgs.kick(msgTarget))
			const result = await openDialog({
				title: msg.title,
				variant: 'destructive',
				description: msg.description,
				content: (
					<div className="grid gap-3 py-2">
						{selectedPlayerList()}
						<ReasonPicker
							action="kick"
							presetRef={presetReasonRef}
							customRef={customReasonRef}
							required={kickReasonRequired}
							squadName={fullSquad?.squadName}
						/>
						<CountActionCheckbox countedRef={countedRef} />
					</div>
				),
				buttons: [{ id: 'confirm', label: msg.confirmLabel }],
			})
			if (result !== 'confirm') return
			const input = SquadServerClient.readReasonInput({
				action: 'kick',
				required: kickReasonRequired,
				presetRef: presetReasonRef,
				customRef: customReasonRef,
			})
			if (!input) return
			const res = await kickMutation.mutateAsync({
				serverId,
				playerIds,
				squadName: fullSquad?.squadName,
				counted: countedRef.current,
				...input,
			})
			if (res.code !== 'ok') {
				toast.error(...tr.toast(SM_Msgs.kickFailed('msg' in res && res.msg ? res.msg : res.code)))
				return
			}
			toast(...tr.toast(SM_Msgs.kick(msgTarget)))
		})
	}

	async function timeout() {
		timeoutDurationRef.current = ''
		customReasonRef.current = ''
		presetReasonRef.current = ''
		countedRef.current = true
		await UPClient.Actions.withPlayerDialogue('SWITCHING_PLAYERS', async () => {
			const msg = tr.confirm(SM_Msgs.timeout(msgTarget))
			const result = await openDialog({
				title: msg.title,
				variant: 'destructive',
				description: msg.description,
				content: (
					<div className="grid gap-3 py-2">
						{selectedPlayerList()}
						<TimeoutDialogContent
							durationRef={timeoutDurationRef}
							customReasonRef={customReasonRef}
							presetReasonRef={presetReasonRef}
							countedRef={countedRef}
							maxTimeout={maxTimeout}
							required={timeoutReasonRequired}
							squadName={fullSquad?.squadName}
						/>
					</div>
				),
				buttons: [{ id: 'confirm', label: msg.confirmLabel }],
			})
			if (result !== 'confirm') return
			const input = SquadServerClient.readReasonInput({
				action: 'timeout',
				required: timeoutReasonRequired,
				presetRef: presetReasonRef,
				customRef: customReasonRef,
			})
			if (!input) return
			await TimeoutsClient.timeoutPlayers(timeoutMutation.mutateAsync, {
				serverId,
				playerIds,
				durationText: timeoutDurationRef.current,
				maxTimeout,
				counted: countedRef.current,
				squadName: fullSquad?.squadName,
				...input,
			})
		})
	}

	async function removeFromSquad() {
		TSWClient.Actions.ensureViewingTeams(serverId)
		presetReasonRef.current = ''
		await UPClient.Actions.withPlayerDialogue('REMOVING_FROM_SQUAD', async () => {
			const msg = tr.confirm(SM_Msgs.removeFromSquad(msgTarget))
			const result = await openDialog({
				title: msg.title,
				description: msg.description,
				content: <ReasonPicker action="remove-from-squad" presetRef={presetReasonRef} required={removeReasonRequired} />,
				buttons: [{ id: 'confirm', label: msg.confirmLabel }],
			})
			if (result !== 'confirm') return
			const input = SquadServerClient.readReasonInput({
				action: 'remove-from-squad',
				required: removeReasonRequired,
				presetRef: presetReasonRef,
			})
			if (!input) return
			// one call for the whole batch: the server aggregates the resulting squad-leaves under a single app event
			// unwrap() keeps the presence dialogue open until it settles; the toast surfaces any error
			const [failedMessage, failedOpts] = tr.toast(SM_Msgs.removeFromSquadFailed(playerIds.length))
			await toast
				.promise(removePlayersFromSquadMutation.mutateAsync({ serverId, playerIds, presetReasonLabel: input.presetReasonLabel }), {
					loading: tr.text(SM_Msgs.removingFromSquad(playerIds.length)),
					success: tr.text(SM_Msgs.removedFromSquad(playerIds.length)),
					error: { message: failedMessage, ...failedOpts, richColors: true },
				})
				.unwrap()
				.catch(() => {})
		})
	}

	// a full-squad selection is warned as the squad, which tags the message with @Squad<id>
	async function warn() {
		customReasonRef.current = ''
		presetReasonRef.current = ''
		const msg = tr.confirm(SM_Msgs.warn({ ...msgTarget, fullSquad: !!fullSquad }))
		const result = await openDialog({
			title: msg.title,
			description: msg.description,
			content: (
				<div className="grid gap-3 py-2">
					<ReasonPicker
						action="warn"
						presetRef={presetReasonRef}
						customRef={customReasonRef}
						required
						squadName={fullSquad?.squadName}
					/>
					{selectedPlayerList()}
				</div>
			),
			buttons: [{ id: 'confirm', label: msg.confirmLabel }],
		})
		if (result !== 'confirm') return
		const input = SquadServerClient.readReasonInput({
			action: 'warn',
			required: true,
			presetRef: presetReasonRef,
			customRef: customReasonRef,
		})
		if (!input) return
		const res = await warnPlayersMutation.mutateAsync({
			serverId,
			playerIds,
			...input,
			taggedSquad: fullSquad ? { squadId: fullSquad.squadId, squadName: fullSquad.squadName, teamId: fullSquad.teamId } : undefined,
		})
		if (res.code !== 'ok') {
			toast.error(...tr.toast(SM_Msgs.warnFailed('msg' in res ? res.msg : res.code)))
			return
		}
		toast(...tr.toast(SM_Msgs.warned(msgTarget, input.presetReasonLabel)))
	}

	return (
		<>
			<Label>{tr.text(SM_Msgs.playersSelected(playerIds.length))}</Label>
			<Item onClick={() => SquadServerFrame.Actions.invertSelection(stores)}>
				{tr.text(SM_Msgs.invertSelection())}
				<ContextMenuShortcut>{SM_Msgs.shortcuts.invertBox.all}</ContextMenuShortcut>
			</Item>
			<Item onClick={() => SquadServerFrame.Actions.clearSelection(stores)}>{tr.text(SM_Msgs.clearSelection())}</Item>
			<Separator />
			<PermissionDeniedTooltip denied={manageDenied}>
				<Item onClick={() => TSWClient.Actions.swapNext(stores, playerIds)} disabled={!!manageDenied || !canQueue}>
					{tr.text(SM_Msgs.swapNextLabel())}
				</Item>
			</PermissionDeniedTooltip>
			<Separator />
			<PermissionDeniedTooltip denied={manageDenied}>
				<Item
					className="bg-destructive text-destructive-foreground space-x-1 focus:bg-danger"
					onClick={swapNow}
					disabled={!!manageDenied || !canSwapNow}
				>
					{tr.text(SM_Msgs.swapNowLabel())}
				</Item>
			</PermissionDeniedTooltip>
			<PermissionDeniedTooltip denied={manageDenied}>
				<Item
					className="bg-destructive text-destructive-foreground space-x-1 focus:bg-danger"
					onClick={kill}
					disabled={!!manageDenied || !canSwapNow}
				>
					{tr.text(SM_Msgs.killLabel())}
				</Item>
			</PermissionDeniedTooltip>
			<PermissionDeniedTooltip denied={kickDenied}>
				<Item
					className="bg-destructive text-destructive-foreground space-x-1 focus:bg-danger"
					onClick={kick}
					disabled={!!kickDenied || playerIds.length === 0}
				>
					{tr.text(SM_Msgs.kickLabel())}
				</Item>
			</PermissionDeniedTooltip>
			<PermissionDeniedTooltip denied={timeoutDenied}>
				<Item
					className="bg-destructive text-destructive-foreground space-x-1 focus:bg-danger"
					onClick={timeout}
					disabled={!!timeoutDenied || playerIds.length === 0}
				>
					{tr.text(SM_Msgs.timeoutLabel())}
				</Item>
			</PermissionDeniedTooltip>
			<PermissionDeniedTooltip denied={manageDenied}>
				<Item onClick={() => TSWClient.Actions.removeSwap(stores, playerIds)} disabled={!!manageDenied}>
					{tr.text(SM_Msgs.deleteSwapsLabel())}
				</Item>
			</PermissionDeniedTooltip>
			<Separator />
			<PlayerOpenLinksSub playerIds={playerIds} slots={slots} stores={stores} />
			<PlayerCopyIdsSub playerIds={playerIds} slots={slots} stores={stores} />
			<Separator />
			<PermissionDeniedTooltip denied={warnDenied}>
				<Item onClick={warn} disabled={!!warnDenied || playerIds.length === 0}>
					{fullSquad ? tr.text(SM_Msgs.warnSquadLabel()) : tr.text(SM_Msgs.warnLabel())}
				</Item>
			</PermissionDeniedTooltip>
			<AddPlayerFlagsMenuItem
				slots={slots}
				playerIds={playerIds}
				target={fullSquad ? { kind: 'squad', squadName: fullSquad.squadName, count: playerIds.length } : msgTarget}
			/>
			<AddNoteMenuItem
				slots={slots}
				playerIds={playerIds}
				target={fullSquad ? { kind: 'squad', squadName: fullSquad.squadName, count: playerIds.length } : msgTarget}
			/>
			<PermissionDeniedTooltip denied={manageDenied}>
				<Item onClick={removeFromSquad} disabled={!!manageDenied}>
					{tr.text(SM_Msgs.removeFromSquadLabel())}
				</Item>
			</PermissionDeniedTooltip>
		</>
	)
}
