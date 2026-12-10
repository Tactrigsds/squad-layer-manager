import React from 'react'

import { BmFlagMultiSelect, BmFlagSelect, FlagLabel } from '@/components/bm-flag-picker'
import type { ComboBoxOption } from '@/components/combo-box/combo-box'
import ComboBox from '@/components/combo-box/combo-box'
import ComboBoxMulti from '@/components/combo-box/combo-box-multi'
import type { ComboBoxGroupingDef } from '@/components/combo-box/options'
import { StringEqConfig, StringInConfig } from '@/components/filter-card'
import { FilterEntityLabel } from '@/components/filter-entity-select'
import { EVENT_TYPE_OPTIONS, eventTypeGroupings } from '@/components/history/event-type-options'
import * as NodeTree from '@/components/node-tree'
import { OPERATOR_SELECT_CLASS, useEscapeClosesNode } from '@/components/node-tree.helpers'
import PlayerGroupPicker, { GroupLabel } from '@/components/player-group-picker'
import ShortLayerName from '@/components/short-layer-name'
import { Input } from '@/components/ui/input'
import TabsList from '@/components/ui/tabs-list'
import * as HistoryFrame from '@/frames/history.frame'
import * as TZ from '@/lib/time-zones'
import { assertNever } from '@/lib/type-guards'
import * as Zus from '@/lib/zustand'
import * as F_Msgs from '@/messages/filter.messages'
import * as HistoryMsgs from '@/messages/history.messages'
import * as DSTR from '@/models/destruction.models'
import type * as DND from '@/models/dndkit.models'
import * as F from '@/models/filter.models'
import * as HQ from '@/models/history.models'
import type * as LC from '@/models/layer-columns.models'
import * as L from '@/models/layer.models'
import * as PG from '@/models/player-groupings.models'
import { useOrgFlags } from '@/systems/battlemetrics.client'
import * as DndKit from '@/systems/dndkit.client'
import * as FilterEntityClient from '@/systems/filter-entity.client'
import * as HistoryClient from '@/systems/history.client'
import { tr } from '@/systems/messages.client'
import * as SettingsClient from '@/systems/settings.client'

// The advanced query tree editor, built from the filter editor's pieces (node-tree.tsx): each node reads as one
// compact line until it is opened, and a block's add menu offers every column directly. The history vocabulary
// adds node kinds the filter AST does not have: the layer filter, the sub-query and the player group.

const HistoryTextEditor = React.lazy(() => import('@/components/history-text-editor'))

type EditorProps = { stores: HistoryFrame.KeyProp }
type NodeProps<N extends HQ.EditableNode = HQ.EditableNode> = EditorProps & { node: N; path: HistoryFrame.Path; depth: number }
type BlockNode = Extract<HQ.EditableNode, { children: unknown[] }>

export default function HistoryAdvancedEditor(props: EditorProps) {
	const [tree, revision, editingAny, view] = Zus.useStore(
		props.stores.history,
		Zus.useShallow((s) => [s.tree, s.revision, HistoryFrame.Sel.editingAny(s), s.advancedView] as const),
	)
	useEscapeClosesNode(editingAny, () => HistoryFrame.Actions.setEditing(props.stores, null))
	DndKit.useDragEnd((event) => {
		if (event.active.type !== 'history-node' || !event.over) return
		const slot = event.over.slots.find((s) => s.dragItem.type === 'history-node')
		if (!slot) return
		const from = pathOfDragId(event.active.id)
		const at = pathOfDragId(slot.dragItem.id.toString())
		switch (slot.position) {
			case 'before': {
				const index = at[at.length - 1]
				if (typeof index !== 'number') return
				HistoryFrame.Actions.moveNode(props.stores, from, at.slice(0, -1), index)
				return
			}
			case 'on': {
				const block = HistoryFrame.nodeAt(Zus.getState(props.stores.history).tree, at)
				if (!HQ.isBlockNode(block)) return
				HistoryFrame.Actions.moveNode(props.stores, from, at, block.children.length)
				return
			}
			case 'after':
				return
			default:
				assertNever(slot.position)
		}
	})
	return (
		<div className="flex flex-col gap-2 rounded-md border border-border p-2">
			<TabsList
				className="self-end"
				options={[
					{ value: 'text', label: tr.text(F_Msgs.textTab()) },
					{ value: 'builder', label: tr.text(F_Msgs.builderTab()) },
				]}
				active={view}
				setActive={(next) => HistoryFrame.Actions.setAdvancedView(props.stores, next)}
			/>
			{view === 'builder' ? (
				// keyed on the revision so a structural edit remounts the tree: its inputs are uncontrolled, and a
				// removed node otherwise leaves its text behind on the sibling that shifts into its index
				<NodeEditor key={revision} stores={props.stores} node={tree} path={[]} depth={0} />
			) : (
				// mounted only while shown, so the page loads the code editor only for someone who opens it
				<React.Suspense fallback={<p className="text-sm text-muted-foreground">{tr.text(F_Msgs.loadingEditor())}</p>}>
					<HistoryTextEditor stores={props.stores} />
				</React.Suspense>
			)}
		</div>
	)
}

