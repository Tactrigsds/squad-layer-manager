import * as Im from 'immer'

import type * as FRM from '@/lib/frame'
import * as Obj from '@/lib/object-utils'
import * as RSel from '@/lib/reselect'
import * as Zus from '@/lib/zustand'
import * as HQ from '@/models/history.models'

import { frameManager } from './frame-manager'

// The history page's draft state: the query being edited, as against the executed one, which lives in the
// url. One instance serves the page for as long as it is open, and follows the url (see Actions.followExecuted):
// running writes the draft to the url, and loading a saved or recent query is just a navigation.

export type Key = FRM.InstanceKey<Types>
export type KeyProp = FRM.KeyProp<Types>
export type Frame = FRM.Frame<Types>
export type Input = { initial: HQ.Query }
export type Types = {
	name: 'history'
	key: FRM.RawInstanceKey
	input: Input
	state: Store
}

// steps down the tree: a block child by index, a subquery's filter by 'f'
export type Path = (number | 'f')[]

export function pathKey(path: Path): string {
	return path.join('/')
}

export function parsePathKey(key: string): Path {
	if (key === '') return []
	return key.split('/').map((step) => (step === 'f' ? 'f' : Number(step)))
}

// whether `path` is `ancestor` or lies below it
export function isWithin(path: Path, ancestor: Path): boolean {
	return ancestor.length <= path.length && ancestor.every((step, i) => path[i] === step)
}

export type Store = {
	// the query in the url, as the draft last followed it
	executed: HQ.Query
	draft: HQ.Query
	// bumped whenever the draft is reseeded from the url, so controls with uncontrolled inputs remount to show it
	seed: number
	// the advanced tree, kept alongside the draft's basic fields so switching modes loses nothing
	tree: HQ.EditableNode
	// bumped on every structural change to the tree, so the editor's uncontrolled inputs remount rather than
	// leaving a removed node's text behind on the sibling that shifted into its place
	revision: number
	// the node opened out of its compact row for editing, by pathKey. One at a time, as in the filter editor
	editing: string | null
	// whether the advanced tree is edited through the builder or as YAML
	advancedView: AdvancedView
	wrapLines: boolean
}

export type AdvancedView = 'builder' | 'text'

function seedTree(query: HQ.Query): HQ.EditableNode {
	return HQ.queryFilterNode(query) as HQ.EditableNode
}

export const frame: Frame = frameManager.createFrame<Types>({
	name: 'history',
	createKey: (frameId) => ({ frameId }),
	setup(args) {
		args.set({
			executed: args.input.initial,
			draft: args.input.initial,
			seed: 0,
			tree: seedTree(args.input.initial),
			revision: 0,
			editing: null,
			advancedView: 'builder',
			wrapLines: true,
		} satisfies Store)
	},
})

export function nodeAt(root: HQ.EditableNode, path: Path): HQ.EditableNode {
	let node = root
	for (const step of path) {
		if (step === 'f') node = (node as HQ.EditableSubqueryNode).filter
		else node = (node as Extract<HQ.EditableNode, { children: unknown }>).children[step]
	}
	return node
}

export namespace Sel {
	export function builtQuery(state: Store): HQ.Query {
		if (state.draft.mode !== 'advanced') return { ...state.draft, q: undefined }
		return { ...state.draft, q: HQ.isValidNode(state.tree) ? state.tree : undefined }
	}

	export function canRun(state: Store): boolean {
		return state.draft.mode !== 'advanced' || HQ.isValidNode(state.tree)
	}

	export function revision(state: Store): number {
		return state.revision
	}

	export function editingAny(state: Store): boolean {
		return state.editing !== null
	}

	export const nodeEditing = RSel.memoizeFactoryLru((key: string) => (state: Store) => state.editing === key, 256)
}

export namespace Actions {
	function store(stores: KeyProp) {
		return Zus.resolveStore<Store>(stores.history)
	}

	// Brings the draft in line with a new url. A change to how the results are shown (their order or sort) carries
	// into the draft and leaves the rest of it, mode and tree included, as it was. Any other change replaces the
	// draft, since it is a query run from the draft or loaded from elsewhere.
	export function followExecuted(stores: KeyProp, next: HQ.Query) {
		const s = store(stores)
		const state = s.getState()
		if (Obj.deepEqual(state.executed, next)) return
		if (Obj.deepEqual(withoutView(state.executed), withoutView(next))) {
			s.setState({ executed: next, draft: { ...state.draft, order: next.order, sort: next.sort } })
			return
		}
		s.setState({
			executed: next,
			draft: next,
			tree: seedTree(next),
			seed: state.seed + 1,
			revision: state.revision + 1,
			editing: null,
		})
	}

	function withoutView(query: HQ.Query): HQ.Query {
		return { ...query, order: undefined, sort: undefined }
	}

	export function setDraft(stores: KeyProp, patch: Partial<HQ.Query>) {
		const s = store(stores)
		s.setState({ draft: { ...s.getState().draft, ...patch } })
	}

	export function setWrapLines(stores: KeyProp, wrapLines: boolean) {
		store(stores).setState({ wrapLines })
	}

