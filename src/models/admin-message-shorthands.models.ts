import * as Templating from '@/lib/templating'
import { z } from '@/lib/zod'
import * as AMS_Msgs from '@/messages/admin-message-shorthands.messages'
import * as LP from '@/models/labeled-presets.models'
import { t } from '@/models/messages.models'
import * as SDoc from '@/models/schema-docs.models'
import type * as RBAC from '@/rbac.models'

// a kick removes the player from the server; a timeout additionally bars them from rejoining any SLM server
// until it expires. They're separate actions with separate texts, permissions and commands.
export const ADMIN_ACTION_TYPE = z.enum([
	'warn',
	'broadcast',
	'kill',
	'kick',
	'timeout',
	'remove-from-squad',
	'disband-squad',
	'demote-commander',
])
export type AdminActionType = z.infer<typeof ADMIN_ACTION_TYPE>

// actions whose reason requirement is configurable. warn is excluded: a warn is nothing but its reason, so one
// is always required.
export const REQUIRABLE_ADMIN_ACTION_TYPE = z.enum(['kill', 'kick', 'timeout', 'remove-from-squad', 'disband-squad', 'demote-commander'])
export type RequirableAdminActionType = z.infer<typeof REQUIRABLE_ADMIN_ACTION_TYPE>

export type AdminActionDescriptor = {
	targetKind: 'players' | 'player' | 'squad'
	permission: RBAC.PermissionType
	// native: the RCON command already delivers the reason to the player(s); follow-up-warn: SLM sends an in-game warn after the action
	reasonDelivery: 'native' | 'follow-up-warn'
}

export const ADMIN_ACTIONS: Record<AdminActionType, AdminActionDescriptor> = {
	warn: { targetKind: 'players', permission: 'squad-server:warn-players', reasonDelivery: 'native' },
	broadcast: { targetKind: 'players', permission: 'squad-server:broadcast', reasonDelivery: 'native' },
	kill: { targetKind: 'players', permission: 'squad-server:manage-players', reasonDelivery: 'native' },
	// the AdminKick reason string carries the text, for both plain kicks and timeouts
	kick: { targetKind: 'players', permission: 'squad-server:kick-players', reasonDelivery: 'native' },
	timeout: { targetKind: 'players', permission: 'squad-server:timeout-players', reasonDelivery: 'native' },
	'remove-from-squad': {
		targetKind: 'players',
		permission: 'squad-server:manage-players',
		reasonDelivery: 'follow-up-warn',
	},
	'disband-squad': {
		targetKind: 'squad',
		permission: 'squad-server:manage-players',
		reasonDelivery: 'follow-up-warn',
	},
	'demote-commander': {
		targetKind: 'player',
		permission: 'squad-server:manage-players',
		reasonDelivery: 'follow-up-warn',
	},
}

export const AdminMessageShorthandSchema = LP.LabeledPresetSchema.extend({
	// per-action text; a shorthand applies to an action iff it has text here
	actionTexts: z
		.partialRecord(ADMIN_ACTION_TYPE, z.string().trim().min(1))
		.prefault({})
		.meta(
			SDoc.of({
				label: t('Action Texts'),
				description: t('Per-action text. The shorthand is available for an action only if it has text for that action.'),
			}),
		),
	// absent means the shorthand counts
	countsTowardAdminActions: z
		.boolean()
		.optional()
		.meta(
			SDoc.of({
				label: t('Counts Toward Admin Actions'),
				description: t(
					"Whether actions taken with this shorthand are counted against the player, in the player's admin action totals and on the history page. Turn it off for routine actions, such as kicking AFK players.",
				),
			}),
		),
}).refine((r) => Object.keys(r.actionTexts).length > 0, {
	error: 'A shorthand must have text for at least one action',
	path: ['actionTexts'],
})
export type AdminMessageShorthand = z.infer<typeof AdminMessageShorthandSchema>

export const AdminMessageShorthandsSchema = z
	.array(AdminMessageShorthandSchema)
	.superRefine(LP.addLabelKeywordUniquenessIssues)
	.prefault([])

