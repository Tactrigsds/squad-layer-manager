import * as Icons from 'lucide-react'
import React from 'react'

import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import * as GrantPickerFrame from '@/frames/grant-picker.frame'
import * as RSel from '@/lib/reselect'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as AT_Msgs from '@/messages/api-tokens.messages'
import * as RBAC_Msgs from '@/messages/rbac.messages'
import * as RBAC from '@/rbac.models'
import { tr } from '@/systems/messages.client'
import * as SettingsClient from '@/systems/settings.client'
import * as UsersClient from '@/systems/users.client'

const PRESETS: { value: GrantPickerFrame.Preset; label: () => string; hint: () => string }[] = [
	{ value: 'full', label: () => tr.text(AT_Msgs.presetFull()), hint: () => tr.text(AT_Msgs.presetFullHint()) },
	{ value: 'read', label: () => tr.text(AT_Msgs.presetRead()), hint: () => tr.text(AT_Msgs.presetReadHint()) },
	{ value: 'custom', label: () => tr.text(AT_Msgs.presetCustom()), hint: () => tr.text(AT_Msgs.presetCustomHint()) },
]

export default function GrantPicker(props: { stores: GrantPickerFrame.KeyProp }) {
	const preset = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.preset)
	const name = React.useId()
	return (
		<fieldset className="space-y-2">
			<legend className="mb-1 text-sm font-medium">{tr.text(AT_Msgs.accessLegend())}</legend>
			{PRESETS.map((option) => (
				<label key={option.value} className="flex items-start gap-2">
					<input
						type="radio"
						name={name}
						className="mt-1"
						checked={preset === option.value}
						onChange={() => GrantPickerFrame.Actions.setPreset(props.stores, option.value)}
					/>
					<span>
						<span className="block">{option.label()}</span>
						<span className="block text-xs text-muted-foreground">{option.hint()}</span>
					</span>
				</label>
			))}
			<p className="text-xs text-muted-foreground">{tr.text(AT_Msgs.presetsLaterHint())}</p>
			{preset === 'custom' && <CustomGrant stores={props.stores} />}
		</fieldset>
	)
}

function CustomGrant(props: { stores: GrantPickerFrame.KeyProp }) {
	const readOnly = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.readOnly)
	const readOnlyId = React.useId()
	return (
		<div className="space-y-3 rounded-md border p-2">
			<div className="flex items-center gap-2">
				<Checkbox
					id={readOnlyId}
					checked={readOnly}
					onCheckedChange={(checked) => GrantPickerFrame.Actions.setReadOnly(props.stores, checked)}
				/>
				<Label htmlFor={readOnlyId}>{tr.text(AT_Msgs.readOnlyLabel())}</Label>
			</div>
			<OpenPermissions stores={props.stores} />
			<ServerChoices stores={props.stores} />
		</div>
	)
}

function OpenPermissions(props: { stores: GrantPickerFrame.KeyProp }) {
	const user = UsersClient.useLoggedInUser()
	const held = Sel.heldPermissionTypes(user?.perms)
	const selected = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.permissions)
	return (
		<Button
			variant="outline"
			size="sm"
			className="lg:hidden"
			onClick={() => GrantPickerFrame.Actions.setPermissionsOpen(props.stores, true)}
		>
			{tr.text(AT_Msgs.choosePermissions(selected?.length ?? held.length, held.length))}
			<Icons.ChevronRight className="ms-1 h-4 w-4" />
		</Button>
	)
}

// Lays out a form holding a GrantPicker beside the grant's permissions. On a phone the permissions replace the form
// while they are open.
export function GrantLayout(props: {
	stores: GrantPickerFrame.KeyProp
	form: React.ReactNode
	rest?: React.ReactNode
	className?: string
}) {
	const open = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.permissionsOpen)
	return (
		<div
			className={cn(
				'grid grid-rows-[auto_1fr] content-start items-start gap-4 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]',
				props.className,
			)}
		>
			<div className={cn('space-y-4', open && 'max-lg:hidden')}>{props.form}</div>
			<div className={cn('lg:col-start-2 lg:row-span-2 lg:row-start-1', !open && 'max-lg:hidden')}>
				<GrantPermissions stores={props.stores} />
			</div>
			{props.rest && <div className={cn('space-y-4', open && 'max-lg:hidden')}>{props.rest}</div>}
		</div>
	)
}

