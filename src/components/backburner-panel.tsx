import { useQuery } from '@tanstack/react-query'
import * as Icons from 'lucide-react'
import React from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { TriStateCheckbox } from '@/components/ui/tri-state-checkbox'
import * as AppliedFiltersPrt from '@/frame-partials/applied-filters.partial.ts'
import * as LayerQueuePrt from '@/frame-partials/layer-queue.partial'
import * as RequestFrame from '@/frames/backburner-request.frame'
import { useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager'
import * as SelectLayersFrame from '@/frames/select-layers.frame'
import type * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Obj from '@/lib/object-utils'
import * as Rx from '@/lib/rxjs'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as BB_Msgs from '@/messages/backburner.messages'
import * as MsgFmt from '@/messages/format'
import * as UI_Msgs from '@/messages/ui.messages'
import * as BB from '@/models/backburner.models'
import * as CMDH from '@/models/command-help.models'
import * as CB from '@/models/constraint-builders.models'
import type * as DND from '@/models/dndkit.models'
import * as FPM from '@/models/filter-problems.models'
import * as F from '@/models/filter.models'
import * as LL from '@/models/layer-list.models'
import * as L from '@/models/layer.models'
import * as RBAC from '@/rbac.models'
import * as DndKit from '@/systems/dndkit.client'
import * as FilterEntityClient from '@/systems/filter-entity.client'
import * as LLDnd from '@/systems/layer-list-dnd.client'
import * as LayerQueriesClient from '@/systems/layer-queries.client'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'
import * as UPClient from '@/systems/user-presence.client'
import * as UsersClient from '@/systems/users.client'

import { FilterCheckbox, PoolFilterCheckbox } from './applied-filters-panel.tsx'
import ComboBox from './combo-box/combo-box.tsx'
import { CopyableCommand } from './copyable-command.tsx'
import EmojiDisplay from './emoji-display.tsx'
import { EndDropZone } from './end-drop-zone.tsx'
import type { ComparisonHandle, MatchupActions } from './filter-card'
import { Comparison, MatchupConfig } from './filter-card'
import { FilterEntityLabel } from './filter-entity-select.tsx'
import { SkippedFiltersLabel, ProblemsTip } from './filter-problems.tsx'
import { LayerRequester } from './layer-requester'
import { ListEditor } from './list-editor.tsx'
import SelectLayersDialog from './select-layers-dialog.tsx'
import { ButtonGroup } from './ui/button-group'
import { UserAvatar } from './user-avatar.tsx'

type StoresProp = { stores: SquadServerFrame.KeyProp }

type QueueDrop = { itemId: string; filter: F.FilterNode; index: LL.ItemIndex }

// sentinel drop target covering the whole panel, so a queue item can be dropped anywhere on it (including the
// empty state) to become a request. Only enabled while a layer-item is being dragged; the id is never read.
const PANEL_DROP_ITEM: DND.DropItem = {
	type: 'relative-to-drag-item',
	slots: [{ position: 'on', dragItem: { type: 'backburner-item', id: '__backburner-panel__' } }],
}

export default function BackburnerPanel(props: StoresProp) {
	const serverId = props.stores.squadServer!.serverId
	const items = Zus.useStore(props.stores.squadServer!, LayerQueuePrt.Sel.backburner)
	const modified = Zus.useStore(props.stores.squadServer!, LayerQueuePrt.Sel.backburnerModified)
	const canWriteQueue = RbacClient.usePermsCheck(RBAC.perm('queue:write', { serverId: serverId })) === null
	const perms = RbacClient.useSuspendableLoggedInUserPerms()
	const canRequest = canWriteQueue || RBAC.maxLayerRequests(perms, serverId, RBAC.NO_SCOPED_SERVERS) !== undefined

	const [isEditing, setIsEditing] = UPClient.useEditingLayerRequestsState(serverId)
	const numEditors = Zus.useStore(UPClient.Store, (s) => s.layerRequestEditors.size)
	const [forceSave, setForceSave] = React.useState(false)

	const [editorState, setEditorState] = React.useState<{ open: boolean; itemId: string | null }>({ open: false, itemId: null })
	// a request dragged onto the queue whose template still has a choice to make: the Select Layers dialog opens
	// seeded from it, and on commit the picked layer is added to the queue at `index` while the request is consumed
	const [queueDrop, setQueueDrop] = React.useState<QueueDrop | null>(null)
	const dragging = DndKit.useDragging()
	const { ref: panelDropRef, isDropTarget: panelIsDropTarget } = DndKit.useDroppable(PANEL_DROP_ITEM, {
		collisionDetector: LLDnd.pointerInRectCollision,
		disabled: dragging?.type !== 'layer-item' || !canRequest,
	})

	const templateChecks = useBackburnerSatisfiability(items)
	const combinableWith = useCombinability(items)

	const queueKey: LayerQueuePrt.KeyProp = React.useMemo(() => ({ queue: props.stores.squadServer! }), [props.stores.squadServer])

	const consumeRequest = React.useCallback(
		(itemId: string, index: LL.ItemIndex, newItems: LL.NewItem[]) => {
			void LayerQueuePrt.Actions.dispatch(queueKey, { op: 'add', items: newItems, index })
			// consuming the request is a requests-draft edit, committed via the panel's own save
			LayerQueuePrt.Actions.removeBackburnerItems(queueKey, [itemId])
		},
		[queueKey],
	)

	const handleFinishOrSave = () => {
		const shouldSave = modified && (numEditors <= 1 || forceSave)
		// clears layer-request editing across all of this user's clients via the presence reducer fan-out
		setIsEditing(false)
		if (shouldSave) {
			LayerQueuePrt.Actions.saveBackburner(queueKey, { force: forceSave })
		}
		setForceSave(false)
	}

	const saveButtonLabel = tr.text(forceSave ? UI_Msgs.forceSave() : numEditors <= 1 && modified ? UI_Msgs.save() : UI_Msgs.finishEditing())

	DndKit.useDragEnd(
		React.useCallback(
			(event) => {
				if (!event.over) return
				const backburnerSlot = event.over.slots.find((s) => s.dragItem.type === 'backburner-item')
				const queueSlot = event.over.slots.find((s) => s.dragItem.type === 'layer-item')

				if (event.active.type === 'backburner-item') {
					const activeId = event.active.id
					if (backburnerSlot) {
						// reorder or combine within the requests list
						const overId = backburnerSlot.dragItem.id.toString()
						if (activeId === overId) return
						if (backburnerSlot.position === 'on') {
							LayerQueuePrt.Actions.combineBackburnerItems(queueKey, overId, activeId)
							return
						}
						const currentItems = LayerQueuePrt.Sel.backburner(Zus.getState(props.stores.squadServer!))
						const fromIndex = currentItems.findIndex((item) => item.itemId === activeId)
						let targetIndex = currentItems.findIndex((item) => item.itemId === overId)
						if (fromIndex === -1 || targetIndex === -1) return
						if (backburnerSlot.position === 'after') targetIndex++
						// the reorder op removes the item before re-inserting, which shifts downstream indices by one
						if (fromIndex < targetIndex) targetIndex--
						LayerQueuePrt.Actions.reorderBackburnerItem(queueKey, activeId, targetIndex)
						return
					}
					if (queueSlot && canWriteQueue) {
						const item = LayerQueuePrt.Sel.backburner(Zus.getState(props.stores.squadServer!)).find((i) => i.itemId === activeId)
						if (!item) return
						const queueList = LayerQueuePrt.Sel.layerList(Zus.getState(props.stores.squadServer!))
						const cursors = LL.dropItemToLLItemCursors(event.over)
						const resolved = cursors[0] ? LL.resolveCursorIndex(queueList, cursors[0]) : undefined
						const index = resolved ?? { outerIndex: 0, innerIndex: null }
						void onlyMatchingLayer(item.filter).then((layerId) => {
							// a template with a single solution has nothing left to pick, so skip the dialog
							if (layerId) consumeRequest(item.itemId, index, [{ type: 'single-list-item', layerId }])
							else setQueueDrop({ itemId: item.itemId, filter: item.filter, index })
						})
					}
					return
				}

				if (event.active.type === 'layer-item' && backburnerSlot && canRequest) {
					// dragged a queue item into the requests: create a template capturing its layer, and move it out of
					// the queue by removing the original
					const queueList = LayerQueuePrt.Sel.layerList(Zus.getState(props.stores.squadServer!))
					const item = LL.findItemById(queueList, event.active.id)?.item
					if (!item || LL.isVoteItem(item) || !item.layerId) return
					LayerQueuePrt.Actions.addBackburnerItem(queueKey, { filter: BB.templateFromLayer(L.toLayer(item.layerId)) })
					if (canWriteQueue) LayerQueuePrt.Actions.dispatchItemOp(queueKey, event.active.id, { op: 'delete' }, { undoToast: true })
				}
			},
			[queueKey, props.stores.squadServer, canWriteQueue, canRequest, consumeRequest],
		),
	)

	const commitQueueDrop = React.useCallback(
		(newItems: LL.NewItem[]) => {
			// side effects must NOT live in a setState updater: StrictMode invokes updaters twice in dev, which
			// double-dispatched the add. Read the pending drop directly and clear it separately.
			if (!queueDrop) return
			consumeRequest(queueDrop.itemId, queueDrop.index, newItems)
			setQueueDrop(null)
		},
		[queueDrop, consumeRequest],
	)

	const commandSettings = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.commands.requestLayer)
	const commandExamples = commandSettings ? CMDH.buildExamples('requestLayer', commandSettings, { reasons: [] }) : []
	const commandExample: CMDH.CommandExample | undefined = commandExamples[0]

	if (items.length === 0 && !canRequest) return null

	const showDropHint = dragging?.type === 'layer-item' && canRequest

	return (
		<div
			ref={panelDropRef}
			className={cn(
				'mx-2 mt-1 border-t border-line pt-1.5',
				// an overlay, since the list's well would paint over the panel's own ring and background
				showDropHint &&
					'relative after:pointer-events-none after:absolute after:inset-0 after:ring-2 after:ring-inset after:ring-pri/50',
				showDropHint && panelIsDropTarget && 'after:bg-pri/15 after:ring-pri',
			)}
			{...{ [LLDnd.BOUNDS_ATTR]: '' }}
		>
			<div className="flex flex-wrap items-center gap-2 min-h-(--ctl)">
				<span className="fd-cond font-bold text-base flex items-center gap-1.5">
					{tr.text(BB_Msgs.heading(items.length))}
					{modified && <Badge variant="outline">{tr.text(BB_Msgs.unsavedBadge())}</Badge>}
					<Tooltip pinnable>
						<TooltipTrigger asChild>
							<Icons.Info className="size-3 text-text-3" />
						</TooltipTrigger>
						<TooltipContent className="max-w-72">
							<p>{tr.text(BB_Msgs.panelHelp())}</p>
							<br />
							<p>
								{tr.text(BB_Msgs.commandExampleLabel())}{' '}
								<CopyableCommand cmdString={commandExample?.command} chatCommand="ChatToAdmin" />
							</p>
						</TooltipContent>
					</Tooltip>
				</span>
				<span className="flex-1" />
				<span className="flex items-center gap-1">
					{canRequest &&
						(isEditing ? (
							<>
								<Tooltip help>
									<TooltipTrigger asChild>
										<Button
											variant="ghost"
											size="icon-sm"
											disabled={!modified}
											onClick={() => LayerQueuePrt.Actions.resetBackburner(queueKey)}
										>
											<Icons.Undo2 className="rtl:-scale-x-100" />
										</Button>
									</TooltipTrigger>
									<TooltipContent>{tr.text(BB_Msgs.revertToSaved())}</TooltipContent>
								</Tooltip>
								<Button size="sm" onClick={() => setEditorState({ open: true, itemId: null })}>
									<Icons.ListPlus />
									{tr.text(BB_Msgs.requestLayer())}
								</Button>
								<ButtonGroup>
									<Tooltip help>
										<TooltipTrigger asChild>
											<Button
												size="icon-sm"
												variant={forceSave ? 'destructive' : 'default'}
												onClick={() => setForceSave(!forceSave)}
											>
												<Icons.Sword />
											</Button>
										</TooltipTrigger>
										<TooltipContent>{tr.text(BB_Msgs.toggleForceSaveHint())}</TooltipContent>
									</Tooltip>
									<Button size="sm" variant={forceSave ? 'destructive' : 'primary'} onClick={handleFinishOrSave}>
										{saveButtonLabel}
									</Button>
								</ButtonGroup>
							</>
						) : (
							<Button size="sm" aria-label={tr.text(BB_Msgs.editRequests())} onClick={() => setIsEditing(true)}>
								<Icons.Edit />
								{tr.text(BB_Msgs.startEditing())}
							</Button>
						))}
				</span>
			</div>
			<div className={cn('fd-well mt-1.5 mb-2', items.length === 0 && 'px-2 py-1.5')}>
				{items.length === 0 && <span className="text-sm text-text-3">{tr.text(BB_Msgs.noRequests())}</span>}
				<ul>
					{items.map((item, index) => (
						<React.Fragment key={item.itemId}>
							{index === 0 && <RowSeparator slot={{ position: 'before', itemId: item.itemId }} />}
							<BackburnerRow
								stores={props.stores}
								itemId={item.itemId}
								canWriteQueue={canWriteQueue}
								canRequest={canRequest}
								satisfiable={templateChecks?.satisfiable[item.itemId]}
								invalid={templateChecks?.invalid[item.itemId]}
								combinable={combinableWith?.[item.itemId] ?? false}
								onEdit={() => setEditorState({ open: true, itemId: item.itemId })}
							/>
							<RowSeparator slot={{ position: 'after', itemId: item.itemId }} />
						</React.Fragment>
					))}
				</ul>
			</div>
			<BackburnerItemDialog
				stores={props.stores}
				open={editorState.open}
				itemId={editorState.itemId}
				onClose={() => setEditorState((prev) => ({ ...prev, open: false }))}
			/>
			<QueueDropDialog stores={props.stores} drop={queueDrop} onCommit={commitQueueDrop} onClose={() => setQueueDrop(null)} />
		</div>
	)
}