export function shorthandsForAction(shorthands: AdminMessageShorthand[], action: AdminActionType): AdminMessageShorthand[] {
	return shorthands.filter((s) => s.actionTexts[action] !== undefined)
}

// the text delivered for this action. Callers resolve applicability first (shorthandsForAction / resolveShorthand),
// so the fallback is unreachable for a shorthand that's actually available for the action.
export function shorthandText(action: AdminActionType, shorthand: AdminMessageShorthand): string {
	return shorthand.actionTexts[action] ?? ''
}

export type ResolveShorthandRes =
	| { code: 'ok'; shorthand: AdminMessageShorthand }
	| { code: 'err:shorthand-not-found'; msg: string }
	| { code: 'err:shorthand-not-applicable'; msg: string }

// how in-game chat resolves a shorthand: by keyword only. A preset argument is matched as exactly one token, so a label
// with whitespace would silently be unreachable -- hence keywords, which can't contain any and are required.
export function resolveShorthand(shorthands: AdminMessageShorthand[], action: AdminActionType, keyword: string): ResolveShorthandRes {
	return checkApplicable(LP.findByKeyword(shorthands, keyword), action, keyword)
}

// how the web GUI resolves a shorthand the admin picked from a menu: by label, the preset's identity. Handlers re-resolve
// against current settings so a preset deleted or retargeted since the client loaded it fails the whole action.
export function resolveShorthandByLabel(shorthands: AdminMessageShorthand[], action: AdminActionType, label: string): ResolveShorthandRes {
	return checkApplicable(LP.findByLabel(shorthands, label), action, label)
}

function checkApplicable(shorthand: AdminMessageShorthand | undefined, action: AdminActionType, token: string): ResolveShorthandRes {
	if (!shorthand) return { code: 'err:shorthand-not-found', msg: `Message shorthand "${token}" no longer exists` }
	if (shorthand.actionTexts[action] === undefined) {
		return {
			code: 'err:shorthand-not-applicable',
			msg: `Message shorthand "${shorthand.label}" is not applicable to ${AMS_Msgs.actionNames[action].original}`,
		}
	}
	return { code: 'ok', shorthand }
}

// a reason as applied to a concrete action: the unrendered template plus the variable values in effect at
// action time. Snapshotted into app events and the timeouts table so history renders exactly what was
// configured then, and so timeouts can re-render with the remaining duration substituted.
export const AppliedReasonSchema = z.object({
	// absent for custom (free-text) reasons
	label: z
		.string()
		.optional()
		.meta(SDoc.of({ label: t('Label') })),
	template: z.string().meta(SDoc.of({ label: t('Template') })),
	vars: z.record(z.string(), z.string()).meta(SDoc.of({ label: t('Variables') })),
})
export type AppliedReason = z.infer<typeof AppliedReasonSchema>

export function applyShorthand(action: AdminActionType, shorthand: AdminMessageShorthand, vars: Record<string, string>): AppliedReason {
	return { label: shorthand.label, template: shorthandText(action, shorthand), vars }
}

export function applyCustomReason(text: string, vars: Record<string, string>): AppliedReason {
	return { template: text, vars }
}

// renders an applied reason (mustache templating over the snapshotted vars plus {{label}}), with optional
// per-render extras (e.g. the remaining timeout duration) and the leading tag naming who the message is aimed at
// (`@Squad<id>`, `@admins`, or the recipients themselves)
export function renderAppliedReason(applied: AppliedReason, opts?: { audienceTag?: string; extraVars?: Record<string, string> }): string {
	const rendered = Templating.renderTemplate(applied.template, { ...applied.vars, label: applied.label ?? '', ...opts?.extraVars })
	return opts?.audienceTag ? `${opts.audienceTag} ${rendered}` : rendered
}

// convenience for previews and one-shot renders: apply + render in one step
export function formatShorthand(
	action: AdminActionType,
	shorthand: AdminMessageShorthand,
	opts?: { audienceTag?: string; vars?: Record<string, string> },
): string {
	return renderAppliedReason(applyShorthand(action, shorthand, opts?.vars ?? {}), { audienceTag: opts?.audienceTag })
}