function NodeEditor(props: NodeProps) {
	const { node } = props
	if (HQ.isBlockNode(node)) return <BlockEditor {...props} node={node} />
	if (HQ.isCompNode(node)) return <CompNodeEditor {...props} node={node as F.EditableCompNode} />
	if (node.type === 'match-layer') return <LayerNodeEditor {...props} node={node} />
	if (node.type === 'subquery') return <SubqueryEditor {...props} node={node} />
	if (node.type === 'match-ids') return <MatchIdsEditor {...props} node={node} />
	if (node.type === 'player-group') return <PlayerGroupNodeEditor {...props} node={node} />
	assertNever(node)
}

// A node's drag id: its path, under the tree's revision. A path names a different node once a move shifts the tree, and
// dnd-kit animates a drop onto whichever element holds the dragged id, so an id is never reused across revisions.
function dragId(revision: number, path: HistoryFrame.Path) {
	return `${revision}|${HistoryFrame.pathKey(path)}`
}

function pathOfDragId(id: string): HistoryFrame.Path {
	return HistoryFrame.parsePathKey(id.slice(id.indexOf('|') + 1))
}

function useNodeEditing(stores: HistoryFrame.KeyProp, path: HistoryFrame.Path) {
	return Zus.useStore(stores.history, HistoryFrame.Sel.nodeEditing(HistoryFrame.pathKey(path)))
}

// copy and delete, for every node but the root and a sub-query's own filter
function NodeOps(props: EditorProps & { path: HistoryFrame.Path }) {
	const last = props.path[props.path.length - 1]
	if (typeof last !== 'number') return null
	return (
		<>
			<NodeTree.DuplicateButton onClick={() => HistoryFrame.Actions.duplicateNode(props.stores, props.path)} />
			<NodeTree.RemoveButton onClick={() => HistoryFrame.Actions.removeNode(props.stores, props.path)} />
		</>
	)
}

// A node's own line: its summary while compact, its controls while open. `children` follow it inside the row.
// A block keeps its add button on the compact line, since an empty block whose only way forward is hidden is a dead end.
function NodeLine(
	props: NodeProps & { leaf: boolean; block?: boolean; summary: React.ReactNode; editor: React.ReactNode; children?: React.ReactNode },
) {
	const editing = useNodeEditing(props.stores, props.path)
	// a sub-query's own filter, and the root, stay where they are
	const movable = typeof props.path[props.path.length - 1] === 'number'
	const revision = Zus.useStore(props.stores.history, HistoryFrame.Sel.revision)
	const drag = DndKit.useDraggable({ type: 'history-node', id: dragId(revision, props.path) }, { feedback: 'default', disabled: !movable })
	const line = editing ? (
		<div className="flex flex-wrap items-center gap-1">
			{props.editor}
			<NodeOps stores={props.stores} path={props.path} />
			<NodeTree.DoneButton onClick={() => HistoryFrame.Actions.setEditing(props.stores, null)} />
		</div>
	) : (
		<div className="group/row flex flex-wrap items-center gap-1">
			<NodeTree.NodeSummaryButton onClick={() => HistoryFrame.Actions.setEditing(props.stores, props.path)}>
				{props.summary}
			</NodeTree.NodeSummaryButton>
			{props.block && <AddNodeMenu stores={props.stores} path={props.path} compact />}
			<NodeTree.CompactOpCluster>
				<NodeOps stores={props.stores} path={props.path} />
			</NodeTree.CompactOpCluster>
		</div>
	)
	return (
		<NodeTree.NodeRow
			ref={movable ? drag.ref : undefined}
			gripRef={movable ? drag.handleRef : undefined}
			rowProps={{ 'data-is-dragging': drag.isDragging, 'data-history-node': HistoryFrame.pathKey(props.path) }}
			depth={props.depth}
			narrowGrip={props.leaf}
			invalid={!HQ.isLocallyValidNode(props.node)}
			className="flex flex-col"
		>
			{line}
			{props.children}
		</NodeTree.NodeRow>
	)
}

// -------- the add menu --------

const NODE_KIND_PREFIX = 'node:'
const GROUPING = 'kind'

function columnGroup(key: HQ.ColumnKey): HistoryMsgs.NodeGroup {
	const prefix = key.split('.', 1)[0]
	switch (prefix) {
		case 'event':
		case 'chat':
		case 'match':
		case 'layer':
		case 'vote':
		case 'player':
			return prefix
		// a queue item is asked about as what a match played
		case 'queue':
			return 'match'
		default:
			return 'general'
	}
}

let optionsCache:
	| { locale: string; groupings: ComboBoxGroupingDef[]; columns: ComboBoxOption<string>[]; add: ComboBoxOption<string>[] }
	| undefined