// the Select Layers dialog shown when a request is dragged into the queue: the menu is seeded from the request's
// template (matchup left -> Team 1, right -> Team 2) so the user only has to narrow to a concrete layer
function QueueDropDialog(props: StoresProp & { drop: QueueDrop | null; onCommit: (items: LL.NewItem[]) => void; onClose: () => void }) {
	if (!props.drop) return null
	// keyed on the request, so dropping a different one remounts and reseeds from its template
	return (
		<QueueDropDialogContent
			key={props.drop.itemId}
			stores={props.stores}
			drop={props.drop}
			onCommit={props.onCommit}
			onClose={props.onClose}
		/>
	)
}

function QueueDropDialogContent(props: StoresProp & { drop: QueueDrop; onCommit: (items: LL.NewItem[]) => void; onClose: () => void }) {
	// createInput mints an instanceId, so it has to run once per mount rather than once per render
	const [frameInput] = React.useState(() =>
		SelectLayersFrame.createInput({ startingTemplate: props.drop.filter, listHost: props.stores.squadServer }),
	)
	const frameKey = useFrameLifecycle(SelectLayersFrame.frame, { input: frameInput })
	useFrameTeardownOnUnmount(frameKey)

	return (
		<SelectLayersDialog
			title={tr.text(BB_Msgs.addRequestedLayerTitle())}
			open={true}
			onOpenChange={(open) => !open && props.onClose()}
			stores={{ selectLayers: frameKey, listHost: props.stores.squadServer }}
			selectQueueItems={props.onCommit}
		/>
	)
}

