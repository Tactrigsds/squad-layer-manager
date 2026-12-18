import type * as Im from 'immer'
import React from 'react'

import type * as LayerFilterMenuPrt from '@/frame-partials/layer-filter-menu.partial.ts'
import type * as ListHostPrt from '@/frame-partials/list-host.partial'
import * as Arr from '@/lib/array-utils'
import type * as FRM from '@/lib/frame'
import * as Obj from '@/lib/object-utils'
import * as RSel from '@/lib/reselect'
import * as Rx from '@/lib/rxjs'
import * as SetUtils from '@/lib/set-utils'
import * as Zus from '@/lib/zustand'
import * as CS from '@/models/context-shared.models'
import * as FPM from '@/models/filter-problems.models'
import type * as F from '@/models/filter.models'
import * as LC from '@/models/layer-columns.models'
import * as LQY from '@/models/layer-queries.models.ts'
import * as L from '@/models/layer.models'
import * as VEH from '@/models/vehicles.models'
import * as RBAC from '@/rbac.models'
import * as LayerQueriesClient from '@/systems/layer-queries.client'
import type * as RbacClient from '@/systems/rbac.client'
import * as UsersClient from '@/systems/users.client'

export type { PostProcessedLayer } from '@/systems/layer-queries.shared'

export type InputArgs = {
	pageSize?: number
	sort?: LQY.LayersQueryInput['sort']
	visibleColumns?: string[]
	maxSelected?: number
	minSelected?: number
	selected?: L.LayerId[]
	colConfig: LQY.EffectiveColumnAndTableConfig
}

export type Input = {
	pageSize: number
	sort: LQY.LayersQuerySort | null
	columnVisibility: Record<string, boolean>
	maxSelected: number | null
	minSelected: number | null
	selected: L.LayerId[]
	colConfig: LQY.EffectiveColumnAndTableConfig
}

export function getInputDefaults(args: InputArgs): Input {
	const sort = Obj.deepClone(args.sort ?? args.colConfig.defaultSortBy)
	if (sort.type === 'random' && !sort.seed) {
		// we want to ensure that there's always a seed here to ensure we don't run into non-deterministic cache issues with react query
		// note that we also always reseed after a reset
		sort.seed = LQY.getSeed()
	}

	const columnVisibility: Record<string, boolean> = {}
	for (const colName of Object.keys(args.colConfig.defs)) {
		columnVisibility[colName] = false
	}
	for (const col of args.colConfig.orderedColumns) {
		columnVisibility[col.name] = col.visible ?? true
	}

	if (args.visibleColumns) {
		for (const colName of args.visibleColumns) {
			columnVisibility[colName] = true
		}
	}
	const input: Input = {
		pageSize: args.pageSize ?? 10,
		sort,
		columnVisibility,
		maxSelected: args.maxSelected ?? null,
		minSelected: args.minSelected ?? null,
		selected: args.selected ?? [],
		colConfig: args.colConfig,
	}

	if (input.minSelected !== null && input.selected.length < input.minSelected) {
		input.selected = []
	}
	if (input.maxSelected !== null && input.selected.length > input.maxSelected) {
		input.selected = input.selected.slice(0, input.maxSelected)
	}

	return input
}

export function reset(input: Input, draft: Im.WritableDraft<LayerTable>) {
	draft.pageSize = input.pageSize
	draft.selected = input.selected
	draft.pageIndex = 0
	draft.sort = input.sort
	if (input.sort?.type == 'random') {
		// always reseed after reset
		input.sort.seed = LQY.getSeed()
	}
	draft.errors = []
	draft.columnVisibility = input.columnVisibility
}