// cached per locale for a stable identity: ComboBox resolves its options and groupings on every change of it
function pickerOptions() {
	if (optionsCache?.locale === tr.locale) return optionsCache
	const groups = Object.keys(HistoryMsgs.nodeGroupNames) as HistoryMsgs.NodeGroup[]
	const columns = HQ.COLUMN_KEYS.map((key) => ({
		value: key as string,
		label: tr.text(HistoryMsgs.columnNames[key]),
		groups: { [GROUPING]: columnGroup(key) },
	}))
	const structure = (value: string, label: string): ComboBoxOption<string> => ({
		value: NODE_KIND_PREFIX + value,
		label,
		groups: { [GROUPING]: 'structure' },
	})
	optionsCache = {
		locale: tr.locale,
		groupings: [
			{
				key: GROUPING,
				label: tr.text(F_Msgs.subjectGroupingLabel()),
				groups: groups.map((group) => ({ key: group, label: tr.text(HistoryMsgs.nodeGroupNames[group]) })),
				control: 'tabs',
			},
		],
		columns,
		add: [
			...F.BLOCK_TYPES.map((type) => structure(type, tr.text(F_Msgs.blockTypeNames[type]))),
			structure('match-layer', tr.text(HistoryMsgs.addLayerFilter())),
			structure('subquery', tr.text(HistoryMsgs.addSubquery())),
			{ value: NODE_KIND_PREFIX + 'player-group', label: tr.text(HistoryMsgs.addPlayerGroup()), groups: { [GROUPING]: 'player' } },
			...columns,
		],
	}
	return optionsCache
}

function newComp(column?: HQ.ColumnKey): F.EditableCompNode {
	return { type: 'eq', neg: false, args: [{ type: 'column', column }, { type: 'value' }] }
}

function seedForKind(value: string): HQ.EditableNode {
	if (!value.startsWith(NODE_KIND_PREFIX)) return newComp(value as HQ.ColumnKey)
	const kind = value.slice(NODE_KIND_PREFIX.length)
	if (F.isBlockType(kind)) return { type: kind, children: [] }
	if (kind === 'match-layer') return { type: 'match-layer', neg: false, filter: { type: 'included-in' } }
	if (kind === 'player-group') return { type: 'player-group', neg: false, groups: [] }
	return { type: 'subquery', neg: false, target: 'matches', filter: { type: 'and', children: [] } }
}

// a block's add menu. `index` places the new node there rather than at the end of the block
function AddNodeMenu(
	props: EditorProps & {
		path: HistoryFrame.Path
		index?: number
		compact?: boolean
		label?: string
		autoOpen?: boolean
		onOpenChange?: (open: boolean) => void
	},
) {
	const options = pickerOptions()
	return (
		<ComboBox
			title={tr.text(HistoryMsgs.addNode())}
			value={undefined}
			options={options.add}
			sort={false}
			groupings={options.groupings}
			renderGroupPrefix={false}
			// the new node's editor mounts open, and the trigger must not take focus back from it
			preventCloseAutoFocus
			autoOpen={props.autoOpen}
			onOpenChange={props.onOpenChange}
			onSelect={(value) => {
				if (value) HistoryFrame.Actions.addChild(props.stores, props.path, seedForKind(value), props.index)
				props.onOpenChange?.(false)
			}}
		>
			<NodeTree.AddNodeButton compact={props.compact} label={props.label ?? tr.text(HistoryMsgs.addNode())} />
		</ComboBox>
	)
}

// The gap before child `index` of the block at `path`, or after its last child when `last` is set: a place to add
// a node at that position, and a drop target while a node is dragged.
function InsertGap(props: EditorProps & { path: HistoryFrame.Path; index: number; last: boolean; depth: number }) {
	const [open, setOpen] = React.useState(false)
	const revision = Zus.useStore(props.stores.history, HistoryFrame.Sel.revision)
	const slot: DND.DragItemCursor = props.last
		? { position: 'on', dragItem: { type: 'history-node', id: dragId(revision, props.path) } }
		: { position: 'before', dragItem: { type: 'history-node', id: dragId(revision, [...props.path, props.index]) } }
	const dropProps = DndKit.useDroppable({ type: 'relative-to-drag-item', slots: [slot] })
	// dnd-kit re-renders only on the fields read before its first layout effect, so read this before any branch
	const isDropTarget = dropProps.isDropTarget
	const active = DndKit.useDragging()
	const activePath = active?.type === 'history-node' ? pathOfDragId(active.id) : undefined
	const valid = !activePath || !HistoryFrame.isWithin(props.path, activePath)
	const label = tr.text(F_Msgs.insertCondition())
	if (open) {
		return (
			<NodeTree.InsertGapOpen>
				<AddNodeMenu
					stores={props.stores}
					path={props.path}
					index={props.index}
					compact
					label={label}
					autoOpen
					onOpenChange={(next) => !next && setOpen(false)}
				/>
			</NodeTree.InsertGapOpen>
		)
	}
	return (
		<NodeTree.InsertGap
			depth={props.depth}
			label={label}
			onClick={() => setOpen(true)}
			dropRef={dropProps.ref}
			dragging={!!activePath}
			isOver={isDropTarget && valid}
		/>
	)
}