// the one layer a template leaves to pick, or null when there is still a choice to make (also on a failed
// query, which falls back to the picker). The matchup is locked the way the dialog seeds it -- left spec to
// team 1 -- so an either-orientation template of a single layer counts as one option rather than two
async function onlyMatchingLayer(filter: F.FilterNode): Promise<L.LayerId | null> {
	const parts = BB.parseTemplateParts(filter)
	const oriented = parts.matchup ? BB.buildTemplateFilter({ ...parts, matchup: { ...parts.matchup, locked: true } }) : filter
	try {
		const packet = await Rx.firstValueFrom(
			LayerQueriesClient.queryLayers$({
				constraints: [CB.filterAnon('backburner-drop', oriented)],
				pageSize: 2,
				sort: null,
			}).pipe(Rx.filter((packet) => packet.code === 'layers-page')),
		)
		return packet.totalCount === 1 ? (packet.layers[0]?.id ?? null) : null
	} catch (error) {
		console.warn('backburner drop match query failed:', error)
		return null
	}
}

// per-item "still has solutions" flags and the errors of templates whose own filter cannot be applied, refreshed
// when the items change. Templates carry their own filters
// (incl. generation constraints), so the probe applies nothing on top; do-not-repeat rules stay out (transient),
// matching the server's request-time validation.
function useBackburnerSatisfiability(items: BB.BackburnerItem[]) {
	// items carry bigint owner ids, which dep keys can't stringify; the templates are the queried part anyway
	const templates = items.map((item) => ({ itemId: item.itemId, filter: item.filter }))
	const depKey = LayerQueriesClient.useDepKey({ templates })
	return useQuery({
		queryKey: ['backburner-satisfiable', depKey],
		enabled: items.length > 0,
		queryFn: async () => {
			const res = await LayerQueriesClient.checkBackburnerTemplates({ constraints: [], templates })
			if (res.code !== 'ok') return NO_TEMPLATE_CHECKS
			return { satisfiable: res.satisfiable, invalid: Obj.map(res.invalid, (errors) => FPM.errorLines(errors)) }
		},
	}).data
}