export type LayerTable = {
	colConfig: LQY.EffectiveColumnAndTableConfig
	// from props
	sort: ({} & LQY.LayersQuerySort) | null

	defaultSelected: L.LayerId[]
	selected: L.LayerId[]

	pageIndex: number

	pageSize: number

	maxSelected: number | null
	minSelected: number | null

	showSelectedLayers: boolean

	columnVisibility: LQY.ColumnVisibility
	// measured content width of the table's container, when the table auto-compacts
	availableWidth: number | null

	isFetching: boolean
	// Which query input the table is showing an answer for. `requestedQuery` counts the distinct inputs the
	// constraints have produced; `answeredQuery` is the one `pageData` came from. They differ while a query is
	// in flight and, unlike `isFetching`, across the throttle window before one starts -- which is the whole
	// window in which the readout is stale but nothing says so.
	requestedQuery: number
	answeredQuery: number
	pageData: LayerQueriesClient.QueryLayersPageData | null
	// constraints the current results could not be filtered by, because their filters do not lower
	problems: LQY.ConstraintProblem[]
	// what the query's results hold, across every page. Arrives in parts after the page.
	summary: LQY.LayersSummary | null
	// the summary is of an earlier query, and stays up until the current one's value counts arrive
	summaryStale: boolean
	view: View
	// the columns whose summary card lists every value rather than the most common few
	expandedSummaryColumns: string[]
} & F.NodeValidationErrorStore

export type View = 'results' | 'summary'

export type Predicates = {
	baseQueryInput: LQY.BaseQueryInput | undefined
	onLayerFocused?: (layerId: L.LayerId) => void
}

export type Store = {
	layerTable: LayerTable
} & LayerFilterMenuPrt.Predicates

export type Args = FRM.SetupArgs<Input, Store, Store & Predicates>