// -------- blocks --------

function BlockEditor(props: NodeProps<BlockNode>) {
	const { node, path, depth } = props
	const editor = (
		<>
			<ComboBox
				className="w-min"
				title={tr.text(HistoryMsgs.nodeKindPicker())}
				allowEmpty={false}
				value={node.type}
				options={F.BLOCK_TYPES.map((type) => ({ value: type, label: tr.text(F_Msgs.blockTypeNames[type]) }))}
				sort={false}
				onSelect={(type) => {
					if (!type || !F.isBlockType(type)) return
					HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
						;(n as BlockNode).type = type
					})
				}}
			/>
			<AddNodeMenu stores={props.stores} path={path} />
		</>
	)
	return (
		<NodeLine
			{...props}
			leaf={false}
			block
			summary={<NodeTree.BlockWord>{tr.text(F_Msgs.blockTypeShortNames[node.type])}</NodeTree.BlockWord>}
			editor={editor}
		>
			{node.children.map((child, i) => (
				<React.Fragment key={HistoryFrame.pathKey([...path, i])}>
					<InsertGap stores={props.stores} path={path} index={i} last={false} depth={depth + 1} />
					<NodeEditor stores={props.stores} node={child} path={[...path, i]} depth={depth + 1} />
				</React.Fragment>
			))}
			<InsertGap stores={props.stores} path={path} index={node.children.length} last depth={depth + 1} />
		</NodeLine>
	)
}

// -------- comparisons --------

function compColumn(node: F.EditableCompNode): HQ.ColumnKey | undefined {
	const column = F.compAnchorColumn(node)
	return column && HQ.getColumnDef(column) ? (column as HQ.ColumnKey) : undefined
}

function scalarAt(node: F.EditableCompNode, index: number): F.Value | undefined {
	const arg = node.args[index]
	return arg?.type === 'value' ? arg.value : undefined
}

function listValues(node: F.EditableCompNode): F.Value[] {
	const arg = node.args[1]
	if (arg?.type !== 'values') return []
	return (arg.values ?? []).filter((v): v is F.Value => !F.isColumnListItem(v))
}

function opLabel(node: F.EditableCompNode, def: HQ.ColumnDef | undefined) {
	if (node.type === 'eq' && def?.domain.kind === 'text') return HistoryMsgs.textCompOpLabels[node.neg ? 'neq' : 'eq']!
	const readable = F_Msgs.compTypeReadableNames[node.type]
	return node.neg ? readable.negated : readable.plain
}

function ValueSummary(props: { value: F.Value | undefined; def: HQ.ColumnDef; zone: string }) {
	const { value, def } = props
	if (value === undefined) return <NodeTree.Incomplete />
	if (def.domain.kind === 'dynamic-enum' && def.domain.source === 'bmFlags' && typeof value === 'string') {
		return <FlagValue id={value} />
	}
	if (def.key === 'layer.layer' && typeof value === 'string') {
		return (
			<span className="rounded-sm bg-muted px-1">
				<ShortLayerName layerId={L.readStoredLayerId(value)} teamSides={false} allowShowInfo={false} />
			</span>
		)
	}
	if (def.domain.kind === 'timestamp' && typeof value === 'number') {
		return <NodeTree.ValueChip>{TZ.formatDateTime(value, props.zone)}</NodeTree.ValueChip>
	}
	return <NodeTree.ValueChip>{value === null ? tr.text(F_Msgs.nullValue()) : String(value)}</NodeTree.ValueChip>
}

function CompSummary(props: EditorProps & { node: F.EditableCompNode }) {
	const { node } = props
	const tz = Zus.useStore(props.stores.history, (s) => s.draft.tz)
	const zone = HistoryClient.useResultZone(tz)
	const column = compColumn(node)
	if (!column) return <NodeTree.Incomplete />
	const def = HQ.COLUMN_DEFS[column]
	const subject = <NodeTree.ColumnWord>{tr.text(HistoryMsgs.columnNames[column])}</NodeTree.ColumnWord>
	const op = opLabel(node, def)
	if (node.type === 'inrange') {
		return (
			<NodeTree.SummaryText
				msg={F_Msgs.rangeSummary(
					subject,
					op,
					<ValueSummary value={scalarAt(node, 1)} def={def} zone={zone} />,
					<ValueSummary value={scalarAt(node, 2)} def={def} zone={zone} />,
				)}
			/>
		)
	}
	let operand: React.ReactNode
	if (node.type === 'in') {
		const values = [...new Set(listValues(node))]
		operand =
			values.length === 0 ? (
				<NodeTree.Incomplete />
			) : (
				<NodeTree.ValueRun
					items={values.map((v) => (
						<ValueSummary key={String(v)} value={v} def={def} zone={zone} />
					))}
				/>
			)
	} else {
		operand = <ValueSummary value={scalarAt(node, 1)} def={def} zone={zone} />
	}
	return <NodeTree.SummaryText msg={F_Msgs.compSummary(subject, op, operand)} />
}