// `invalid` holds the problem lines of each template whose own filter cannot be applied
const NO_TEMPLATE_CHECKS: { satisfiable: Record<string, boolean>; invalid: Record<string, FPM.ProblemLine[]> } = {
	satisfiable: {},
	invalid: {},
}

// while a backburner row is being dragged: which OTHER rows its template can merge into. A merge that fails
// outright (conflicting filters) or would have no solutions is uncombinable; the server re-validates on dispatch.
function useCombinability(items: BB.BackburnerItem[]) {
	const dragging = DndKit.useDragging()
	const draggingId = dragging?.type === 'backburner-item' ? dragging.id : null
	const dragged = draggingId ? items.find((item) => item.itemId === draggingId) : undefined
	// each candidate probed as if the dragged template were merged into it (bigint owner ids kept out of the key)
	const { templates, conflicted } = React.useMemo(() => {
		const templates: { itemId: string; filter: F.FilterNode }[] = []
		const conflicted: string[] = []
		if (dragged) {
			for (const item of items) {
				if (item.itemId === dragged.itemId) continue
				const merged = BB.mergeTemplateFilters(item.filter, dragged.filter)
				if (merged.code === 'ok') templates.push({ itemId: item.itemId, filter: merged.filter })
				else conflicted.push(item.itemId)
			}
		}
		return { templates, conflicted }
	}, [items, dragged])
	const depKey = LayerQueriesClient.useDepKey({ templates, conflicted })
	return useQuery({
		queryKey: ['backburner-combinable', depKey],
		enabled: templates.length > 0 || conflicted.length > 0,
		queryFn: async () => {
			const res = await LayerQueriesClient.checkBackburnerTemplates({ constraints: [], templates })
			const satisfiable = res.code === 'ok' ? { ...res.satisfiable } : {}
			for (const itemId of conflicted) satisfiable[itemId] = false
			return satisfiable
		},
	}).data
}

function RowSeparator(props: { slot: { position: 'before' | 'after'; itemId: string } }) {
	const dropItem: DND.DropItem = {
		type: 'relative-to-drag-item',
		slots: [{ position: props.slot.position, dragItem: { type: 'backburner-item', id: props.slot.itemId } }],
	}
	const dragging = DndKit.useDragging()
	const { ref, isDropTarget } = DndKit.useDroppable(dropItem, {
		collisionDetector: LLDnd.separatorCollision,
		disabled: dragging?.type !== 'backburner-item',
	})
	return (
		<Separator
			ref={ref}
			className="w-full h-0.5 -my-px bg-transparent shadow-none data-[is-over=true]:bg-pri"
			data-is-over={isDropTarget}
			{...{ [LLDnd.SEPARATOR_ATTR]: '' }}
		/>
	)
}