export function initLayerTable(args: Args) {
	const getStore = args.get
	const setStore = args.set
	const input = args.input

	const get = Zus.toPartialGetter(args.get, 'layerTable')
	const set = Zus.toPartialSetter(args.set, 'layerTable')
	const initialLayerTable: LayerTable = {
		colConfig: input.colConfig,
		sort: input.sort,

		defaultSelected: input.selected,
		// should be run through Actions.setSelected
		selected: [],

		pageIndex: 0,

		pageSize: input.pageSize,

		maxSelected: input.maxSelected,
		minSelected: input.minSelected,

		errors: [],
		setErrors: (errors) => {
			set({ errors })
		},

		showSelectedLayers: false,

		columnVisibility: input.columnVisibility,
		availableWidth: null,

		pageData: null,
		problems: [],
		summary: null,
		summaryStale: false,
		view: 'results',
		expandedSummaryColumns: [],
		isFetching: false,
		requestedQuery: 0,
		answeredQuery: 0,
	}

	set(initialLayerTable)
	Actions.setSelected({ layerTable: args.key }, input.selected)

	// -------- schedule queries (poor man's useQuery) --------
	args.cleanup.push(
		args.update$
			.pipe(
				// setting requestedQuery below emits update$ again before this emission is done; queued, that nested
				// emission waits its turn, so the latest input is the one that reaches the throttle last
				Rx.observeOn(Rx.queueScheduler),
				Rx.Ext.traceTag('QUERY_LAYERS'),
				Rx.map(([store]) => {
					const input = LayerQueriesClient.getQueryLayersInput(store.baseQueryInput ?? {}, {
						cfg: store.layerTable.colConfig,
						selectedLayers: store.layerTable.showSelectedLayers ? store.layerTable.selected : undefined,
						pageIndex: store.layerTable.pageIndex,
						pageSize: store.layerTable.pageSize,
						sort: store.layerTable.sort,
					})

					return input
				}),
				Rx.Ext.distinctDeepEquals(),
				// counted before the throttle, so an input waiting out the window already reads as unanswered
				Rx.map((input) => {
					const requestedQuery = get().requestedQuery + 1
					set({ requestedQuery })
					return [input, requestedQuery] as const
				}),
				Rx.throttleTime(500, Rx.asyncScheduler, { leading: true, trailing: true }),
				Rx.switchMap(([input, requestedQuery]) =>
					LayerQueriesClient.queryLayers$(input).pipe(
						Rx.tap({
							subscribe: () => {
								set({ isFetching: true })
							},
							complete: () => {
								set({ isFetching: false, answeredQuery: requestedQuery })
							},
							error: () => {
								set({ isFetching: false })
							},
							unsubscribe: () => {
								set({ isFetching: false })
							},
						}),
					),
				),
				Rx.retry({
					delay: (error, count) => {
						console.error('error during query:', error)
						return Rx.timer(Math.min(Math.pow(2, count) * 250, 10_000))
					},
				}),
			)
			.subscribe((packet) => {
				if (packet.code === 'layers-page' && get().pageData !== packet) {
					const problems = Obj.deepEqual(get().problems, packet.problems) ? get().problems : packet.problems
					set({ pageData: packet, problems })
					return
				}

				if (packet.code === 'menu-item-possible-values' && getStore().filterMenuItemPossibleValues !== packet.values) {
					setStore({ filterMenuItemPossibleValues: packet.values })
					return
				}
			}),
	)

	// subscribed after the page query, so that the worker is handed the page first
	args.cleanup.push(
		args.update$
			.pipe(
				Rx.observeOn(Rx.queueScheduler),
				Rx.map(([store]) => {
					const table = store.layerTable
					const base = LayerQueriesClient.getQueryBaseInput(store.baseQueryInput ?? {}, {
						cfg: table.colConfig,
						selectedLayers: table.showSelectedLayers ? table.selected : undefined,
					})
					const ctx: LC.Ctx = { ...CS.init(), effectiveColsConfig: table.colConfig }
					const valueColumns: string[] = []
					const rangeColumns: string[] = []
					const hasVehicleData = VEH.hasVehicleData(L.StaticLayerComponents)
					for (const [name, def] of Object.entries(table.colConfig.defs)) {
						if (LC.vehicleColumnInfo(name)) {
							if (hasVehicleData) valueColumns.push(name)
							continue
						}
						if (LC.isVirtualColumn(name, table.colConfig)) continue
						if (LC.isEnumeratedColumn(name, ctx) || def.type === 'boolean') valueColumns.push(name)
						else if (LC.isNumericColumn(name, ctx) && table.columnVisibility[name]) rangeColumns.push(name)
					}
					return { base, valueColumns, rangeColumns }
				}),
				Rx.Ext.distinctDeepEquals(),
				// marked before the throttle, so a summary waiting out the window already reads as stale
				Rx.tap(() => {
					if (get().summary && !get().summaryStale) set({ summaryStale: true })
				}),
				Rx.throttleTime(500, Rx.asyncScheduler, { leading: true, trailing: true }),
				Rx.switchMap(({ base, valueColumns, rangeColumns }) =>
					LayerQueriesClient.queryLayersSummary$(base, { valueColumns, rangeColumns }).pipe(
						Rx.catchError((error) => {
							console.error('error during layers summary:', error)
							return Rx.EMPTY
						}),
					),
				),
			)
			.subscribe((summary) => {
				const prev = get().summary
				if (summary.valueCounts === null && prev && prev !== summary) {
					set({ summaryStale: true })
					return
				}
				set({ summary, summaryStale: false })
			}),
	)

	// -------- updates from query results --------
	args.cleanup.push(
		args.update$.subscribe(([state, prev]) => {
			;(() => {
				const table = state.layerTable
				if (table.pageData === prev.layerTable.pageData || table.pageIndex === 0 || !table.pageData) return
				const pageCount = table.pageData.pageCount
				const newPageIndex = Math.max(Math.min(pageCount - 1, table.pageIndex), 0)
				set({ pageIndex: newPageIndex })
			})()
			;(() => {
				const table = state.layerTable
				if (!table.pageData || table.pageData !== prev.layerTable.pageData) return
				if (!table.minSelected || !table.maxSelected || table.minSelected > 1 || table.maxSelected !== 1) return
				if (table.pageData.layers.length !== 1) return
				if (table.pageData.layers[0].id === table.selected[0]) return
				// we're in edit mode and we're editing a single layer, so let's just select the layer we just queried
				Actions.setSelected({ layerTable: args.key }, [table.pageData.layers[0].id])
			})()
		}),
	)
}