function CompNodeEditor(props: NodeProps<F.EditableCompNode>) {
	const { node, path } = props
	const column = compColumn(node)
	const def = column ? HQ.COLUMN_DEFS[column] : undefined
	const opOptions = HQ.columnCompOptions(column ?? '')
	const currentOp = opOptions.find((o) => o.type === node.type && o.neg === node.neg)
	const options = pickerOptions()

	const setOp = (key: string | undefined) => {
		const option = opOptions.find((o) => o.key === key)
		if (!option) return
		HistoryFrame.Actions.replaceNode(props.stores, path, F.applyCompOpSelection(node, option))
	}

	const editor = (
		<>
			<ComboBox
				className="w-min"
				title={tr.text(HistoryMsgs.selectColumn())}
				allowEmpty={false}
				value={column}
				options={options.columns}
				sort={false}
				groupings={options.groupings}
				defaultGroups={column ? { [GROUPING]: columnGroup(column) } : undefined}
				renderGroupPrefix={false}
				onSelect={(next) => {
					if (!next || next === column) return
					HistoryFrame.Actions.replaceNode(props.stores, path, newComp(next as HQ.ColumnKey))
				}}
			/>
			{def && (
				<ComboBox
					className={OPERATOR_SELECT_CLASS}
					title={tr.text(F_Msgs.modePicker())}
					allowEmpty={false}
					value={currentOp?.key}
					options={opOptions.map((o) => ({
						value: o.key as string,
						label: tr.text((def.domain.kind === 'text' && HistoryMsgs.textCompOpLabels[o.key]) || F_Msgs.compOpLabels[o.key]),
					}))}
					sort={false}
					onSelect={setOp}
				/>
			)}
			{def && <CompValueEditor stores={props.stores} node={node} path={path} def={def} />}
		</>
	)
	return <NodeLine {...props} leaf summary={<CompSummary stores={props.stores} node={node} />} editor={editor} />
}