// covers the end of a row while another request is dragged, and combines the two when dropped on
function CombineDropZone(props: { itemId: string; combinable: boolean }) {
	return (
		<EndDropZone
			dropItem={{ type: 'relative-to-drag-item', slots: [{ position: 'on', dragItem: { type: 'backburner-item', id: props.itemId } }] }}
			icon={<Icons.Combine />}
			label={tr.text(props.combinable ? BB_Msgs.combineDropLabel() : BB_Msgs.uncombinableDropLabel())}
			tone={props.combinable ? 'pri' : 'danger'}
		/>
	)
}

function BackburnerRow(
	props: StoresProp & {
		itemId: string
		canWriteQueue: boolean
		canRequest: boolean
		satisfiable: boolean | undefined
		// the problems of the template's own filter, when it cannot be applied
		invalid: FPM.ProblemLine[] | undefined
		combinable: boolean
		onEdit: () => void
	},
) {
	const item = Zus.useStore(props.stores.squadServer!, LayerQueuePrt.Sel.backburnerItem(props.itemId))
	const displayedMutation = Zus.useStore(props.stores.squadServer!, LayerQueuePrt.Sel.backburnerItemDisplayedMutation(props.itemId))
	const loggedInUserId = UsersClient.loggedInUserId
	const dragging = DndKit.useDragging()

	const {
		ref: dragRef,
		handleRef: dragHandleRef,
		isDragging,
	} = DndKit.useDraggable({ type: 'backburner-item', id: props.itemId }, { feedback: 'default' })

	if (!item) return null
	const isOwn = loggedInUserId !== undefined && item.source.discordId === loggedInUserId
	const canEdit = props.canWriteQueue || isOwn
	const draggingOther = dragging?.type === 'backburner-item' && dragging.id !== props.itemId
	const underEndZone = 'group-data-[end-zone]/request:invisible'

	const queueKey: LayerQueuePrt.KeyProp = { queue: props.stores.squadServer! }

	return (
		<li
			ref={dragRef}
			data-is-dragging={isDragging}
			data-mutation={displayedMutation}
			{...{ [LLDnd.ROW_ATTR]: 'single' satisfies LLDnd.RowKind }}
			className={cn(
				'group/request flex items-center gap-2 min-h-(--row) px-1.5 text-sm border-t border-[#1f1f21] first-of-type:border-t-0 hover:bg-white/4 data-[is-dragging=true]:opacity-50 data-[end-zone]:relative',
				'shadow-[inset_3px_0_0_transparent] data-[mutation=added]:shadow-[inset_3px_0_0_var(--ok)] data-[mutation=moved]:shadow-[inset_3px_0_0_var(--info-c)] data-[mutation=edited]:shadow-[inset_3px_0_0_var(--warn)] rtl:data-[mutation=added]:shadow-[inset_-3px_0_0_var(--ok)] rtl:data-[mutation=moved]:shadow-[inset_-3px_0_0_var(--info-c)] rtl:data-[mutation=edited]:shadow-[inset_-3px_0_0_var(--warn)]',
			)}
		>
			{draggingOther && <CombineDropZone itemId={props.itemId} combinable={props.combinable} />}
			<button
				type="button"
				ref={dragHandleRef}
				className={cn('flex size-4 items-center justify-center cursor-grab text-text-3 hover:text-text', !canEdit && 'invisible')}
				disabled={!canEdit}
			>
				<Icons.GripVertical className="size-3.5" />
			</button>
			{!props.invalid && props.satisfiable !== undefined && (
				<Tooltip>
					<TooltipTrigger asChild>
						<span className={cn('size-[7px] shrink-0 rounded-full', props.satisfiable ? 'bg-ok' : 'bg-warn')} />
					</TooltipTrigger>
					<TooltipContent>{tr.text(props.satisfiable ? BB_Msgs.satisfiableHint() : BB_Msgs.unsatisfiableHint())}</TooltipContent>
				</Tooltip>
			)}
			<TemplateDisplay filter={item.filter} className="min-w-0 flex-1 truncate" />
			{props.invalid && (
				<ProblemsTip
					heading={tr.text(BB_Msgs.cannotBeAppliedHint())}
					lines={props.invalid}
					fallbackLabel={tr.text(BB_Msgs.thisRequest())}
					triggerClassName={cn('min-w-0', underEndZone)}
				>
					<Badge variant="destructive" className="min-w-0">
						<Icons.TriangleAlert className="size-3 shrink-0" />
						<span className="truncate">{tr.text(BB_Msgs.cannotBeAppliedLabel())}</span>
					</Badge>
				</ProblemsTip>
			)}
			<span className={cn('flex', underEndZone)}>
				<RequestOwner source={item.source} />
			</span>
			{(canEdit || props.canRequest) && (
				<span className={cn('fd-grp', underEndZone)}>
					{props.canRequest && (
						<Tooltip help>
							<TooltipTrigger asChild>
								<Button
									size="icon-sm"
									aria-label={tr.text(BB_Msgs.cloneRequest())}
									onClick={() => LayerQueuePrt.Actions.addBackburnerItem(queueKey, { filter: item.filter })}
								>
									<Icons.Copy />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{tr.text(BB_Msgs.cloneRequestHint())}</TooltipContent>
						</Tooltip>
					)}
					{canEdit && (
						<>
							<Button size="icon-sm" aria-label={tr.text(BB_Msgs.editRequest())} onClick={props.onEdit}>
								<Icons.Pencil />
							</Button>
							<Button
								size="icon-sm"
								aria-label={tr.text(BB_Msgs.removeRequest())}
								onClick={() => LayerQueuePrt.Actions.removeBackburnerItems(queueKey, [props.itemId])}
							>
								<Icons.X />
							</Button>
						</>
					)}
				</span>
			)}
		</li>
	)
}

