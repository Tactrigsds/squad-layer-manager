import type { AppEventType } from '$root/drizzle/enums'
import { assertNever } from '@/lib/type-guards'
import type * as CHAT from '@/models/chat.models'
import * as PA from '@/models/procedure-access.models'
import * as RBAC from '@/rbac.models'

// App events whose payload holds data that a procedure guards elsewhere in SLM. A viewer who may not call that
// procedure for the event's server does not receive the event at all, in the activity feed or the history page.

export const GUARDED_TYPES = [
	'SLM_SETTINGS_UPDATED',
	'SLM_RCON_COMMAND_RUN',
	'SLM_PLUGIN_SETTINGS_UPDATED',
	'SLM_PLUGIN_DATA_PURGED',
	'SLM_SCHEDULED_JOB_SUCCESS',
	'SLM_SCHEDULED_JOB_FAILED',
	'SLM_SCHEDULED_JOB_CANCELLED',
] as const satisfies readonly AppEventType[]
export type GuardedType = (typeof GUARDED_TYPES)[number]

const GUARDED: ReadonlySet<string> = new Set(GUARDED_TYPES)

export function isGuarded(type: string): type is GuardedType {
	return GUARDED.has(type)
}

export function viewReq(type: GuardedType, serverId: string): RBAC.ReqInput {
	switch (type) {
		case 'SLM_SETTINGS_UPDATED':
			return PA.checkedReq('settings.admin.getRawSettings', { serverId })
		case 'SLM_RCON_COMMAND_RUN':
			return PA.checkedReq('serverConsole.watch', { serverId })
		case 'SLM_PLUGIN_SETTINGS_UPDATED':
		case 'SLM_PLUGIN_DATA_PURGED':
		case 'SLM_SCHEDULED_JOB_SUCCESS':
		case 'SLM_SCHEDULED_JOB_FAILED':
		case 'SLM_SCHEDULED_JOB_CANCELLED':
			return PA.checkedReq('plugins.getSettings', undefined)
		default:
			assertNever(type)
	}
}

// held only by a viewer who sees every guarded event on the server
export function viewAllReq(serverId: string): RBAC.ReqInput {
	return RBAC.Req.all(...GUARDED_TYPES.map((type) => viewReq(type, serverId)))
}

export type AccessCheck = (req: RBAC.ReqInput) => boolean

/** One guarded type, and the servers whose events of that type the viewer may not see. */
export type Redaction = { type: GuardedType; serverIds: string[] }

export function redactionsFor(canAccess: AccessCheck, serverIds: readonly string[]): Redaction[] {
	return GUARDED_TYPES.flatMap((type) => {
		const denied = serverIds.filter((serverId) => !canAccess(viewReq(type, serverId)))
		return denied.length > 0 ? [{ type, serverIds: denied }] : []
	})
}

export function isRedacted(canAccess: AccessCheck, event: { type: string; serverId: string | null }): boolean {
	if (!isGuarded(event.type)) return false
	// a guarded event outside any server is one no feed or history page draws, and nothing narrower than global can
	// vouch for it
	if (event.serverId === null) return true
	return !canAccess(viewReq(event.type, event.serverId))
}

export function inRedactions(redactions: readonly Redaction[], event: { type: string; serverId: string | null }): boolean {
	return redactions.some((r) => r.type === event.type && event.serverId !== null && r.serverIds.includes(event.serverId))
}

// A replayed feed with each redacted app event's entry replaced by the server events collapsed under it, which the
// viewer may still see.
export function unwrapRedacted(entries: CHAT.EventEnriched[], redactions: readonly Redaction[]): CHAT.EventEnriched[] {
	if (redactions.length === 0) return entries
	return entries.flatMap((e) => (e.type === 'APP_EVENT' && inRedactions(redactions, e.appEvent) ? e.collapsed : [e]))
}

/**
 * Whether a set of event types can include an event that `redactions` hides. Undefined types means any type, as
 * for a query that does not pick types.
 */
export function mayHide(redactions: readonly Redaction[], types: readonly string[] | undefined): boolean {
	if (redactions.length === 0) return false
	if (types === undefined) return true
	return redactions.some((r) => types.includes(r.type))
}