function CompValueEditor(props: EditorProps & { node: F.EditableCompNode; path: HistoryFrame.Path; def: HQ.ColumnDef }) {
	const { node, path, def } = props
	const setScalar = (index: number, value: F.Value | undefined) =>
		HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
			;(n as F.EditableCompNode).args[index] = { type: 'value', value }
		})
	const setValues = (values: F.Value[]) =>
		HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
			;(n as F.EditableCompNode).args[1] = { type: 'values', values }
		})

	// The layer dimensions have real pickers elsewhere in the app -- options, groupings (a faction's alliance,
	// a map's collection) and per-value icons -- and a list of a few hundred layer ids is unusable without
	// them. Everything else keeps the plain list: server ids are short, and damage sources are free text.
	const lcColumn = layerColumnFor(def)

	const servers = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.servers)
	const shorthandLabels = Zus.useStore(SettingsClient.PublicSettingsStore, SettingsClient.selectShorthandLabels)
	const enumOptions: readonly ComboBoxOption<string>[] | undefined = (() => {
		if (def.key === 'event.type') return EVENT_TYPE_OPTIONS
		if (def.domain.kind === 'enum') return def.domain.options.map((value) => ({ value }))
		if (def.domain.kind !== 'dynamic-enum') return undefined
		switch (def.domain.source) {
			case 'servers':
				return servers?.map((s) => ({ value: s.id, label: s.displayName })) ?? []
			case 'layers':
				return L.StaticLayerComponents.layers.map((value) => ({ value }))
			case 'maps':
				return L.StaticLayerComponents.maps.map((value) => ({ value }))
			case 'gamemodes':
				return L.StaticLayerComponents.gamemodes.map((value) => ({ value }))
			case 'factions':
				return L.StaticLayerComponents.factions.map((value) => ({ value }))
			case 'units':
				return L.StaticLayerComponents.units.map((value) => ({ value }))
			// thousands of interned blueprint names, and a query usually knows the one it wants: free text
			case 'damageSources':
				return undefined
			// picked through the layer filters' own vehicle picker (see layerColumnFor)
			case 'vehicles':
				return (L.StaticLayerComponents.vehicles ?? []).map((value) => ({ value }))
			case 'targetTypes':
				return DSTR.targetTypes(L.StaticLayerComponents.vehicleTypes).map((value) => ({ value }))
			// flag ids mean nothing to a reader, so the flag pickers below show them by name
			case 'bmFlags':
				return undefined
			case 'shorthands':
				return shorthandLabels.map((value) => ({ value }))
			default:
				assertNever(def.domain.source)
		}
	})()
	const enumGroupings = def.key === 'event.type' ? eventTypeGroupings() : undefined
	const title = tr.text(HistoryMsgs.columnNames[def.key])

	if (def.domain.kind === 'dynamic-enum' && def.domain.source === 'bmFlags') {
		const flagIds = (node.type === 'in' ? listValues(node) : [scalarAt(node, 1)]).filter((v): v is string => typeof v === 'string')
		if (node.type === 'in') return <BmFlagMultiSelect className="w-64" value={flagIds} onChange={setValues} />
		return <BmFlagSelect className="w-48" value={flagIds[0]} onChange={(id) => setScalar(1, id)} />
	}

	if (node.type === 'inrange') {
		const isTime = def.domain.kind === 'timestamp'
		return (
			<>
				<RangeValueInput stores={props.stores} value={scalarAt(node, 1)} isTime={isTime} onChange={(v) => setScalar(1, v)} />
				<RangeValueInput stores={props.stores} value={scalarAt(node, 2)} isTime={isTime} onChange={(v) => setScalar(2, v)} />
			</>
		)
	}

	if (node.type === 'in') {
		const values = listValues(node)
		const strings = values.filter((v): v is string => typeof v === 'string')
		if (lcColumn) {
			return (
				<StringInConfig
					column={lcColumn}
					title={title}
					className="w-64"
					values={strings}
					setValues={(update) => setValues(typeof update === 'function' ? (update(strings) as string[]) : (update as string[]))}
				/>
			)
		}
		if (enumOptions) {
			return (
				<ComboBoxMulti
					title={title}
					emptyLabel={tr.text(HistoryMsgs.anyOption())}
					className="min-w-48"
					chipDisplay
					values={strings}
					options={[...enumOptions]}
					groupings={enumGroupings}
					onSelect={(update) => setValues(typeof update === 'function' ? update(strings) : update)}
				/>
			)
		}
		// free-form multi values: comma-separated
		return (
			<Input
				containerClassName="w-56"
				defaultValue={values.join(', ')}
				onChange={(e) =>
					setValues(
						e.target.value
							.split(',')
							.map((v) => v.trim())
							.filter(Boolean),
					)
				}
			/>
		)
	}

	// scalar operators
	const value = scalarAt(node, 1)
	if (lcColumn) {
		return (
			<StringEqConfig
				column={lcColumn}
				title={title}
				className="w-48"
				value={typeof value === 'string' ? value : undefined}
				setValue={(v) => setScalar(1, v ?? undefined)}
			/>
		)
	}
	if (enumOptions) {
		return (
			<ComboBox
				className="w-min"
				title={title}
				placeholder={tr.text(HistoryMsgs.anyOption())}
				allowEmpty={false}
				value={typeof value === 'string' ? value : undefined}
				options={[...enumOptions]}
				groupings={enumGroupings}
				onSelect={(v) => setScalar(1, v)}
			/>
		)
	}
	if (def.domain.kind === 'timestamp') {
		return <RangeValueInput stores={props.stores} value={value} isTime onChange={(v) => setScalar(1, v)} />
	}
	if (def.domain.kind === 'number') {
		return (
			<Input
				type="number"
				containerClassName="w-32"
				defaultValue={typeof value === 'number' ? value : ''}
				onChange={(e) => setScalar(1, e.target.value === '' ? undefined : Number(e.target.value))}
			/>
		)
	}
	return (
		<Input
			containerClassName="w-48"
			defaultValue={typeof value === 'string' ? value : ''}
			onChange={(e) => setScalar(1, e.target.value === '' ? undefined : e.target.value)}
		/>
	)
}

// the layer-columns column a history layer dimension, or the destroyed vehicle, picks its values from. Faction,
// unit and vehicle read off team one's column: the value set is the same on either side, and the filter matches both (see LAYER_COLUMN_KEYS).
function layerColumnFor(def: HQ.ColumnDef): LC.EnumColumn | undefined {
	switch (def.key) {
		case 'layer.layer':
			return 'Layer'
		case 'layer.map':
			return 'Map'
		case 'layer.gamemode':
			return 'Gamemode'
		case 'layer.faction':
			return 'Faction_1'
		case 'layer.unit':
			return 'Unit_1'
		case 'event.vehicle':
			return 'Vehicle_1'
		default:
			return undefined
	}
}

// entered in the query's time zone, and redrawn in a new one rather than reinterpreted (see the key)
function TimeValueInput(props: EditorProps & { value: F.Value | undefined; onChange: (value: F.Value | undefined) => void }) {
	const tz = Zus.useStore(props.stores.history, (s) => s.draft.tz)
	const zone = HistoryClient.useResultZone(tz)
	return (
		<Input
			key={zone}
			type="datetime-local"
			containerClassName="w-max"
			defaultValue={typeof props.value === 'number' ? TZ.toWallInput(props.value, zone) : ''}
			onChange={(e) => props.onChange(e.target.value === '' ? undefined : TZ.fromWallInput(e.target.value, zone))}
		/>
	)
}

