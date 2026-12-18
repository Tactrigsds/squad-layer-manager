import { useMutation } from '@tanstack/react-query'

import * as ReactRx from '@/lib/react-rxjs'
import { toast } from '@/lib/toast'
import * as ZodUtils from '@/lib/zod-utils'
import * as SM_Msgs from '@/messages/squad.messages'
import type * as SM from '@/models/squad.models'
import * as RPC from '@/orpc.client'
import * as RBAC from '@/rbac.models'
import { tr } from '@/systems/messages.client'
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

type TimeoutResult = { code: string }
type TimeoutInput = {
	serverId: string
	playerId: SM.PlayerId
	durationMs: number
	counted: boolean
	reason?: string
	presetReasonLabel?: string
	squadName?: string
}

// the timeout endpoint is single-target, so bulk/squad timeouts fan out one call per player. Validates the shared
// duration once (mirroring the single-player dialog) and reports the outcome via toast. Individual failures are
// expected and non-fatal (e.g. a player already holds a timeout), so they're counted rather than thrown.
export async function timeoutPlayers(
	mutateAsync: (input: TimeoutInput) => Promise<TimeoutResult>,
	opts: {
		serverId: string
		playerIds: SM.PlayerId[]
		durationText: string
		maxTimeout: number | null | undefined
		counted: boolean
		reason?: string
		presetReasonLabel?: string
		// set when the targets are a whole squad; exposed to reason templates as {{squadName}}
		squadName?: string
	},
): Promise<void> {
	const durationMs = ZodUtils.tryParseHumanTimeToken(opts.durationText.trim())
	if (durationMs === undefined) {
		toast.error(...tr.toast(SM_Msgs.invalidTimeoutDuration()))
		return
	}
	if (typeof opts.maxTimeout === 'number' && durationMs > opts.maxTimeout) {
		toast.error(...tr.toast(SM_Msgs.timeoutTooLong(ZodUtils.formatHumanTime(opts.maxTimeout))))
		return
	}
	const results = await Promise.allSettled(
		opts.playerIds.map((playerId) =>
			mutateAsync({
				serverId: opts.serverId,
				playerId,
				durationMs,
				counted: opts.counted,
				reason: opts.reason,
				presetReasonLabel: opts.presetReasonLabel,
				squadName: opts.squadName,
			}),
		),
	)
	let timedOut = 0
	let failed = 0
	for (const r of results) {
		if (r.status === 'fulfilled' && r.value.code === 'ok') timedOut++
		else failed++
	}
	const duration = ZodUtils.formatHumanTime(durationMs)
	if (timedOut > 0) toast(...tr.toast(SM_Msgs.timedOut({ kind: 'players', count: timedOut }, duration)))
	if (failed > 0) toast.error(...tr.toast(SM_Msgs.someTimeoutsFailed(failed)))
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
