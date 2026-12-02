import type * as LL from '@/models/layer-list.models'

export type DragEndHandler = (evt: { active: DragItem; over?: DropItem }) => void
export type DragEndContext = {
	addHook: (key: string, handler: DragEndHandler) => void
	removeHook: (key: string) => void
}

export type DragItem =
	| {
			type: 'filter-node'
			id: string
	  }
	| {
			// a node of the history page's advanced query tree, by path and tree revision (see dragId in history-advanced-editor)
			type: 'history-node'
			id: string
	  }
	| {
			type: 'layer-item'
			id: LL.ItemId
	  }
	| {
			type: 'history-entry'
			id: number
	  }
	| {
			// a column in the layer-table config editor (id = column name)
			type: 'layer-table-column'
			id: string
	  }
	| {
			// a column in the layer-generation config editor's pick order (id = column name)
			type: 'layer-generation-column'
			id: string
	  }
	| {
			// a rule row in a player grouping's ordered rule list. A rule has no id of its own and its order is its priority,
			// so it's identified by grouping + position -- see ruleDragId (settings-form/editors/player-groupings), which owns the encoding.
			type: 'grouping-rule'
			id: string
	  }
	| {
			// a row in the teamswap counterbalance "picked first" list, identified by position (id = index)
			type: 'counterbalance-preference'
			id: string
	  }
	| {
			// a layer template in the backburner panel (id = BB.ItemId)
			type: 'backburner-item'
			id: string
	  }
	| {
			// a row in a pool's repeat-rule list. Rules are identified by position, so the id is panel + index --
			// see ruleDragId (pool-config-panels), which owns the encoding.
			type: 'repeat-rule'
			id: string
	  }

{
	const _: DragItem = undefined! satisfies { id: string | number }
}

export type DragItemType = DragItem['type']

export function serializeDragItem(item: DragItem) {
	return JSON.stringify([item.type, item.id])
}

export function deserializeDragItem(str: string): DragItem {
	const parsed = JSON.parse(str)
	const [type, id] = parsed
	return { type, id }
}

export type DropItem = {
	type: 'relative-to-drag-item'
	slots: DragItemCursor[]
}

export type DragItemCursor = {
	position: 'before' | 'after' | 'on'
	dragItem: DragItem
}

export function serializeDropItem(item: DropItem) {
	return JSON.stringify([item.type, ...item.slots])
}

export function deserializeDropItem(str: string): DropItem {
	const [type, ...slots] = JSON.parse(str)
	return { type, slots }
}