function RangeValueInput(
	props: EditorProps & { value: F.Value | undefined; isTime?: boolean; onChange: (value: F.Value | undefined) => void },
) {
	if (props.isTime) return <TimeValueInput stores={props.stores} value={props.value} onChange={props.onChange} />
	return (
		<Input
			type="number"
			containerClassName="w-32"
			defaultValue={typeof props.value === 'number' ? props.value : ''}
			onChange={(e) => props.onChange(e.target.value === '' ? undefined : Number(e.target.value))}
		/>
	)
}

// -------- layer filters and sub-queries --------

export function LayerFilterPicker(props: { value?: string; onSelect: (filterId: string | undefined) => void; allowEmpty?: boolean }) {
	const filterEntities = FilterEntityClient.useFilterEntities()
	const options = [...filterEntities.values()].map((entity) => ({ value: entity.id, label: entity.name }))
	return (
		<ComboBox
			title={tr.text(HistoryMsgs.fieldLayer())}
			placeholder={tr.text(HistoryMsgs.selectFilter())}
			allowEmpty={props.allowEmpty ?? true}
			value={props.value}
			options={options}
			onSelect={(v) => props.onSelect(v ?? undefined)}
		/>
	)
}

function layerNodeFilterId(node: HQ.EditableMatchLayerNode) {
	return node.filter.type === 'included-in' || node.filter.type === 'excluded-from' ? node.filter.filterId : undefined
}

function LayerNodeSummary(props: { node: HQ.EditableMatchLayerNode }) {
	const filters = FilterEntityClient.useFilterEntities()
	const filterId = layerNodeFilterId(props.node)
	const entity = filterId ? filters.get(filterId) : undefined
	const filter = entity ? (
		<FilterEntityLabel filter={entity} className="inline-flex" hideProblems />
	) : filterId ? (
		<NodeTree.ValueChip>{filterId}</NodeTree.ValueChip>
	) : (
		<NodeTree.Incomplete />
	)
	return (
		<NodeTree.SummaryText msg={F_Msgs.applyFilterSummary(HistoryMsgs.layerFilterModes[props.node.neg ? 'fails' : 'passes'], filter)} />
	)
}

function LayerNodeEditor(props: NodeProps<HQ.EditableMatchLayerNode>) {
	const { node, path } = props
	const editor = (
		<>
			<ComboBox
				className="w-min"
				title={tr.text(HistoryMsgs.layerFilterModePicker())}
				allowEmpty={false}
				value={node.neg ? 'fails' : 'passes'}
				options={(['passes', 'fails'] as const).map((mode) => ({ value: mode, label: tr.text(HistoryMsgs.layerFilterModes[mode]) }))}
				sort={false}
				onSelect={(mode) =>
					HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
						;(n as HQ.EditableMatchLayerNode).neg = mode === 'fails'
					})
				}
			/>
			<LayerFilterPicker
				value={layerNodeFilterId(node)}
				allowEmpty={false}
				onSelect={(id) =>
					HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
						;(n as HQ.EditableMatchLayerNode).filter = { type: 'included-in', filterId: id }
					})
				}
			/>
		</>
	)
	return <NodeLine {...props} leaf summary={<LayerNodeSummary node={node} />} editor={editor} />
}

type SubqueryMode = keyof typeof HistoryMsgs.subqueryModes

function subqueryMode(node: HQ.EditableSubqueryNode): SubqueryMode {
	switch (node.target) {
		case 'matches':
			return node.neg ? 'no-matches' : 'matches'
		case 'players':
			return node.neg ? 'no-players' : 'players'
		default:
			assertNever(node.target)
	}
}

const SUBQUERY_MODES: Record<SubqueryMode, { target: HQ.SubqueryTarget; neg: boolean }> = {
	matches: { target: 'matches', neg: false },
	'no-matches': { target: 'matches', neg: true },
	players: { target: 'players', neg: false },
	'no-players': { target: 'players', neg: true },
}

function SubqueryEditor(props: NodeProps<HQ.EditableSubqueryNode>) {
	const { node, path, depth } = props
	const mode = subqueryMode(node)
	const editor = (
		<ComboBox
			className="w-min"
			title={tr.text(HistoryMsgs.subqueryModePicker())}
			allowEmpty={false}
			value={mode}
			options={(Object.keys(SUBQUERY_MODES) as SubqueryMode[]).map((m) => ({ value: m, label: tr.text(HistoryMsgs.subqueryModes[m]) }))}
			sort={false}
			onSelect={(next) => {
				if (!next) return
				HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
					Object.assign(n as HQ.EditableSubqueryNode, SUBQUERY_MODES[next as SubqueryMode])
				})
			}}
		/>
	)
	return (
		<NodeLine
			{...props}
			leaf={false}
			summary={<NodeTree.OpWord>{tr.text(HistoryMsgs.subqueryModes[mode])}</NodeTree.OpWord>}
			editor={editor}
		>
			<NodeEditor stores={props.stores} node={node.filter} path={[...path, 'f']} depth={depth + 1} />
		</NodeLine>
	)
}