// who asked for the layer. A request made in chat by a player with no linked discord account has no avatar, so it is
// named in text instead.
function RequestOwner(props: { source: BB.BackburnerItem['source'] }) {
	if (props.source.discordId !== undefined) return <UserAvatar userId={props.source.discordId} label={tr.text(BB_Msgs.requestedBy())} />
	return <LayerRequester requester={props.source} className="max-w-32 truncate text-muted-foreground" />
}

// what a template constrains, LayerDisplay-style but without team color-coding
function TemplateDisplay(props: { filter: F.FilterNode; className?: string }) {
	const filterEntities = FilterEntityClient.useFilterEntities()
	const parts = BB.templateDisplayParts(tr, props.filter, (id) => filterEntities.get(id)?.name)
	return (
		<span className={cn('font-mono text-sm', props.className)} title={parts.map((part) => part.text).join(' \u00b7 ')}>
			{parts.map((part, index) => {
				const entity = part.filterId ? filterEntities.get(part.filterId) : undefined
				// an excluded filter is indicated by its miss indicator, the same way the applied-filters panel reads it
				const emoji = part.excluded ? (entity?.invertedEmoji ?? entity?.emoji) : entity?.emoji
				return (
					<React.Fragment key={part.filterId ?? part.text}>
						{index > 0 && <span className="text-muted-foreground">{' \u00b7 '}</span>}
						<span className="inline-flex items-center gap-1 align-middle">
							{emoji && <EmojiDisplay emoji={emoji} size="sm" />}
							<span>{part.text}</span>
						</span>
					</React.Fragment>
				)
			})}
		</span>
	)
}

function BackburnerItemDialog(props: StoresProp & { open: boolean; itemId: string | null; onClose: () => void }) {
	return (
		<Dialog open={props.open} onOpenChange={(open) => !open && props.onClose()}>
			<DialogContent className="max-w-4xl">
				{/* mounted only while the dialog is presented, so the request frame lives exactly that long. keyed so
				    editing a different request reseeds the form */}
				<BackburnerItemDialogBody key={props.itemId ?? '__new__'} stores={props.stores} itemId={props.itemId} onClose={props.onClose} />
			</DialogContent>
		</Dialog>
	)
}

function BackburnerItemDialogBody(props: StoresProp & { itemId: string | null; onClose: () => void }) {
	const [frameInput] = React.useState(() => {
		// the item is captured on open, so later live updates can't reseed the form mid-edit
		const item = props.itemId
			? LayerQueuePrt.Sel.backburner(Zus.getState(props.stores.squadServer!)).find((i) => i.itemId === props.itemId)
			: undefined
		return RequestFrame.createInput({ startingFilter: item?.filter, listHost: props.stores.squadServer })
	})
	const frameKey = useFrameLifecycle(RequestFrame.frame, { input: frameInput })
	useFrameTeardownOnUnmount(frameKey)

	function save() {
		const filter = RequestFrame.Sel.templateFilter(Zus.getState(frameKey))
		if (filter.type === 'and' && filter.children.length === 0) {
			toast.warning(...tr.toast(BB_Msgs.emptyRequest()))
			return
		}
		const queueKey: LayerQueuePrt.KeyProp = { queue: props.stores.squadServer! }
		if (props.itemId) LayerQueuePrt.Actions.updateBackburnerItem(queueKey, props.itemId, { filter })
		else LayerQueuePrt.Actions.addBackburnerItem(queueKey, { filter })
		props.onClose()
	}

	return (
		<>
			<DialogHeader>
				<DialogTitle>{props.itemId ? tr.text(BB_Msgs.editRequestTitle()) : tr.text(BB_Msgs.newRequestTitle())}</DialogTitle>
			</DialogHeader>
			<RequestEditor stores={{ backburnerRequest: frameKey, squadServer: props.stores.squadServer }} />
			<DialogFooter className="items-center">
				<MatchingCount stores={{ backburnerRequest: frameKey }} />
				<Button variant="outline" onClick={props.onClose}>
					{tr.text(BB_Msgs.cancel())}
				</Button>
				<Button submitChord="manual" variant="primary" onClick={save}>
					{props.itemId ? tr.text(BB_Msgs.applyRequest()) : tr.text(BB_Msgs.addRequest())}
				</Button>
			</DialogFooter>
		</>
	)
}