// The grant's permissions, grouped by namespace, editable only under the custom preset
function GrantPermissions(props: { stores: GrantPickerFrame.KeyProp }) {
	const preset = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.preset)
	const showUnheld = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.showUnheld)
	const readOnly = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.isReadOnly)
	const user = UsersClient.useLoggedInUser()
	const held = Sel.heldPermissionTypes(user?.perms)
	const groups = Sel.permissionGroups(held, showUnheld)
	const selected = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.permissions)
	const isChecked = (perm: GroupedPermission) => perm.held && (selected === null || selected.includes(perm.type))
	return (
		<div className="space-y-2 rounded-md border p-2">
			<Button
				variant="outline"
				size="sm"
				className="lg:hidden"
				onClick={() => GrantPickerFrame.Actions.setPermissionsOpen(props.stores, false)}
			>
				<Icons.ChevronLeft className="me-1 h-4 w-4" />
				{tr.text(AT_Msgs.backToForm())}
			</Button>
			{readOnly && (
				<Alert role="note">
					<Icons.Eye className="h-4 w-4" />
					<AlertDescription>{tr.text(AT_Msgs.readOnlyPermissionsNote())}</AlertDescription>
				</Alert>
			)}
			<ChoiceCheckbox
				label={tr.text(AT_Msgs.showUnheld())}
				checked={showUnheld}
				onChange={(checked) => GrantPickerFrame.Actions.setShowUnheld(props.stores, checked)}
			/>
			<fieldset disabled={preset !== 'custom'} className="min-w-0 disabled:opacity-60">
				<div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
					<legend className="text-sm font-medium">{tr.text(AT_Msgs.permissionsLegend())}</legend>
					<span className="text-xs text-muted-foreground">
						{tr.text(AT_Msgs.permissionCount(selected?.filter((p) => held.includes(p)).length ?? held.length, held.length))}
					</span>
					<Button
						variant="link"
						size="sm"
						className="h-auto p-0"
						onClick={() => GrantPickerFrame.Actions.setPermissions(props.stores, held, held, true)}
					>
						{tr.text(AT_Msgs.selectAll())}
					</Button>
					<Button
						variant="link"
						size="sm"
						className="h-auto p-0"
						onClick={() => GrantPickerFrame.Actions.setPermissions(props.stores, held, held, false)}
					>
						{tr.text(AT_Msgs.selectNone())}
					</Button>
				</div>
				{preset === 'custom' && <p className="mb-2 text-xs text-muted-foreground">{tr.text(AT_Msgs.laterPermissionsHint())}</p>}
				<div className="columns-[11rem] gap-4">
					{groups.map((group) => {
						const heldTypes = group.perms.filter((p) => p.held).map((p) => p.type)
						const count = group.perms.filter(isChecked).length
						return (
							<section key={group.namespace} className="mb-3 break-inside-avoid">
								<ChoiceCheckbox
									label={group.namespace}
									className="font-medium"
									disabled={heldTypes.length === 0}
									title={heldTypes.length === 0 ? tr.text(AT_Msgs.unheldPermission()) : undefined}
									checked={count === 0 ? false : count === heldTypes.length ? true : 'indeterminate'}
									onChange={(checked) => GrantPickerFrame.Actions.setPermissions(props.stores, held, heldTypes, checked)}
								/>
								{group.perms[0].type !== group.namespace && (
									<ul className="ms-6 mt-1 space-y-1">
										{group.perms.map((perm) => (
											<li key={perm.type}>
												<ChoiceCheckbox
													label={perm.type.slice(group.namespace.length + 1)}
													title={`${perm.type}: ${tr.text(RBAC_Msgs.permissionDescriptions[perm.type]())}${perm.held ? '' : ` ${tr.text(AT_Msgs.unheldPermission())}`}`}
													disabled={!perm.held}
													checked={isChecked(perm)}
													onChange={() => GrantPickerFrame.Actions.togglePermission(props.stores, held, perm.type)}
												/>
											</li>
										))}
									</ul>
								)}
							</section>
						)
					})}
				</div>
			</fieldset>
		</div>
	)
}