export type Types = FRM.FrameTypes & { state: Store & Predicates }
export type Key = FRM.InstanceKey<Types>
export type KeyProp = { layerTable: Key }

// The table renders with `table-layout: fixed`, so every column but Layer is exactly its size and Layer takes the
// remainder, never less than LAYER_MIN_COLUMN_SIZE. That makes getFullTableWidth exact rather than an estimate.
const DEFAULT_COLUMN_SIZE = 120
const NUMERIC_COLUMN_SIZE = 56
export const LAYER_MIN_COLUMN_SIZE = 240
export const SELECT_COLUMN_SIZE = 40
export const CONSTRAINTS_COLUMN_SIZE = 80
const COLUMN_SIZES: Record<string, number> = {
	Layer: LAYER_MIN_COLUMN_SIZE,
	Size: 72,
	Faction_1: 76,
	Faction_2: 76,
	Unit_1: 116,
	Unit_2: 116,
}

export function getColumnSize(name: string, isNumeric: boolean): number {
	return COLUMN_SIZES[name] ?? (isNumeric ? NUMERIC_COLUMN_SIZE : DEFAULT_COLUMN_SIZE)
}

// columns that stay visible in compact mode. the select and constraints(flag) columns aren't part
// of columnVisibility state and always render
export const COMPACT_VISIBLE_COLUMNS: string[] = ['Layer', 'Faction_1', 'Faction_2', 'Unit_1', 'Unit_2']

// minimum width the table needs to render the given columns without scrolling
export function getFullTableWidth(cfg: LQY.EffectiveColumnAndTableConfig, columnVisibility: LQY.ColumnVisibility): number {
	const ctx: LC.Ctx = { ...CS.init(), effectiveColsConfig: cfg }
	let width = SELECT_COLUMN_SIZE + CONSTRAINTS_COLUMN_SIZE
	for (const name of Object.keys(cfg.defs)) {
		if (!columnVisibility[name] || LC.isVirtualColumn(name, cfg)) continue
		width += getColumnSize(name, LC.isNumericColumn(name, ctx))
	}
	return width
}

export type RowItem = { kind: 'layer'; key: string; layer: LayerQueriesClient.RowData } | { kind: 'empty'; key: string }

const toLayerRow = RSel.memoizeEach((layer: LayerQueriesClient.RowData): RowItem => ({ kind: 'layer', key: String(layer.id), layer }))
const emptyRows: RowItem[] = []
function emptyRow(i: number): RowItem {
	return (emptyRows[i] ??= { kind: 'empty', key: `empty:${i}` })
}

export namespace Sel {
	// per-row selectors kept across every table a page shows. Each layer ever rendered in a table would otherwise keep
	// its selector for the life of the page
	const ROW_SELECTORS_MAX = 2000

	export function editingSingleValue(store: Store) {
		return store.layerTable.maxSelected === 1 && store.layerTable.minSelected === 1
	}

	// the sources every pool-gated selector below takes, in order. The user and the rbac store arrive separately so
	// simulation is folded in here rather than read once when the page was queried
	type PoolArgs = [store: Store, user: RBAC.UserWithRbac | undefined, rbacStore: RbacClient.RbacStore]

	// an unresolved user is treated as holding nothing, which disables out-of-pool rows until it loads. The server
	// gates the write regardless, so the only cost of being wrong for a frame is an affordance that appears late
	const canForceSelect = (...[, user, rbacStore]: PoolArgs) => {
		const simulated = UsersClient.Sel.maybeLoggedInUser(user, rbacStore)
		return (
			!!simulated && !RBAC.tryDenyPermissionsForRbacUser(simulated, RBAC.Req.holdsAnyGrant('queue:force-write'), RBAC.NO_SCOPED_SERVERS)
		)
	}