function RequestEditor(props: { stores: RequestFrame.KeyProp & Partial<SquadServerFrame.KeyProp> }) {
	const key = props.stores.backburnerRequest
	const [activeTab, matchup, preserved] = Zus.useStore(
		key,
		Zus.useDeep((s) => [s.activeTab, s.matchup, s.preserved] as const),
	)
	const matchupSideOptions = Zus.useStore(
		key,
		Zus.useDeep((s) => s.matchupSideOptions),
	)
	// per side and dimension: only values that keep at least one layer possible, given everything else picked
	const allowedTeamValues = (side: 0 | 1, column: F.TeamColumn): string[] | undefined => matchupSideOptions?.[side]?.[column]

	const matchupActions: MatchupActions = {
		// the operator select is hidden: a layer request is always allow-matchups
		setType: () => {},
		setLocked: (locked) => RequestFrame.Actions.updateMatchup(props.stores, (node) => ({ ...node, locked })),
		swapTeams: () => RequestFrame.Actions.updateMatchup(props.stores, (node) => ({ ...node, teams: [node.teams[1], node.teams[0]] })),
		setTeamValues: (teamIndex, column, values) =>
			RequestFrame.Actions.updateMatchup(props.stores, (node) => {
				const teams: [F.MatchupTeamSpec, F.MatchupTeamSpec] = [...node.teams]
				teams[teamIndex] = { ...teams[teamIndex], [column]: values.length > 0 ? values : undefined }
				return { ...node, teams }
			}),
	}

	// parts the form doesn't edit but a chat request may carry; preserved on save
	const extras = [...preserved.sizes, ...(preserved.other.length > 0 ? [tr.text(BB_Msgs.customConditions(preserved.other.length))] : [])]

	const menuGridClass = 'grid grid-cols-[auto_min-content_auto_auto] gap-2 [&_button[role=combobox]]:w-full [&_button[role=combobox]]:px-2'

	return (
		<div className="flex gap-4">
			<div className="min-w-0 flex-1 space-y-3">
				<Tabs
					value={activeTab}
					onValueChange={(value) => RequestFrame.Actions.setActiveTab(props.stores, value as RequestFrame.IdentityTab)}
				>
					<TabsList className="grid w-full grid-cols-2">
						<TabsTrigger value="components">{tr.text(BB_Msgs.componentsTab())}</TabsTrigger>
						<TabsTrigger value="layer">{tr.text(BB_Msgs.specificLayerTab())}</TabsTrigger>
					</TabsList>
					<TabsContent value="components">
						<div className={menuGridClass}>
							{RequestFrame.COMPONENT_FIELDS.map((field) => (
								<RequestMenuField key={field} field={field} stores={props.stores} />
							))}
						</div>
					</TabsContent>
					<TabsContent value="layer">
						<div className={menuGridClass}>
							<RequestMenuField field="Layer" stores={props.stores} />
						</div>
					</TabsContent>
				</Tabs>
				<div className="flex items-start gap-2">
					<span className="w-20 shrink-0 pt-2 text-sm text-muted-foreground">{tr.text(BB_Msgs.matchupLabel())}</span>
					<MatchupConfig
						node={matchup}
						actions={matchupActions}
						allowedTeamValues={allowedTeamValues}
						// the dialog's possible-value queries pin pair columns directly, which the vehicle pairs cannot do
						columns={F.PHYSICAL_TEAM_COLUMNS}
					/>
				</div>
				{extras.length > 0 && (
					<p className="text-xs text-muted-foreground">{tr.text(BB_Msgs.alsoConstrainedBy(MsgFmt.formatList(extras)))}</p>
				)}
			</div>
			<RequestFiltersColumn stores={props.stores} />
		</div>
	)
}

