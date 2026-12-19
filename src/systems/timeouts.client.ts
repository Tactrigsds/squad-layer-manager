import { useMutation } from '@tanstack/react-query'
import type React from 'react'

import * as ReactRx from '@/lib/react-rxjs'
import { toast } from '@/lib/toast'
import * as ZodUtils from '@/lib/zod-utils'
import * as SM_Msgs from '@/messages/squad.messages'
import type * as Tgt from '@/messages/target'
import type * as SM from '@/models/squad.models'
import * as RPC from '@/orpc.client'
import * as RBAC from '@/rbac.models'
import { tr } from '@/systems/messages.client'
import * as SquadServerClient from '@/systems/squad-server.client'
import * as UsersClient from '@/systems/users.client'

export const [useActiveTimeouts, activeTimeouts$] = ReactRx.bindWithDefault(
	RPC.observe('timeouts.watchActiveTimeouts', () => RPC.orpc.timeouts.watchActiveTimeouts.call()),
	[],
)

export function useTimeoutPlayerMutation() {
	return useMutation(RPC.orpc.timeouts.timeoutPlayer.mutationOptions())
}

export function useCancelTimeoutMutation() {
	return useMutation(RPC.orpc.timeouts.cancelTimeout.mutationOptions())
}

type TimeoutResult = { code: string; msg?: string }
type TimeoutInput = {
	serverId: string
	playerId: SM.PlayerId
	durationMs: number
	counted: boolean
	reason?: string
	presetReasonLabel?: string
	squadName?: string
}

type KickResult = { code: string; msg?: string }
type KickInput = {
	serverId: string
	playerIds: SM.PlayerId[]
	counted: boolean
	reason?: string
	presetReasonLabel?: string
	squadName?: string
}

// Submits the Kick dialog. A duration makes it a timeout and an empty one a plain kick. The timeout endpoint is
// single-target, so a timeout of several players fans out one call per player, and individual failures (a player
// already holding a timeout) are counted rather than thrown.
export async function submitKick(opts: {
	kick: (input: KickInput) => Promise<KickResult>
	timeout: (input: TimeoutInput) => Promise<TimeoutResult>
	serverId: string
	playerIds: SM.PlayerId[]
	target: Tgt.Target
	durationText: string
	maxTimeout: number | null | undefined
	counted: boolean
	reasonRequired: { kick: boolean; timeout: boolean }
	presetRef: React.MutableRefObject<string>
	customRef: React.MutableRefObject<string>
	// set when the targets are a whole squad; exposed to reason templates as {{squadName}}
	squadName?: string
}): Promise<void> {
	const durationText = opts.durationText.trim()
	const action = durationText === '' ? 'kick' : 'timeout'
	const input = SquadServerClient.readReasonInput({
		action,
		required: opts.reasonRequired[action],
		presetRef: opts.presetRef,
		customRef: opts.customRef,
	})
	if (!input) return
	const shared = { serverId: opts.serverId, counted: opts.counted, squadName: opts.squadName, ...input }

	if (action === 'kick') {
		const res = await opts.kick({ ...shared, playerIds: opts.playerIds })
		if (res.code !== 'ok') {
			toast.error(...tr.toast(SM_Msgs.kickFailed(res.msg || res.code)))
			return
		}
		toast(...tr.toast(SM_Msgs.kick(opts.target)))
		return
	}

	const durationMs = ZodUtils.tryParseHumanTimeToken(durationText)
	if (durationMs === undefined) {
		toast.error(...tr.toast(SM_Msgs.invalidTimeoutDuration()))
		return
	}
	if (typeof opts.maxTimeout === 'number' && durationMs > opts.maxTimeout) {
		toast.error(...tr.toast(SM_Msgs.timeoutTooLong(ZodUtils.formatHumanTime(opts.maxTimeout))))
		return
	}
	const results = await Promise.allSettled(opts.playerIds.map((playerId) => opts.timeout({ ...shared, playerId, durationMs })))
	const failures = results.filter((r) => r.status === 'rejected' || r.value.code !== 'ok')
	const duration = ZodUtils.formatHumanTime(durationMs)
	if (failures.length < results.length) {
		const target: Tgt.Target = failures.length === 0 ? opts.target : { kind: 'players', count: results.length - failures.length }
		toast(...tr.toast(SM_Msgs.timedOut(target, duration)))
	}
	if (failures.length === 0) return
	const [only] = failures
	if (results.length === 1 && only.status === 'fulfilled') {
		toast.error(...tr.toast(SM_Msgs.timeoutFailed(only.value.msg || only.value.code)))
		return
	}
	toast.error(...tr.toast(SM_Msgs.someTimeoutsFailed(failures.length)))
}

// the logged-in user's effective max timeout: undefined = cannot issue timeouts, null = unlimited,
// number = max ms. Timeout grants are comparator-matched, so RbacClient.usePermsCheck (equality) can't gate this.
// affordance for the cross-server timeout lists, which show timeouts from every server at once: cancelling
// re-checks against the timeout's own issuing server (see timeouts.server cancelTimeout), so this only decides
// whether to offer the control at all.
export function useCanCancelSomeTimeout(): boolean {
	const user = UsersClient.useLoggedInUser()
	if (!user) return false
	return RBAC.fromTracedPermissions(user.perms).some((p) => p.type === 'squad-server:timeout-players')
}

export function useMaxTimeout(serverId: string): number | null | undefined {
	const user = UsersClient.useLoggedInUser()
	if (!user) return undefined
	return RBAC.maxTimeoutDurationMs(RBAC.fromTracedPermissions(user.perms), serverId, RBAC.NO_SCOPED_SERVERS)
}