	export function setMode(stores: KeyProp, mode: HQ.Query['mode']) {
		const s = store(stores)
		const state = s.getState()
		if (state.draft.mode === mode) return
		if (mode === 'advanced') {
			// seed the tree from the basic fields, so the switch shows the same query in tree form
			s.setState({
				draft: { ...state.draft, mode },
				tree: seedTree({ ...state.draft, mode: 'basic' }),
				revision: state.revision + 1,
				editing: null,
			})
		} else {
			s.setState({ draft: { ...state.draft, mode } })
		}
	}

	export function updateNode(stores: KeyProp, path: Path, update: (node: HQ.EditableNode) => void) {
		const s = store(stores)
		s.setState({ tree: Im.produce(s.getState().tree, (tree) => update(nodeAt(tree, path))) })
	}

	export function replaceNode(stores: KeyProp, path: Path, node: HQ.EditableNode) {
		const s = store(stores)
		if (path.length === 0) {
			s.setState({ tree: node, revision: s.getState().revision + 1 })
			return
		}
		s.setState({
			revision: s.getState().revision + 1,
			tree: Im.produce(s.getState().tree, (tree) => {
				const parent = nodeAt(tree, path.slice(0, -1))
				const last = path[path.length - 1]
				if (last === 'f') (parent as HQ.EditableSubqueryNode).filter = node
				else (parent as Extract<HQ.EditableNode, { children: unknown }>).children[last] = node
			}),
		})
	}

	export function setAdvancedView(stores: KeyProp, advancedView: AdvancedView) {
		store(stores).setState({ advancedView, editing: null })
	}

	// replaces the whole tree, as the text editor does on every edit that parses
	export function setTree(stores: KeyProp, tree: HQ.EditableNode) {
		const s = store(stores)
		s.setState({ tree, revision: s.getState().revision + 1, editing: null })
	}

	export function setEditing(stores: KeyProp, path: Path | null) {
		store(stores).setState({ editing: path ? pathKey(path) : null })
	}

	// inserts at `index`, or at the end of the block, and opens the new node for editing
	export function addChild(stores: KeyProp, blockPath: Path, node: HQ.EditableNode, index?: number) {
		const s = store(stores)
		const state = s.getState()
		let at = 0
		const tree = Im.produce(state.tree, (draft) => {
			const children = (nodeAt(draft, blockPath) as Extract<HQ.EditableNode, { children: unknown }>).children
			at = index ?? children.length
			children.splice(at, 0, node)
		})
		s.setState({ tree, revision: state.revision + 1, editing: pathKey([...blockPath, at]) })
	}

	// the copy lands directly below the original
	export function duplicateNode(stores: KeyProp, path: Path) {
		const last = path[path.length - 1]
		if (typeof last !== 'number') return
		const s = store(stores)
		const state = s.getState()
		const tree = Im.produce(state.tree, (draft) => {
			const children = (nodeAt(draft, path.slice(0, -1)) as Extract<HQ.EditableNode, { children: unknown }>).children
			children.splice(last + 1, 0, Im.current(children[last]))
		})
		s.setState({ tree, revision: state.revision + 1, editing: null })
	}

	// Moves the node at `from` into the block at `toBlock`, to sit at `index` among the block's children as they are
	// before the move. A sub-query's own filter cannot move, and no node can move into itself.
	export function moveNode(stores: KeyProp, from: Path, toBlock: Path, index: number) {
		const fromIndex = from[from.length - 1]
		if (typeof fromIndex !== 'number' || isWithin(toBlock, from)) return
		const fromBlock = from.slice(0, -1)
		// taking the node out shifts its later siblings up by one, and with them any path that runs through them
		const target = [...toBlock]
		if (isWithin(target, fromBlock) && target.length > fromBlock.length) {
			const step = target[fromBlock.length]
			if (typeof step === 'number' && step > fromIndex) target[fromBlock.length] = step - 1
		}
		const sameBlock = pathKey(fromBlock) === pathKey(toBlock)
		const at = sameBlock && index > fromIndex ? index - 1 : index
		if (sameBlock && at === fromIndex) return
		const s = store(stores)
		const state = s.getState()
		const tree = Im.produce(state.tree, (draft) => {
			const source = (nodeAt(draft, fromBlock) as Extract<HQ.EditableNode, { children: unknown }>).children
			const [node] = source.splice(fromIndex, 1)
			;(nodeAt(draft, target) as Extract<HQ.EditableNode, { children: unknown }>).children.splice(at, 0, node)
		})
		s.setState({ tree, revision: state.revision + 1, editing: null })
	}

	export function removeNode(stores: KeyProp, path: Path) {
		const s = store(stores)
		const last = path[path.length - 1]
		if (typeof last !== 'number') return
		s.setState({
			revision: s.getState().revision + 1,
			editing: null,
			tree: Im.produce(s.getState().tree, (tree) => {
				const parent = nodeAt(tree, path.slice(0, -1))
				;(parent as Extract<HQ.EditableNode, { children: unknown }>).children.splice(last, 1)
			}),
		})
	}
}