// The dialog's filter column: the pool's configured quick-pick filters as pinned tri-state checkboxes,
// and below them the freely-chosen filters as one row each (picker + invert toggle + remove)
function RequestFiltersColumn(props: { stores: RequestFrame.KeyProp & Partial<SquadServerFrame.KeyProp> }) {
	const key = props.stores.backburnerRequest
	const filterEntities = FilterEntityClient.useFilterEntities()
	const poolFilterId = Zus.useStore(props.stores.squadServer ?? null, (s) =>
		s ? (s.settings.saved.queue.mainPool.poolFilter?.filterId ?? null) : null,
	)
	const selectableFilterIds = Zus.useStore(
		props.stores.squadServer ?? null,
		Zus.useShallow((s) => (s ? s.settings.saved.queue.mainPool.defaultSelectable.map((c) => c.filterId) : [])),
	)
	const extraIds = Zus.useStore(
		key,
		Zus.useDeep((s) => Array.from(s.appliedFilters.localExtraFilters ?? [])),
	).filter((id) => !selectableFilterIds.includes(id))
	const filterStates = Zus.useStore(
		key,
		Zus.useDeep((s) => Object.fromEntries(s.appliedFilters.filterStates)),
	)

	const appliedKey: AppliedFiltersPrt.KeyProp = { appliedFilters: key }
	const taken = new Set([...(poolFilterId ? [poolFilterId] : []), ...selectableFilterIds, ...extraIds])
	const optionsFor = (own?: string) =>
		Array.from(filterEntities.values())
			.filter((filter) => filter.id !== poolFilterId && !selectableFilterIds.includes(filter.id))
			.map((filter) => ({
				value: filter.id,
				label: <FilterEntityLabel filter={filter} />,
				keywords: [filter.name],
				disabled: filter.id !== own && taken.has(filter.id),
			}))
	const exhausted = optionsFor().every((option) => option.disabled)

	const addExtra = (filterId: string) => {
		AppliedFiltersPrt.Actions.selectExtraFilters(appliedKey, (prev) => [...prev, filterId])
		AppliedFiltersPrt.Actions.setAppliedFilterState(appliedKey, filterId, 'regular')
	}
	const removeExtra = (filterId: string) =>
		AppliedFiltersPrt.Actions.selectExtraFilters(appliedKey, (prev) => prev.filter((id) => id !== filterId))
	const replaceExtra = (previousId: string, nextId: string) => {
		const applyAs = filterStates[previousId] ?? 'regular'
		AppliedFiltersPrt.Actions.selectExtraFilters(appliedKey, (prev) => prev.map((id) => (id === previousId ? nextId : id)))
		AppliedFiltersPrt.Actions.setAppliedFilterState(appliedKey, nextId, applyAs)
	}

	return (
		<div className="w-64 shrink-0 space-y-2 border-s ps-4">
			<span className="text-sm font-medium">{tr.text(BB_Msgs.filtersHeading())}</span>
			{(poolFilterId !== null || selectableFilterIds.length > 0) && (
				<div className="flex flex-col items-start gap-1">
					<PoolFilterCheckbox stores={{ listHost: props.stores.squadServer, appliedFilters: key }} />
					{selectableFilterIds.map((filterId) => (
						<FilterCheckbox key={filterId} filterId={filterId} stores={appliedKey} />
					))}
				</div>
			)}
			<ListEditor
				items={extraIds}
				itemKey={(filterId) => filterId}
				addLabel={tr.text(BB_Msgs.addFilter())}
				addDisabled={exhausted}
				onRemove={removeExtra}
				renderItem={(filterId) => (
					<>
						<ComboBox
							title={tr.text(BB_Msgs.filterPicker())}
							className="w-full min-w-0"
							value={filterId}
							options={optionsFor(filterId)}
							onSelect={(next) => next && next !== filterId && replaceExtra(filterId, next)}
						/>
						<TriStateCheckbox
							checked={filterStates[filterId] ?? 'disabled'}
							onCheckedChange={(applyAs) => AppliedFiltersPrt.Actions.setAppliedFilterState(appliedKey, filterId, applyAs)}
						/>
					</>
				)}
				renderAddControl={({ ref, done }) => (
					<ComboBox
						ref={ref}
						title={tr.text(BB_Msgs.filterPicker())}
						className="w-full min-w-0"
						placeholder={tr.text(BB_Msgs.selectFilter())}
						value={undefined}
						options={optionsFor()}
						onSelect={(next) => {
							if (next) addExtra(next)
							done()
						}}
					/>
				)}
			/>
		</div>
	)
}

// one row of the pared-down filter menu: a comparison locked to its column plus a clear button, options
// narrowed to the values that still have matches (same behavior as the layer-select menu)
function RequestMenuField(props: { field: string; stores: RequestFrame.KeyProp }) {
	const key = props.stores.backburnerRequest
	const ref = React.useRef<ComparisonHandle>(null)
	const [comp, possibleValues] = Zus.useStore(
		key,
		Zus.useDeep((s) => [s.filterMenu.menuItems[props.field], s.filterMenuItemPossibleValues?.[props.field]] as const),
	)
	if (!comp) return null
	return (
		<>
			<Comparison
				ref={ref}
				columnEditable={false}
				node={comp}
				allowedEnumValues={possibleValues}
				lockOnSingleOption
				highlight={F.editableCompHasValue(comp)}
				onSetAllValuesAllowed={() => Zus.getState(key).resetAllConstraints()}
				onSetAllValuesAllowedLabel={tr.text(BB_Msgs.clearOtherConstraints())}
				setNode={(update) => RequestFrame.Actions.setMenuComparison(props.stores, props.field, update)}
			/>
			<Button
				disabled={!F.editableCompHasValue(comp)}
				variant="ghost"
				size="icon"
				onClick={() => {
					RequestFrame.Actions.resetMenuField(props.stores, props.field)
					ref.current?.clear(true)
				}}
			>
				<Icons.Trash />
			</Button>
		</>
	)
}

function MatchingCount(props: { stores: RequestFrame.KeyProp }) {
	const count = Zus.useStore(props.stores.backburnerRequest, (s) => s.matchingCount)
	const problemLines = Zus.useStore(props.stores.backburnerRequest, RequestFrame.Sel.countProblemLines)
	const skipped = Zus.useStore(props.stores.backburnerRequest, RequestFrame.Sel.countSkipped)
	if (count === null) return null
	return (
		<span className="me-auto flex min-w-0 items-center gap-2">
			<span className={cn('shrink-0 text-xs', count === 0 ? 'text-warn' : 'text-muted-foreground')}>
				{tr.text(count === 0 ? BB_Msgs.noMatchingLayers() : BB_Msgs.matchingLayers(count))}
			</span>
			<SkippedFiltersLabel lines={problemLines} count={skipped} className="min-w-0 text-xs" />
		</span>
	)
}