	const pageRowsById = RSel.createSelector(
		[(...[store]: PoolArgs) => store.layerTable.pageData],
		(pageData) => new Map(pageData?.layers.map((row) => [row.id, row])),
	)
	const selectedIds = RSel.createSelector([(...[store]: PoolArgs) => store.layerTable.selected], (selected) => new Set(selected))

	export const rowSelectionStatus = RSel.memoizeFactoryLru(
		(rowId: L.LayerId) =>
			RSel.createDeepSelector(
				[
					(...args: PoolArgs) => pageRowsById(...args).get(rowId),
					(...args: PoolArgs) => selectedIds(...args).has(rowId),
					(...[store]: PoolArgs) => store.layerTable.selected.length,
					(...[store]: PoolArgs) => store.layerTable.minSelected,
					canForceSelect,
				],
				(row, isSelected, selectedCount, minSelected, canForceSelect) => {
					if (!row) return { isUnselectable: false, isSelected: false, blockedByPool: false, blockedByMods: false }

					// no permission lifts this one: the server has no mod that could load the layer
					const blockedByMods = row.isUnsupported
					const blockedByPool = row.isOutOfPool && !canForceSelect
					if (blockedByMods || blockedByPool) return { isUnselectable: true, isSelected, blockedByPool, blockedByMods }

					if (isSelected) {
						const wouldBeUnderMin = (minSelected ?? 0) > selectedCount - 1
						if (wouldBeUnderMin) return { isUnselectable: true, isSelected, blockedByPool, blockedByMods }
					}

					return { isUnselectable: false, isSelected, blockedByPool, blockedByMods }
				},
			),
		ROW_SELECTORS_MAX,
	)

	// what the select cell shows; selection itself is written onto the row by DomTable
	export const rowLockStatus = RSel.memoizeFactoryLru(
		(rowId: L.LayerId) =>
			RSel.createDeepSelector([rowSelectionStatus(rowId)], ({ isUnselectable, blockedByPool, blockedByMods }) => ({
				isUnselectable,
				blockedByPool,
				blockedByMods,
			})),
		ROW_SELECTORS_MAX,
	)

	export const selected = (store: Store) => store.layerTable.selected
	export const selectedSet = RSel.createSelector([selected], (ids) => new Set<string>(ids.map(String)))

	// the page's rows, padded to the page size with empty rows so the table keeps its height
	export const pageRows = RSel.createSelector(
		[(store: Store) => store.layerTable.pageData, (store: Store) => store.layerTable.pageSize],
		(pageData, pageSize): RowItem[] => {
			const rows: RowItem[] = pageData ? pageData.layers.map(toLayerRow) : []
			for (let i = rows.length; i < pageSize; i++) rows.push(emptyRow(i))
			return rows
		},
	)

	export const selectAllStatus = RSel.createDeepSelector(
		[
			(...[store]: PoolArgs) => store.layerTable.pageData,
			(...[store]: PoolArgs) => store.layerTable.selected,
			(...[store]: PoolArgs) => store.layerTable.minSelected,
			(...[store]: PoolArgs) => store.layerTable.maxSelected,
			canForceSelect,
		],
		(pageData, selected, minSelected, maxSelected, canForceSelect) => {
			if (pageData === null) return { selectState: null, disabled: true }
			const selectedSet = new Set(selected)
			const pageIds = new Set(pageData.layers.map((l) => l.id))
			const intersect = SetUtils.intersection(selectedSet, pageIds)
			const selectState: 'all' | 'some' | null = intersect.size === pageIds.size ? 'all' : intersect.size > 0 ? 'some' : null

			const ifAllSelected = SetUtils.union(selectedSet, pageIds)
			const ifAllUnselected = SetUtils.difference(selectedSet, pageIds)
			const disabled =
				(maxSelected ?? Infinity) < ifAllSelected.size ||
				(minSelected ?? 0) > ifAllUnselected.size ||
				pageData.layers.some((l) => l.isUnsupported) ||
				(!canForceSelect && pageData.layers.some((l) => l.isOutOfPool))
			return { selectState, disabled }
		},
	)