// -------- match ids --------

// Added by opening one row of a matches result as its events, rather than from the add menu: `match.id` asks the
// same question there.
function MatchIdsEditor(props: NodeProps<HQ.MatchIdsNode>) {
	const { node, path } = props
	const subject = <NodeTree.ColumnWord>{tr.text(HistoryMsgs.columnNames['match.id'])}</NodeTree.ColumnWord>
	const readable = F_Msgs.compTypeReadableNames.in
	const op = node.neg ? readable.negated : readable.plain
	const operand =
		node.matchIds.length === 0 ? (
			<NodeTree.Incomplete />
		) : (
			<NodeTree.ValueRun
				items={node.matchIds.map((id) => (
					<NodeTree.ValueChip key={id}>{id}</NodeTree.ValueChip>
				))}
			/>
		)
	const editor = (
		<>
			{subject}
			<ComboBox
				className={OPERATOR_SELECT_CLASS}
				title={tr.text(F_Msgs.modePicker())}
				allowEmpty={false}
				value={node.neg ? 'notin' : 'in'}
				options={[
					{ value: 'in', label: tr.text(F_Msgs.compOpLabels.in) },
					{ value: 'notin', label: tr.text(F_Msgs.compOpLabels.notin) },
				]}
				sort={false}
				onSelect={(v) =>
					HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
						;(n as HQ.MatchIdsNode).neg = v === 'notin'
					})
				}
			/>
			<Input
				containerClassName="w-56"
				defaultValue={node.matchIds.join(', ')}
				onChange={(e) =>
					HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
						;(n as HQ.MatchIdsNode).matchIds = e.target.value
							.split(',')
							.map((v) => Number(v.trim()))
							.filter((v) => Number.isInteger(v) && v > 0)
					})
				}
			/>
		</>
	)
	return <NodeLine {...props} leaf summary={<NodeTree.SummaryText msg={F_Msgs.compSummary(subject, op, operand)} />} editor={editor} />
}

function FlagValue(props: { id: string }) {
	const orgFlags = useOrgFlags()
	return (
		<span className="inline-flex rounded-sm bg-muted px-1">
			<FlagLabel id={props.id} flags={orgFlags} />
		</span>
	)
}

// -------- player groups --------

function PlayerGroupSummary(props: { node: HQ.EditablePlayerGroupNode }) {
	const { node } = props
	const playerGroupings = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.playerGroupings)
	const orgFlags = useOrgFlags()
	// a grouping deleted since the query was saved has no colours left to show
	const grouping = node.grouping !== undefined ? playerGroupings?.[node.grouping] : undefined
	const groups =
		node.groups.length === 0 ? (
			<NodeTree.Incomplete />
		) : (
			<NodeTree.ValueRun
				items={node.groups.map((group) => (
					<span key={group} className="inline-flex rounded-sm bg-muted px-1 text-xs">
						{grouping ? <GroupLabel name={group} color={PG.getGroupColor(grouping, group, orgFlags)} /> : group}
					</span>
				))}
			/>
		)
	return (
		<span title={tr.text(HistoryMsgs.currentFactsHint())}>
			<NodeTree.OpWord>{tr.text(HistoryMsgs.playerGroupModes[node.neg ? 'notin' : 'in'])}</NodeTree.OpWord> {groups}
		</span>
	)
}

function PlayerGroupNodeEditor(props: NodeProps<HQ.EditablePlayerGroupNode>) {
	const { node, path } = props
	const editor = (
		<>
			<ComboBox
				className="w-min"
				title={tr.text(HistoryMsgs.playerGroupModePicker())}
				allowEmpty={false}
				value={node.neg ? 'notin' : 'in'}
				options={(['in', 'notin'] as const).map((mode) => ({ value: mode, label: tr.text(HistoryMsgs.playerGroupModes[mode]) }))}
				sort={false}
				onSelect={(mode) =>
					HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
						;(n as HQ.EditablePlayerGroupNode).neg = mode === 'notin'
					})
				}
			/>
			<PlayerGroupPicker
				className="flex min-w-0 flex-wrap items-center gap-1 [&>*]:w-48"
				grouping={node.grouping}
				groups={node.groups}
				onChange={(grouping, groups) =>
					HistoryFrame.Actions.updateNode(props.stores, path, (n) => {
						const editable = n as HQ.EditablePlayerGroupNode
						editable.grouping = grouping
						editable.groups = groups
					})
				}
			/>
		</>
	)
	return <NodeLine {...props} leaf summary={<PlayerGroupSummary node={node} />} editor={editor} />
}
