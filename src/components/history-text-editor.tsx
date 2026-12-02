import React from 'react'

import EditorErrorsSplit from '@/components/editor-errors-split'
import EditorProblems from '@/components/editor-problems'
import { problemAtPath, schemaProblems, yamlErrorProblem } from '@/components/editor-problems.helpers'
import { parseWithNodeComments, stringifyWithNodeComments } from '@/components/filter-text-editor.helpers'
import { FullscreenSurface, FullscreenToggle } from '@/components/fullscreen'
import * as Typo from '@/components/typography'
import YamlCompactSwitch from '@/components/yaml-compact-switch'
import * as HistoryFrame from '@/frames/history.frame'
import * as CM from '@/lib/codemirror'
import * as Obj from '@/lib/object-utils'
import { useDebounced } from '@/lib/use-debounce'
import * as Zus from '@/lib/zustand'
import * as F_Msgs from '@/messages/filter.messages'
import * as HistoryMsgs from '@/messages/history.messages'
import type * as EP from '@/models/editor-problems.models'
import * as F from '@/models/filter.models'
import * as HQ from '@/models/history.models'
import * as EditorProblemsClient from '@/systems/editor-problems.client'
import { tr } from '@/systems/messages.client'

// The advanced query tree as YAML, the history counterpart of the filter editor's text mode (filter-text-editor.tsx).
// Every edit that parses into a complete tree replaces the frame's tree. One that does not is listed as a problem
// and leaves the tree as it was, so the builder never shows a half-typed node.

export default function HistoryTextEditor(props: { stores: HistoryFrame.KeyProp }) {
	const editorEltRef = React.useRef<HTMLDivElement>(null)
	const viewRef = React.useRef<CM.EditorView | null>(null)
	// the tree the buffer currently represents, so the editor's own edits don't come back as a re-serialization
	const lastEmittedRef = React.useRef<unknown>(null)
	const [problems, setProblems] = React.useState<EP.Problem[]>([])
	// re-rendering the buffer means parsing it first, so the switch is only offered while that can succeed
	const [parsable, setParsable] = React.useState(true)
	const [compact, setCompact] = React.useState(true)
	const [fullscreen, setFullscreen] = React.useState(false)
	const compactRef = React.useRef(compact)
	compactRef.current = compact

	const getTree = () => Zus.getState(props.stores.history).tree

	function report(next: EP.Problem[]) {
		setProblems(next)
		if (viewRef.current) CM.showProblems(viewRef.current, next)
	}

	function syncFromStore(view: CM.EditorView) {
		const tree = getTree()
		if (Obj.deepEqual(tree, lastEmittedRef.current)) return
		lastEmittedRef.current = tree
		CM.setDoc(view, stringifyWithNodeComments(tree, compactRef.current))
	}

	const onChange = React.useCallback(
		(value: string) => {
			// a setDoc since this edit has replaced it
			if (viewRef.current && value !== viewRef.current.state.doc.toString()) return
			let obj: unknown
			try {
				obj = parseWithNodeComments(value)
			} catch (err) {
				report([yamlErrorProblem(value, err)])
				setParsable(false)
				return
			}
			setParsable(true)
			const res = HQ.NodeSchema.safeParse(obj)
			if (!res.success) {
				report(schemaProblems(value, res.error.issues))
				return
			}
			if (!HQ.isBlockNode(res.data)) {
				report([problemAtPath(value, ['type'], tr.text(F_Msgs.rootMustBeBlock(F.BLOCK_TYPES.join(', '))))])
				return
			}
			report([])
			if (!Obj.deepEqual(res.data, getTree())) {
				lastEmittedRef.current = res.data
				HistoryFrame.Actions.setTree(props.stores, res.data as HQ.EditableNode)
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[props.stores],
	)

	const onChangeDebounced = useDebounced({ onChange, delay: 100 })

	React.useEffect(() => {
		lastEmittedRef.current = getTree()
		const view = new CM.EditorView({
			parent: editorEltRef.current!,
			doc: stringifyWithNodeComments(lastEmittedRef.current, compactRef.current),
			extensions: [
				...CM.yamlEditorExtensions(CM.toJsonSchema(HQ.NodeSchema)),
				CM.EditorView.updateListener.of((u) => {
					if (u.docChanged) onChangeDebounced(u.state.doc.toString())
				}),
			],
		})
		viewRef.current = view
		view.focus()
		const unsub = Zus.resolveReadStore(props.stores.history).subscribe((state, prev) => {
			if (state.tree !== prev.tree) syncFromStore(view)
		})
		return () => {
			// leaving the text mode unmounts the editor, taking any edit still in the debounce with it
			onChange(view.state.doc.toString())
			view.destroy()
			viewRef.current = null
			unsub()
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [onChangeDebounced, props.stores])

	function switchCompact(next: boolean) {
		setCompact(next)
		const view = viewRef.current
		if (!view) return
		CM.setDoc(view, stringifyWithNodeComments(parseWithNodeComments(view.state.doc.toString()), next))
	}

	return (
		<FullscreenSurface fullscreen={fullscreen} onExit={() => setFullscreen(false)} className="flex flex-col">
			<EditorErrorsSplit
				storageKey={EditorProblemsClient.STORAGE_KEYS.history}
				className={fullscreen ? 'min-h-0 flex-1' : 'h-[400px]'}
				headers={{
					editor: (
						<div className="mb-2 ms-[45px] flex items-center gap-3">
							<h3 className={Typo.Small}>{tr.text(HistoryMsgs.queryHeading())}</h3>
							<YamlCompactSwitch className="ms-auto" compact={compact} disabled={!parsable} onChange={switchCompact} />
							<FullscreenToggle fullscreen={fullscreen} onToggle={() => setFullscreen((v) => !v)} />
						</div>
					),
					errors: null,
				}}
				editor={<div ref={editorEltRef} dir="ltr" className="min-h-0 overflow-hidden rounded-md border"></div>}
				errors={<EditorProblems problems={problems} onSelect={(problem) => CM.revealPosition(viewRef.current!, problem.from)} />}
			/>
		</FullscreenSurface>
	)
}