	// Compares against the full stored visibility rather than the compacted one, so toggling compact can't feed back
	// into the decision.
	export function shouldAutoCompact(store: Store) {
		const table = store.layerTable
		if (table.availableWidth === null) return false
		return table.availableWidth < fullTableWidth(store)
	}

	export const fullTableWidth = RSel.createSelector(
		[(store: Store) => store.layerTable.colConfig, (store: Store) => store.layerTable.columnVisibility],
		getFullTableWidth,
	)

	// compact mode hides all but COMPACT_VISIBLE_COLUMNS without touching the stored visibility prefs
	export const columnVisibility = RSel.memoizeFactory((compact: boolean) =>
		RSel.createSelector([(store: Store) => store.layerTable.columnVisibility], (visibility) => {
			if (!compact) return visibility
			const compacted: LQY.ColumnVisibility = { ...visibility }
			for (const name of Object.keys(compacted)) {
				if (!COMPACT_VISIBLE_COLUMNS.includes(name)) compacted[name] = false
			}
			return compacted
		}),
	)

	// a column's values among the results, most common first, or null until they arrive
	export const columnValueCounts = RSel.memoizeFactory((column: string) =>
		RSel.createSelector([(store: Store) => store.layerTable.summary?.valueCounts?.[column]], (counts) =>
			counts ? [...counts].sort((a, b) => b.count - a.count) : null,
		),
	)

	// how many distinct non-null values a column holds among the results
	export const columnDistinctCount = RSel.memoizeFactory((column: string) => (store: Store) => {
		const counts = store.layerTable.summary?.valueCounts?.[column]
		if (!counts) return null
		return counts.reduce((n, entry) => (entry.value === null ? n : n + 1), 0)
	})

	export const summaryColumnExpanded = RSel.memoizeFactory(
		(column: string) => (store: Store) => store.layerTable.expandedSummaryColumns.includes(column),
	)

	// how many layers the summary covers: every non-vehicle column's counts add up to it
	export function summaryTotal(store: Store) {
		const counts = store.layerTable.summary?.valueCounts
		if (!counts) return null
		const first = Object.entries(counts).find(([column]) => !LC.vehicleColumnInfo(column))?.[1]
		return first ? first.reduce((n, entry) => n + entry.count, 0) : null
	}

	export const columnRange = RSel.memoizeFactory((column: string) => (store: Store) => store.layerTable.summary?.ranges[column])

	export const summaryColumns = RSel.createSelector(
		[(store: Store) => store.layerTable.colConfig, (store: Store) => store.layerTable.summary],
		(cfg, summary) => {
			const order = [...cfg.orderedColumns.map((col) => col.name), ...Object.keys(cfg.defs)]
			const seen = new Set<string>()
			const valueColumns: string[] = []
			const rangeColumns: string[] = []
			for (const name of order) {
				if (seen.has(name)) continue
				seen.add(name)
				if (summary?.valueCounts?.[name]) valueColumns.push(name)
				else if (summary?.ranges[name]) rangeColumns.push(name)
			}
			return { valueColumns, rangeColumns }
		},
	)

	export type FilterSummaryRow = {
		filterId: F.FilterEntityId
		appliedAs: 'regular' | 'inverted' | 'indicator' | 'off'
		// null for a filter that cannot be applied, which is not counted
		count: LQY.ConstraintCount | null
		problems: LQY.ConstraintProblem[]
		problemLines: FPM.ProblemLine[]
	}