function ServerChoices(props: { stores: GrantPickerFrame.KeyProp }) {
	const servers = Zus.useStore(SettingsClient.PublicSettingsStore, Sel.servers)
	const serverIds = Sel.serverIds(servers)
	const selected = Zus.useStore(props.stores.grantPicker, GrantPickerFrame.Sel.serverIds)
	if (servers.length === 0) return null
	return (
		<fieldset>
			<legend className="text-sm font-medium">{tr.text(AT_Msgs.serversLegend())}</legend>
			<p className="mb-1 text-xs text-muted-foreground">{tr.text(AT_Msgs.serversHint())}</p>
			<ul className="space-y-1">
				{servers.map((server) => (
					<li key={server.id}>
						<ChoiceCheckbox
							label={server.displayName}
							checked={selected === null || selected.includes(server.id)}
							onChange={() => GrantPickerFrame.Actions.toggleServer(props.stores, serverIds, server.id)}
						/>
					</li>
				))}
			</ul>
		</fieldset>
	)
}

function ChoiceCheckbox(props: {
	label: string
	title?: string
	className?: string
	disabled?: boolean
	checked: boolean | 'indeterminate'
	onChange: (checked: boolean) => void
}) {
	const id = React.useId()
	return (
		<div className="flex items-center gap-2" title={props.title}>
			<Checkbox id={id} disabled={props.disabled} checked={props.checked} onCheckedChange={props.onChange} />
			<Label htmlFor={id} className={cn('font-normal break-words', props.disabled && 'opacity-50', props.className)}>
				{props.label}
			</Label>
		</div>
	)
}

type GroupedPermission = { type: RBAC.PermissionType; held: boolean }

namespace Sel {
	// the permission types the user holds, which are all a custom grant can choose from. site:authorized is never
	// offered, since every grant keeps it.
	export const heldPermissionTypes = RSel.createSelector(
		[(perms: RBAC.TracedPermission[] | undefined) => perms],
		(perms): RBAC.PermissionType[] => {
			const types = new Set<RBAC.PermissionType>()
			for (const perm of perms ?? []) {
				if (perm.negated || perm.negating || perm.type === 'site:authorized') continue
				types.add(perm.type)
			}
			return RBAC.PERMISSION_TYPE.options.filter((t) => types.has(t))
		},
	)

	const EMPTY_SERVERS: SettingsClient.PublicSettings['servers'] = []

	export function servers(settings: SettingsClient.PublicSettings | undefined) {
		return settings?.servers ?? EMPTY_SERVERS
	}

	// every grantable permission type, grouped by namespace; only the held ones unless showUnheld
	export const permissionGroups = RSel.createSelector(
		[(held: RBAC.PermissionType[]) => held, (_held: RBAC.PermissionType[], showUnheld: boolean) => showUnheld],
		(held, showUnheld) => {
			const heldSet = new Set(held)
			const groups: { namespace: string; perms: GroupedPermission[] }[] = []
			for (const type of RBAC.PERMISSION_TYPE.options) {
				if (type === 'site:authorized') continue
				const isHeld = heldSet.has(type)
				if (!isHeld && !showUnheld) continue
				const colon = type.indexOf(':')
				const namespace = colon === -1 ? type : type.slice(0, colon)
				const perm = { type, held: isHeld }
				const group = groups.find((g) => g.namespace === namespace)
				if (group) group.perms.push(perm)
				else groups.push({ namespace, perms: [perm] })
			}
			return groups
		},
	)

	export const serverIds = RSel.createSelector([(servers: readonly { id: string }[]) => servers], (servers) => servers.map((s) => s.id))
}
