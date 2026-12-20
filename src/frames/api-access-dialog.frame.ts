import type * as FRM from '@/lib/frame'
import { createId } from '@/lib/id'
import * as Zus from '@/lib/zustand'
import type * as AT from '@/models/api-tokens.models'
import * as RPC from '@/orpc.client'

import { frameManager } from './frame-manager'
import * as GrantPickerFrame from './grant-picker.frame'

// The MCP/API Access dialog: which setup tab is open, and which of its views is shown. The access view creates and
// edits a client's access; the created view shows a new token once, with the setup for the tab it was created from.

export type Key = FRM.InstanceKey<Types>
export type KeyProp = FRM.KeyProp<Types>
export type Frame = FRM.Frame<Types>
export type Input = { instanceId: string; tab: Tab; creating: boolean }
export type Types = {
	name: 'apiAccessDialog'
	key: FRM.RawInstanceKey<{ instanceId: string }>
	input: Input
	state: Store
}

export type Tab = 'mcp' | 'rest'

export type EditTarget = { kind: 'token' | 'app'; id: string; name: string; grant: AT.Grant }

export type View = { kind: 'main' } | { kind: 'create' } | { kind: 'edit'; target: EditTarget } | { kind: 'created'; token: string }

export type Store = {
	tab: Tab
	view: View
	pending: boolean
	tooManyTokens: number | null
}

// `creating` opens on the new token view, from `tab`
export function createInput(opts: { tab?: Tab; creating?: boolean } = {}): Input {
	return { instanceId: createId(8), tab: opts.tab ?? 'mcp', creating: opts.creating ?? false }
}

export const frame: Frame = frameManager.createFrame<Types>({
	name: 'apiAccessDialog',
	createKey: (frameId, input) => ({ frameId, instanceId: input.instanceId }),
	setup(args) {
		const { tab, creating } = args.input
		args.set({ tab, view: creating ? { kind: 'create' } : { kind: 'main' }, pending: false, tooManyTokens: null } satisfies Store)
	},
})

const Slice = Zus.slice<Store>()('tab', 'view', 'pending', 'tooManyTokens')

export namespace Sel {
	export const tab = Slice.select((s) => s.tab)
	export const view = Slice.select((s) => s.view)
	export const pending = Slice.select((s) => s.pending)
	export const tooManyTokens = Slice.select((s) => s.tooManyTokens)
	export const isWide = Slice.select((s) => s.view.kind === 'create' || s.view.kind === 'edit')
}

export namespace Actions {
	function store(stores: KeyProp) {
		return Zus.resolveStore<Store>(stores.apiAccessDialog)
	}

	function invalidateClients() {
		void RPC.queryClient.invalidateQueries({ queryKey: RPC.orpc.apiTokens.list.key() })
	}

	export function setTab(stores: KeyProp, tab: Tab) {
		store(stores).setState({ tab })
	}

	export function openCreate(stores: KeyProp) {
		store(stores).setState({ view: { kind: 'create' }, tooManyTokens: null })
	}

	export function openEdit(stores: KeyProp, target: EditTarget) {
		store(stores).setState({ view: { kind: 'edit', target } })
	}

	export function backToMain(stores: KeyProp) {
		store(stores).setState({ view: { kind: 'main' }, pending: false })
	}

	export async function create(stores: KeyProp & GrantPickerFrame.KeyProp, name: string) {
		if (!name || store(stores).getState().pending || !Zus.getState(stores.grantPicker, GrantPickerFrame.Sel.isValid)) return
		store(stores).setState({ pending: true })
		try {
			const res = await RPC.orpc.apiTokens.create.call({ name, grant: Zus.getState(stores.grantPicker, GrantPickerFrame.Sel.grant) })
			invalidateClients()
			if (res.code === 'ok') store(stores).setState({ view: { kind: 'created', token: res.token }, pending: false })
			else store(stores).setState({ tooManyTokens: res.max, pending: false })
		} catch (err) {
			store(stores).setState({ pending: false })
			throw err
		}
	}

	export async function saveAccess(stores: KeyProp & GrantPickerFrame.KeyProp, target: EditTarget) {
		if (store(stores).getState().pending || !Zus.getState(stores.grantPicker, GrantPickerFrame.Sel.isValid)) return
		store(stores).setState({ pending: true })
		try {
			const grant = Zus.getState(stores.grantPicker, GrantPickerFrame.Sel.grant)
			await RPC.orpc.apiTokens.updateAccess.call({ kind: target.kind, id: target.id, grant })
			invalidateClients()
			backToMain(stores)
		} catch (err) {
			store(stores).setState({ pending: false })
			throw err
		}
	}
}