	// One row per filter the summary counted, in the order the query first lists it. A filter can arrive as several
	// constraints, such as one that applies it and one that only indicates it, and its row speaks for all of them.
	export const filterSummaryRows = RSel.createSelector(
		[
			(store: Store & Predicates) => store.baseQueryInput?.constraints,
			(store: Store & Predicates) => store.layerTable.summary?.constraintCounts,
			(store: Store & Predicates) => store.layerTable.summary?.problems,
		],
		(constraints, counts, problems): FilterSummaryRow[] => {
			if (!constraints || !counts) return []
			const rows = new Map<F.FilterEntityId, Omit<FilterSummaryRow, 'problemLines'>>()
			for (const constraint of constraints) {
				if (constraint.type !== 'filter-entity') continue
				const constraintProblems = problems?.filter((problem) => problem.constraintId === constraint.id) ?? []
				const count = counts[constraint.id] ?? null
				if (!count && constraintProblems.length === 0) continue
				let appliedAs: FilterSummaryRow['appliedAs']
				if (constraint.filterApplState !== 'disabled') appliedAs = constraint.filterApplState
				else appliedAs = constraint.showIndicator === 'disabled' ? 'off' : 'indicator'
				const row = rows.get(constraint.filterId)
				if (!row) {
					rows.set(constraint.filterId, { filterId: constraint.filterId, appliedAs, count, problems: constraintProblems })
					continue
				}
				if (APPLIED_AS_RANK[appliedAs] > APPLIED_AS_RANK[row.appliedAs]) row.appliedAs = appliedAs
				if (count && (row.count === null || (row.count.removed === null && count.removed !== null))) row.count = count
				if (constraintProblems.length > 0) row.problems = [...row.problems, ...constraintProblems]
			}
			return Array.from(rows.values(), (row) => ({ ...row, problemLines: FPM.problemLines(row.problems) }))
		},
	)

	// the filters the current results were computed without, because they cannot be applied
	export function problems(store: Store) {
		return store.layerTable.problems
	}
	const skipped = RSel.createSelector([problems], (problems) => FPM.skippedProblems(problems))
	export const problemLines = RSel.createSelector([skipped], (problems) => FPM.problemLines(problems))
	export const skippedCount = RSel.createSelector([skipped], (problems) => FPM.skippedCount(problems))

	const APPLIED_AS_RANK: Record<FilterSummaryRow['appliedAs'], number> = { off: 0, indicator: 1, inverted: 2, regular: 2 }

	export const defaultVisibleColumns = RSel.createSelector(
		[(store: Store) => store.layerTable.colConfig],
		(cfg) => cfg?.orderedColumns.filter((col) => col.visible ?? true).map((col) => col.name) ?? [],
	)

	// parity of the team the queried page sits at, for the display-normalization the cells apply. read off the server
	// frame state passed in rather than layerItemsState$, which throws when no frame is hot; 0 outside a server context
	export const teamParity = RSel.createSelector(
		[
			(store: Store) => store.layerTable.pageData?.input.cursor,
			(_store: Store, listHost: ListHostPrt.Store | undefined) => listHost?.layerItemsState,
		],
		(cursor, layerItemsState) => {
			if (!cursor || !layerItemsState) return 0
			return LQY.resolveTeamParityForCursor(layerItemsState, LQY.fromLayerListCursor(layerItemsState, cursor))
		},
	)
}

export namespace Actions {
	function slice(stores: KeyProp) {
		return Zus.toPartialStore(stores.layerTable, 'layerTable')
	}

	export function setSort(stores: KeyProp, update: React.SetStateAction<LQY.LayersQuerySort | null>) {
		const table = slice(stores)
		const updated = typeof update === 'function' ? update(table.getState().sort) : update
		table.setState({ sort: updated, pageIndex: 0 })
	}

	export function randomize(stores: KeyProp) {
		slice(stores).setState({ sort: { type: 'random', seed: LQY.getSeed() } })
	}

