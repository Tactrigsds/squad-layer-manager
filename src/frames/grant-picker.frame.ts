import type * as FRM from '@/lib/frame'
import { createId } from '@/lib/id'
import * as Zus from '@/lib/zustand'
import * as AT from '@/models/api-tokens.models'
import type * as RBAC from '@/rbac.models'

import { frameManager } from './frame-manager'

// What a new access token or an OAuth client is allowed: one of the presets, or a custom grant narrowed to chosen
// permissions and servers. A custom grant starts from everything, so narrowing it is unticking.

export type Key = FRM.InstanceKey<Types>
export type KeyProp = FRM.KeyProp<Types>
export type Frame = FRM.Frame<Types>
export type Input = { instanceId: string; initial: AT.Grant }
export type Types = {
	name: 'grantPicker'
	key: FRM.RawInstanceKey<{ instanceId: string }>
	input: Input
	state: Store
}

export type Preset = 'full' | 'read' | 'custom'

export type Store = {
	preset: Preset
	readOnly: boolean
	// null: every permission the user holds
	permissions: RBAC.PermissionType[] | null
	// null: every server
	serverIds: string[] | null
	// on a phone, the permissions take the whole screen while this is set
	permissionsOpen: boolean
	// also list the permissions the user's roles do not grant, which can never be chosen
	showUnheld: boolean
}

export function createInput(initial: AT.Grant = AT.FULL_GRANT): Input {
	return { instanceId: createId(8), initial }
}

function presetOf(grant: AT.Grant): Preset {
	if (AT.isFullGrant(grant)) return 'full'
	if (grant.readOnly && grant.permissions === null && grant.serverIds === null) return 'read'
	return 'custom'
}

export const frame: Frame = frameManager.createFrame<Types>({
	name: 'grantPicker',
	createKey: (frameId, input) => ({ frameId, instanceId: input.instanceId }),
	setup(args) {
		const { initial } = args.input
		args.set({
			preset: presetOf(initial),
			readOnly: initial.readOnly,
			permissions: initial.permissions,
			serverIds: initial.serverIds,
			permissionsOpen: false,
			showUnheld: false,
		} satisfies Store)
	},
})

const Slice = Zus.slice<Store>()('preset', 'readOnly', 'permissions', 'serverIds', 'permissionsOpen', 'showUnheld')

export namespace Sel {
	export const grant = Slice.createSelector(
		[(s) => s.preset, (s) => s.readOnly, (s) => s.permissions, (s) => s.serverIds],
		(preset, readOnly, permissions, serverIds): AT.Grant => {
			switch (preset) {
				case 'full':
					return AT.FULL_GRANT
				case 'read':
					return AT.READ_ONLY_GRANT
				case 'custom':
					return { readOnly, permissions, serverIds }
			}
		},
	)

	// a custom grant with nothing ticked would allow nothing
	export const isValid = Slice.select((s) => s.preset !== 'custom' || (s.permissions?.length !== 0 && s.serverIds?.length !== 0))

	export const preset = Slice.select((s) => s.preset)
	export const isReadOnly = Slice.select((s) => s.preset === 'read' || (s.preset === 'custom' && s.readOnly))
	export const readOnly = Slice.select((s) => s.readOnly)
	export const permissions = Slice.select((s) => s.permissions)
	export const serverIds = Slice.select((s) => s.serverIds)
	export const permissionsOpen = Slice.select((s) => s.permissionsOpen)
	export const showUnheld = Slice.select((s) => s.showUnheld)
}

export namespace Actions {
	function store(stores: KeyProp) {
		return Zus.resolveStore<Store>(stores.grantPicker)
	}

	export function setPreset(stores: KeyProp, preset: Preset) {
		store(stores).setState({ preset, permissionsOpen: false })
	}

	export function setShowUnheld(stores: KeyProp, showUnheld: boolean) {
		store(stores).setState({ showUnheld })
	}

	export function setPermissionsOpen(stores: KeyProp, permissionsOpen: boolean) {
		store(stores).setState({ permissionsOpen })
	}

	export function setReadOnly(stores: KeyProp, readOnly: boolean) {
		store(stores).setState({ readOnly })
	}

	// `held` is every permission the user holds, which a null selection stands for
	export function togglePermission(stores: KeyProp, held: readonly RBAC.PermissionType[], perm: RBAC.PermissionType) {
		const current = store(stores).getState().permissions ?? held
		const next = current.includes(perm) ? current.filter((p) => p !== perm) : [...current, perm]
		store(stores).setState({ permissions: held.every((p) => next.includes(p)) ? null : next })
	}

	export function setPermissions(
		stores: KeyProp,
		held: readonly RBAC.PermissionType[],
		perms: readonly RBAC.PermissionType[],
		allowed: boolean,
	) {
		const current = store(stores).getState().permissions ?? held
		const next = allowed ? [...new Set([...current, ...perms])] : current.filter((p) => !perms.includes(p))
		store(stores).setState({ permissions: held.every((p) => next.includes(p)) ? null : next })
	}

	export function toggleServer(stores: KeyProp, all: readonly string[], serverId: string) {
		const current = store(stores).getState().serverIds ?? all
		const next = current.includes(serverId) ? current.filter((id) => id !== serverId) : [...current, serverId]
		store(stores).setState({ serverIds: all.every((id) => next.includes(id)) ? null : next })
	}
}