	export function setSelected(stores: KeyProp, update: React.SetStateAction<L.LayerId[]>) {
		const table = slice(stores)
		const state = table.getState()
		const original = state.selected
		let updated = typeof update === 'function' ? update(original) : update
		updated = Arr.dedupe(updated)

		const numToTrim = Math.max(0, updated.length - (state.maxSelected ?? updated.length))
		const updatedByTimeTrimmed = updated.slice(numToTrim)
		const updatedTrimmed = updated.filter((id) => updatedByTimeTrimmed.includes(id))
		if (state.minSelected && state.minSelected > updatedTrimmed.length) {
			return
		}

		let newPageIndex = state.pageIndex
		let showSelectedLayers = state.showSelectedLayers
		if (state.showSelectedLayers) {
			if (updatedTrimmed.length === 0) {
				newPageIndex = 0
				showSelectedLayers = false
			}
			if (state.showSelectedLayers && state.pageIndex * state.pageSize >= updatedTrimmed.length) {
				newPageIndex = Math.max(0, Math.ceil(updatedTrimmed.length / state.pageSize) - 1)
			}
		}

		table.setState({ selected: updatedTrimmed, showSelectedLayers, pageIndex: newPageIndex })
	}

	export function resetSelected(stores: KeyProp) {
		const table = slice(stores)
		const { minSelected, defaultSelected } = table.getState()
		const reset = defaultSelected ?? []
		if (minSelected && reset.length > minSelected) return
		table.setState({ selected: reset, showSelectedLayers: reset.length > 0, pageIndex: 0 })
	}

	export function setColumnVisibility(
		stores: KeyProp,
		update: LQY.ColumnVisibility | ((old: LQY.ColumnVisibility) => LQY.ColumnVisibility),
	) {
		const table = slice(stores)
		const updated = typeof update === 'function' ? update(table.getState().columnVisibility) : update
		let { sort, pageIndex } = table.getState()
		if (sort?.type === 'column' && !updated[sort.sortBy]) {
			pageIndex = 0
			sort = null
		}

		table.setState({ columnVisibility: updated, sort, pageIndex })
	}

	export function setView(stores: KeyProp, view: View) {
		slice(stores).setState({ view })
	}

	export function toggleSummaryColumnExpanded(stores: KeyProp, column: string) {
		const table = slice(stores)
		const expanded = table.getState().expandedSummaryColumns
		table.setState({
			expandedSummaryColumns: expanded.includes(column) ? expanded.filter((c) => c !== column) : [...expanded, column],
		})
	}

	export function setPageIndex(stores: KeyProp, pageIndex: number) {
		slice(stores).setState({ pageIndex })
	}

	export function setPageSize(stores: KeyProp, pageSize: number) {
		slice(stores).setState({ pageSize, pageIndex: 0 })
	}

	export function setShowSelectedLayers(stores: KeyProp, update: React.SetStateAction<boolean>) {
		const table = slice(stores)
		const updated = typeof update === 'function' ? update(table.getState().showSelectedLayers) : update
		table.setState({ showSelectedLayers: updated, sort: null, pageIndex: 0 })
	}

	// ref callback that keeps availableWidth in sync with the element's content width
	export function observeAvailableWidth(stores: KeyProp) {
		return (elt: HTMLElement | null) => {
			if (!elt) return
			const table = slice(stores)
			const update = (width: number) => {
				width = Math.floor(width)
				// the table measures 0 while the summary view hides it, which says nothing about the room it has
				if (width === 0) return
				if (table.getState().availableWidth !== width) table.setState({ availableWidth: width })
			}
			// measured in the commit phase so the first paint already has the right columns
			update(elt.clientWidth)
			const observer = new ResizeObserver((entries) => update(entries[entries.length - 1].contentRect.width))
			observer.observe(elt)
			return () => observer.disconnect()
		}
	}
}
