import { createId } from '@/lib/id'
import { LRUMap } from '@/lib/lru-map'
import * as MapUtils from '@/lib/map-utils'
import * as Obj from '@/lib/object-utils'
import { assertNever } from '@/lib/type-guards'
import * as FB from '@/models/filter-builders.models'
import type * as F from '@/models/filter.models'
import * as LC from '@/models/layer-columns.models'
import * as LE from '@/models/layer-engine.models'
import * as LQY from '@/models/layer-queries.models'
import * as L from '@/models/layer.models'
import * as MH from '@/models/match-history.models'
import * as VEH from '@/models/vehicles.models'

// The query layer, running against the factored engine (layer-engine/) rather than SQLite.
//
// Division of labour: TypeScript owns everything that needs to know what a layer *means* (constraint semantics, repeat
// rules, cursors, match descriptors) and lowers filters into the engine's IR; the engine owns everything that has to
// touch all 732k rows. Values cross the boundary in their db encoding and are decoded here with the same
// LC.fromDbValue the SQLite path used, so nothing downstream of these functions changed.

// A random page is a draw, not a sort, so paging can't just re-slice an ordering: a page has to know which layers the
// other pages of the same query already took, and it has to hand back the same layers if it's revisited. That is what
// this cache is for.
const MAX_PAGES_PER_QUERY = 1000
const MAX_CACHED_QUERIES = 512
const randomLayerCache = new LRUMap<string, { pages: Map<number, number[]>; totalCount: number }>(MAX_CACHED_QUERIES)
let cachedSeed: string | null = null

export type QueryLayersResponsePart =
	| {
			code: 'layers-page'
			layers: PostProcessedLayer[]
			totalCount: number
			pageCount: number
			problems: LQY.ConstraintProblem[]
	  }
	| {
			code: 'menu-item-possible-values'
			values: Record<string, string[]>
	  }

// the constraint-driven queries need the engine, the column config and the filter entities; only generation and the
// streamed query need the log and the generation config on top
export type QueryCtx = LE.Ctx & F.Ctx

// Repeat rules re-read the same lookback window for every item and every rule, so a request parses each layer id once.
type LayerParser = (layerId: L.LayerId) => L.UnvalidatedLayer

function layerParser(): LayerParser {
	const parsed = new Map<L.LayerId, L.UnvalidatedLayer>()
	return (layerId) => {
		let layer = parsed.get(layerId)
		if (!layer) {
			layer = L.toLayer(layerId)
			parsed.set(layerId, layer)
		}
		return layer
	}
}

export function lowerCtx(ctx: QueryCtx): LE.LowerCtx {
	return { ...ctx, colIndex: (name: string) => ctx.engine.findColumnIndex(name) }
}

// the app works in whole layers: every column of the effective config, in a stable order. Virtual
// columns have no artifact column to select.
function layerColumns(ctx: LC.Ctx) {
	return Object.keys(ctx.effectiveColsConfig.defs).filter((name) => !LC.isVirtualColumn(name, ctx.effectiveColsConfig))
}

function columnIndexes(ctx: LE.Ctx, names: readonly string[]) {
	return names.map((name) => ctx.engine.columnIndex(name))
}

// ---------------------------- constraints ----------------------------

type CompiledConstraints = {
	// the pool: every constraint that filters, ANDed together
	where: LE.Ir
	// what `where` ANDs together
	conjuncts: LE.Ir[]
	// per constraint, its condition before any inversion (null when the constraint was skipped)
	constraintIrs: (LE.Ir | null)[]
	// per constraint, its index in `conjuncts` (null when it doesn't filter on its own)
	conjunctOf: (number | null)[]
	// per constraint, the condition to report against each returned layer (null when it shows no indicator)
	indicators: (LE.Ir | null)[]
	// per constraint, its filter's miss exemption (null when it has none, or shows no indicator)
	missExemptions: (LE.Ir | null)[]
	// per filter-menu field that asked for them, the condition its possible values are computed under
	menuItemConditions?: Record<string, LE.Ir>
	// constraints left out because they do not lower
	problems: LQY.ConstraintProblem[]
}

export function buildQueryConstraints(ctx: QueryCtx, input: LQY.BaseQueryInput): CompiledConstraints {
	const lower = lowerCtx(ctx)
	const constraints = input.constraints ?? []
	const list = input.list ?? LQY.initLayerItemsState()

	let cursorIndex: LQY.ItemIndex | null = null
	if (input.cursor) {
		const cursor = LQY.fromLayerListCursor(list, input.cursor)
		cursorIndex = LQY.resolveCursorIndex(list, cursor)
	}

	const baseConditions: LE.Ir[] = []
	const indicators: (LE.Ir | null)[] = new Array(constraints.length).fill(null)
	const missExemptions: (LE.Ir | null)[] = new Array(constraints.length).fill(null)
	const constraintIrs: (LE.Ir | null)[] = new Array(constraints.length).fill(null)
	const conjunctOf: (number | null)[] = new Array(constraints.length).fill(null)
	// a layer is a repeat when it breaks *any* repeat rule, so the rules are one disjunction rather than a condition
	// each. Negating them individually and anding the results happens to say the same thing, but applying them
	// regularly does not: that would ask for a layer repeating every rule at once.
	const repeatIrs: Record<'regular' | 'inverted', LE.Ir[]> = { regular: [], inverted: [] }
	const problems: LQY.ConstraintProblem[] = []

	for (let i = 0; i < constraints.length; i++) {
		const constraint = constraints[i]
		if (constraint.type === 'filter-menu-items') continue
		if (constraint.showIndicator === 'disabled' && constraint.filterApplState === 'disabled') continue

		let ir: LE.Ir
		if (constraint.type === 'do-not-repeat') {
			ir = repeatRuleIr(ctx, list, cursorIndex?.outerIndex ?? 0, constraint.rule)
		} else {
			const res = lowerConstraint(lower, constraint)
			if (res.code !== 'ok') {
				problems.push(constraintProblem(constraint, 'filter', res.errors))
				continue
			}
			ir = res.ir
		}

		constraintIrs[i] = ir
		if (constraint.type === 'do-not-repeat') {
			if (constraint.filterApplState !== 'disabled') repeatIrs[constraint.filterApplState].push(ir)
		} else {
			switch (constraint.filterApplState) {
				case 'regular':
					conjunctOf[i] = baseConditions.length
					baseConditions.push(ir)
					break
				case 'inverted':
					conjunctOf[i] = baseConditions.length
					baseConditions.push(LE.not(ir))
					break
				case 'disabled':
					break
				default:
					assertNever(constraint)
			}
		}

		// a repeat rule's indicator is filled in per item during post-processing, because a violation carries which
		// earlier match it repeats, which is not something a condition over the table can say
		if (constraint.showIndicator && constraint.type !== 'do-not-repeat') indicators[i] = ir
		if (constraint.type === 'filter-entity' && constraint.showIndicator !== 'disabled') {
			missExemptions[i] = lowerMissExemption(lower, constraint, problems)
		}
	}

	if (repeatIrs.regular.length > 0) baseConditions.push(LE.or(repeatIrs.regular))
	if (repeatIrs.inverted.length > 0) baseConditions.push(LE.not(LE.or(repeatIrs.inverted)))

	// menu items: a field's possible values are computed under the *other* fields' conditions, minus the siblings it
	// excludes and minus its own (or it could only ever offer the value already chosen)
	let menuItemConditions: Record<string, LE.Ir> | undefined
	const itemConstraint = constraints.find((c) => c.type === 'filter-menu-items')
	const conditions = [...baseConditions]
	if (itemConstraint) {
		menuItemConditions = {}
		const itemConditions: Record<string, LE.Ir> = {}
		for (const { field, node } of itemConstraint.items) {
			if (!node) continue
			const res = LE.lowerFilterNode(lower, node)
			if (res.code !== 'ok') {
				problems.push({
					constraintId: LQY.filterMenuItemConstraintId(field),
					constraintType: itemConstraint.type,
					part: 'filter',
					errors: res.errors,
				})
				continue
			}
			itemConditions[field] = res.ir
		}
		conditions.push(...Object.values(itemConditions))

		for (const item of itemConstraint.items) {
			if (!item.returnPossibleValues) continue
			const forField = [...baseConditions]
			for (const [field, condition] of Object.entries(itemConditions)) {
				if (item.field === field || item.excludedSiblings?.includes(field)) continue
				forField.push(condition)
			}
			menuItemConditions[item.field] = LE.and(forField)
		}
	}

	return {
		where: LE.and(conditions),
		conjuncts: conditions,
		constraintIrs,
		conjunctOf,
		indicators,
		missExemptions,
		menuItemConditions,
		problems,
	}
}

type FilterConstraint = Extract<LQY.Constraint, { type: 'filter-anon' | 'filter-entity' | 'installed-mods' }>

function lowerConstraint(lower: LE.LowerCtx, constraint: FilterConstraint): LE.LowerResult {
	switch (constraint.type) {
		case 'filter-anon':
			return LE.lowerFilterNode(lower, constraint.filter)
		case 'filter-entity':
			return LE.lowerFilterEntity(lower, constraint.filterId)
		case 'installed-mods':
			return lowerInstalledMods(lower, constraint.collections)
		default:
			assertNever(constraint)
	}
}

export function lowerInstalledMods(lower: LE.LowerCtx, collections: string[]): LE.LowerResult {
	return LE.lowerFilterNode(lower, FB.inValues('Collection', collections))
}

function constraintProblem(constraint: FilterConstraint, part: F.FilterPart, errors: F.NodeValidationError[]): LQY.ConstraintProblem {
	return {
		constraintId: constraint.id,
		constraintType: constraint.type,
		filterId: constraint.type === 'filter-entity' ? constraint.filterId : undefined,
		part,
		errors,
	}
}

// An exemption that no longer lowers, such as one applying a filter that has since been deleted, exempts nothing
// rather than failing the query it is evaluated alongside.
function lowerMissExemption(
	lower: LE.LowerCtx,
	constraint: Extract<LQY.Constraint, { type: 'filter-entity' }>,
	problems: LQY.ConstraintProblem[],
): LE.Ir | null {
	const res = LE.lowerMissExemption(lower, constraint.filterId)
	if (!res) return null
	if (res.code === 'ok') return res.ir
	problems.push(constraintProblem(constraint, 'missExemption', res.errors))
	return null
}

// a filter that is the subject of a request rather than one of its constraints, such as an editor draft
export async function validateFilter(args: {
	ctx: QueryCtx
	input: { node: F.FilterNode; missExemption?: F.FilterNode | null }
}): Promise<{ code: 'ok'; errors: F.NodeValidationError[] }> {
	const { ctx, input } = args
	const lower = lowerCtx(ctx)
	const errors: F.NodeValidationError[] = []
	const res = LE.lowerFilterNode(lower, input.node)
	if (res.code !== 'ok') errors.push(...res.errors)
	if (input.missExemption) {
		const exemption = LE.lowerFilterNode(lower, input.missExemption, { part: 'missExemption' })
		if (exemption.code !== 'ok') errors.push(...exemption.errors)
	}
	return { code: 'ok', errors }
}

// the engine takes indicators as a dense list, so keep which constraint each answer belongs to alongside it. Miss
// exemptions ride along at the end of the same list.
function splitIndicators(compiled: CompiledConstraints) {
	const indicators: LE.Ir[] = []
	const indicatorConstraints: number[] = []
	const exemptionConstraints: number[] = []
	compiled.indicators.forEach((ir, idx) => {
		if (ir === null) return
		indicators.push(ir)
		indicatorConstraints.push(idx)
	})
	compiled.missExemptions.forEach((ir, idx) => {
		if (ir === null) return
		indicators.push(ir)
		exemptionConstraints.push(idx)
	})
	return { indicators, indicatorConstraints, exemptionConstraints }
}

// A do-not-repeat rule filters out the values the recent layers used, so it lowers to the same IR as everything else.
// Seeding and training layers are exempt from repeat rules, both as the layer that repeats and as the one repeated.
function repeatRuleIr(ctx: LE.Ctx, list: LQY.LayerItemsState, cursorIndex: number, rule: LQY.RepeatRule): LE.Ir {
	const repeated = repeatedValuesIr(ctx, list, cursorIndex, rule)
	if (repeated.op === 'false') return repeated
	const exemptGamemodes: number[] = []
	for (const gamemode of L.SEEDING_OR_TRAINING_GAMEMODES) {
		const dbValue = LC.dbValue('Gamemode', gamemode, ctx)
		if (!LC.isUnmappedDbValue(dbValue) && dbValue !== null) exemptGamemodes.push(Number(dbValue))
	}
	if (exemptGamemodes.length === 0) return repeated
	return LE.and([LE.not({ op: 'in_vals', col: ctx.engine.columnIndex('Gamemode'), vals: exemptGamemodes }), repeated])
}

function repeatedValuesIr(ctx: LE.Ctx, list: LQY.LayerItemsState, cursorIndex: number, rule: LQY.RepeatRule): LE.Ir {
	if (rule.within <= 0) return { op: 'false' }
	const col = (name: string) => ctx.engine.columnIndex(name)

	const values = new Set<number>()
	const valuesA = new Set<number>()
	const valuesB = new Set<number>()
	const matchups = new Map<string, [number, number]>()
	const previousLayers = list.layerItems

	for (let i = cursorIndex - 1; i >= Math.max(cursorIndex - rule.within, 0); i--) {
		if (LQY.isLookbackTerminatingLayerItem(previousLayers[i])) break
		const teamParity = MH.getTeamParityForOffset({ ordinal: list.firstLayerItemParity }, i)
		for (const source of LQY.getLookbackItems(previousLayers[i])) {
			const layer = L.toLayer(source.layerId)
			// a pending vote's seeding or training choice: the vote may still play another choice, so lookback goes on
			if (L.isSeedingOrTrainingLayer(layer)) continue

			switch (rule.field) {
				case 'Map':
				case 'Gamemode':
				case 'Size':
				case 'Layer': {
					const value = layer[rule.field]
					if (!value || LQY.layerWideValueFilteredByTargetValues(rule, rule.field, value)) break
					for (const equivalent of LQY.repeatRuleEquivalents(rule.field, value)) {
						const dbValue = LC.dbValue(rule.field, equivalent, ctx)
						if (!LC.isUnmappedDbValue(dbValue) && dbValue !== null) values.add(Number(dbValue))
					}
					break
				}
				case 'Faction':
				case 'Unit':
				case 'Alliance': {
					for (const team of ['A', 'B'] as const) {
						const column = LQY.teamNormalizedRepeatRuleProp(rule.field, teamParity, team)
						const value = layer[column]
						if (!value || LQY.valueFilteredByTargetValues(rule, value)) continue
						const dbValue = LC.dbValue(column, value, ctx)
						if (LC.isUnmappedDbValue(dbValue) || dbValue === null) continue
						;(team === 'A' ? valuesA : valuesB).add(Number(dbValue))
					}
					break
				}
				case 'UnitMatchup': {
					const matchup = unitMatchupOf(layer, rule)
					const pair = matchup && unitMatchupDbValues(ctx, layer, rule)
					if (matchup && pair) matchups.set(matchup, pair)
					break
				}
				default:
					assertNever(rule.field)
			}
		}
	}

	const targetParity = MH.getTeamParityForOffset({ ordinal: list.firstLayerItemParity }, cursorIndex)
	switch (rule.field) {
		case 'Map':
		case 'Gamemode':
		case 'Size':
		case 'Layer': {
			if (values.size === 0) return { op: 'false' }
			return { op: 'in_vals', col: col(rule.field), vals: [...values] }
		}
		case 'Faction':
		case 'Unit':
		case 'Alliance': {
			const colA = LQY.teamNormalizedRepeatRuleProp(rule.field, targetParity, 'A')
			const colB = LQY.teamNormalizedRepeatRuleProp(rule.field, targetParity, 'B')
			const pooled = rule.crossTeam ? [...new Set([...valuesA, ...valuesB])] : null
			return {
				op: 'or',
				children: [
					{ op: 'in_vals', col: col(colA), vals: pooled ?? [...valuesA] },
					{ op: 'in_vals', col: col(colB), vals: pooled ?? [...valuesB] },
				],
			}
		}
		case 'UnitMatchup': {
			// the pair is unordered, so each previous matchup is matched in both orientations against the raw slots
			const [col1, col2] = [col('Unit_1'), col('Unit_2')]
			return LE.or(
				[...matchups.values()].map(([a, b]) => {
					const orient = (first: number, second: number): LE.Ir =>
						LE.and([
							{ op: 'in_vals', col: col1, vals: [first] },
							{ op: 'in_vals', col: col2, vals: [second] },
						])
					return a === b ? orient(a, b) : LE.or([orient(a, b), orient(b, a)])
				}),
			)
		}
		default:
			assertNever(rule.field)
	}
}

// A matchup is only a repeat as a whole, so a layer missing either unit contributes nothing. A targetValues entry
// names a whole matchup, so it is compared against the layer's matchup rather than against either unit on its own.
function unitMatchupOf(layer: L.UnvalidatedLayer, rule: LQY.RepeatRule): string | null {
	const [unit1, unit2] = [layer.Unit_1, layer.Unit_2]
	if (!unit1 || !unit2) return null
	const matchup = LQY.unitMatchupValue(unit1, unit2)
	if (rule.targetValues?.length && !rule.targetValues.includes(matchup)) return null
	return matchup
}

function unitMatchupDbValues(ctx: LE.Ctx, layer: L.UnvalidatedLayer, rule: LQY.RepeatRule): [number, number] | null {
	if (!unitMatchupOf(layer, rule)) return null
	const dbValues: number[] = []
	for (const column of ['Unit_1', 'Unit_2'] as const) {
		const dbValue = LC.dbValue(column, layer[column]!, ctx)
		if (LC.isUnmappedDbValue(dbValue) || dbValue === null) return null
		dbValues.push(Number(dbValue))
	}
	return [dbValues[0], dbValues[1]]
}

// ---------------------------- queries ----------------------------

export async function* queryLayersStreamed(args: { input: LQY.LayersQueryInput; ctx: LQY.Ctx }): AsyncGenerator<QueryLayersResponsePart> {
	const ctx: LQY.Ctx = {
		...args.ctx,
		log: args.ctx.log.child({ query: 'queryLayers-' + createId(4) }),
	}
	const input = { ...args.input }
	input.pageSize ??= 100
	input.pageIndex ??= 0
	ctx.log.debug(input, 'running queryLayers')

	const compiled = buildQueryConstraints(ctx, input)

	const names = layerColumns(ctx)
	const columns = columnIndexes(ctx, names)
	const { indicators, indicatorConstraints, exemptionConstraints } = splitIndicators(compiled)

	const res =
		input.sort?.type === 'random'
			? drawRandomPage(ctx, {
					where: compiled.where,
					input,
					seed: input.sort.seed ?? LQY.getSeed(),
					pageIndex: input.pageIndex!,
					pageSize: input.pageSize!,
					indicators,
					columns,
				})
			: ctx.engine.query<LE.SelectResponse>({
					kind: 'select',
					where: compiled.where,
					indicators,
					sort: columnSort(ctx, input.sort),
					pageIndex: input.pageIndex!,
					pageSize: input.pageSize!,
					columns,
				})

	const layers = postProcessLayers(
		ctx,
		{ rows: res.rows, names, indicatorResults: res.indicators, indicatorConstraints, exemptionConstraints },
		input,
	)
	yield {
		code: 'layers-page' as const,
		layers,
		totalCount: res.totalCount,
		pageCount: Math.ceil(res.totalCount / input.pageSize!),
		problems: compiled.problems,
	}

	if (compiled.menuItemConditions) {
		const values: Record<string, string[]> = {}
		for (const [field, condition] of Object.entries(compiled.menuItemConditions)) {
			const raw = ctx.engine.query<(number | null)[]>({
				kind: 'distinct',
				where: condition,
				col: ctx.engine.columnIndex(field),
			})
			values[field] = raw.map((value) => LC.fromDbValue(field, value, ctx)) as string[]
		}
		yield { code: 'menu-item-possible-values', values }
	}
}

function columnSort(ctx: LE.Ctx, sort: LQY.LayersQuerySort | null | undefined): LE.Sort | null {
	if (sort?.type !== 'column') return null
	let direction = sort.direction
	// only a numeric column has a meaningful absolute value
	if (!LC.isNumericColumn(sort.sortBy, ctx) && direction.endsWith('ABS')) {
		direction = direction.split(':')[0] as 'ASC' | 'DESC'
	}
	return { column: { col: ctx.engine.columnIndex(sort.sortBy), dir: direction } }
}

// Weighted generation. The engine does the picking, since it holds the group universe; this is the bookkeeping around
// it: exclude what sibling pages already took, and replay a page that's revisited instead of re-drawing it.
function drawRandomPage(
	ctx: LQY.Ctx,
	args: {
		where: LE.Ir
		input: LQY.BaseQueryInput
		seed: string
		pageIndex: number
		pageSize: number
		indicators: LE.Ir[]
		columns: number[]
	},
): LE.SelectResponse {
	const { where, input, seed, pageIndex, pageSize, indicators, columns } = args
	if (cachedSeed !== seed) {
		randomLayerCache.clear()
		cachedSeed = seed
	}
	const cacheKey = simpleHash(
		JSON.stringify({
			where,
			cursor: input.cursor,
			list: input.list,
			generation: ctx.generationConfig,
		}),
	)
	let entry = randomLayerCache.get(cacheKey)
	if (!entry) {
		entry = { pages: new Map<number, number[]>(), totalCount: 0 }
		randomLayerCache.set(cacheKey, entry)
	}

	const idCol = ctx.engine.columnIndex('id')
	const cachedIds = entry.pages.get(pageIndex)
	if (cachedIds) {
		// the draw for this page already happened: fetch exactly those layers again rather than drawing new ones
		const res = ctx.engine.query<LE.SelectResponse>({
			kind: 'select',
			where: LE.and([where, { op: 'in_vals', col: idCol, vals: cachedIds }]),
			indicators,
			sort: null,
			pageIndex: 0,
			pageSize: cachedIds.length,
			columns,
		})
		return { ...res, totalCount: entry.totalCount }
	}

	const excludeIds: number[] = []
	for (const [index, ids] of entry.pages) {
		if (index !== pageIndex) excludeIds.push(...ids)
	}

	const res = ctx.engine.query<LE.SelectResponse>({
		kind: 'select',
		where,
		indicators,
		sort: { random: { ...generationSpec(ctx, seed, pageIndex, pageSize), excludeIds } },
		pageIndex: 0,
		pageSize,
		columns,
	})

	entry.totalCount = res.totalCount
	if (entry.pages.size < MAX_PAGES_PER_QUERY) {
		const idIndex = columns.indexOf(idCol)
		entry.pages.set(
			pageIndex,
			res.rows.map((row) => row[idIndex]!),
		)
	}
	return res
}

// The pick order and its weights, packed into the engine's request. The radices travel with the request, so the
// engine's packing and LC.packStepKey cannot drift apart.
function generationSpec(ctx: LQY.Ctx, seed: string, pageIndex: number, numLayers: number): LE.GenSpec {
	const config = ctx.generationConfig
	const steps: LE.StepSpec[] = config.pickOrder.map((key) => {
		const weights: { key: number; weight: number }[] = []
		if (LC.isMatchupKey(key)) {
			const [columns1, columns2] = LC.MATCHUP_COLUMNS[key]
			for (const entry of config.matchupWeights[key] as LC.MatchupWeightEntry[]) {
				const packed = packMatchupEntry(ctx, key, entry)
				// a pairing the layer set doesn't have (e.g. a faction dropped by a game update) can't match a group
				if (packed !== undefined) weights.push({ key: packed, weight: entry.weight })
			}
			return {
				cols1: columnIndexes(ctx, columns1),
				radices1: columns1.map((column) => LC.weightColumnRadix(column)),
				cols2: columnIndexes(ctx, columns2),
				radices2: columns2.map((column) => LC.weightColumnRadix(column)),
				weights,
			}
		}
		for (const entry of config.weights[key] ?? []) {
			const value = LC.dbValue(key, entry.value, ctx)
			if (LC.isUnmappedDbValue(value)) continue
			weights.push({ key: LC.packSideKey([key], [value]), weight: entry.weight })
		}
		return { cols1: columnIndexes(ctx, [key]), radices1: [LC.weightColumnRadix(key)], weights }
	})

	return {
		steps,
		defaultWeight: LC.DEFAULT_GENERATION_WEIGHT,
		// the page rides in the seed: different pages of one query have to draw different layers
		seed: simpleHashInt(`${seed}:${pageIndex}`),
		numLayers,
	}
}

function packMatchupEntry(ctx: LQY.Ctx, key: LC.MatchupKey, entry: LC.MatchupWeightEntry): number | undefined {
	const byColumn = new Map<LC.WeightColumn, LC.DbValue>()
	const sides: [readonly LC.WeightColumn[], LC.MatchupSide][] = [
		[LC.MATCHUP_COLUMNS[key][0], entry.teams[0]],
		[LC.MATCHUP_COLUMNS[key][1], entry.teams[1]],
	]
	for (const [columns, side] of sides) {
		const values = LC.matchupSideValues(key, side)
		for (let i = 0; i < columns.length; i++) {
			const value = LC.dbValue(columns[i], values[i], ctx)
			if (LC.isUnmappedDbValue(value)) return undefined
			byColumn.set(columns[i], value)
		}
	}
	return LC.packStepKey(key, (column) => byColumn.get(column) ?? null)
}

// a choice whose own conditions cannot be applied, by its index in the input's choices
export type GenVoteInvalidChoice = { index: number; errors: F.NodeValidationError[] }

export async function genVote(args: { ctx: LQY.Ctx; input: LQY.GenVote.Input }) {
	const { input, ctx } = args
	const base = buildQueryConstraints(ctx, input)

	const choices = Obj.deepClone(input.choices)
	const chosenLayers: (PostProcessedLayer | undefined)[] = new Array<PostProcessedLayer>(choices.length)
	const names = layerColumns(ctx)
	const columns = columnIndexes(ctx, names)
	const { indicators, indicatorConstraints, exemptionConstraints } = splitIndicators(base)
	const seed = input.seed ?? LQY.getSeed()
	const lctx = lowerCtx(ctx)

	// a choice's values also constrain the other choices, so each choice's own values are checked before any draw
	const invalidChoices: GenVoteInvalidChoice[] = []
	for (let i = 0; i < choices.length; i++) {
		const res = LE.lowerFilterNode(lctx, LQY.GenVote.getChoiceFilterNode([choices[i]], [], 0)!)
		if (res.code !== 'ok') invalidChoices.push({ index: i, errors: res.errors })
	}
	if (invalidChoices.length > 0) return { code: 'err:invalid-choices' as const, choices: invalidChoices }

	for (let i = 0; i < choices.length; i++) {
		const choice = choices[i]
		if (choice.layerId || (input.onlyIndex !== undefined && input.onlyIndex !== i)) continue
		// each choice is drawn from the pool minus what the other choices took, which is what keeps them distinct
		const filterNode = LQY.GenVote.getChoiceFilterNode(choices, input.uniqueConstraints, i)!
		const res = LE.lowerFilterNode(lctx, filterNode)
		if (res.code !== 'ok') return { code: 'err:invalid-choices' as const, choices: [{ index: i, errors: res.errors }] }

		const generated = ctx.engine.query<LE.SelectResponse>({
			kind: 'select',
			where: LE.and([base.where, res.ir]),
			indicators,
			sort: { random: { ...generationSpec(ctx, seed, i, 1), excludeIds: [] } },
			pageIndex: 0,
			pageSize: 1,
			columns,
		})
		const [layer] = postProcessLayers(
			ctx,
			{ rows: generated.rows, names, indicatorResults: generated.indicators, indicatorConstraints, exemptionConstraints },
			input,
		)
		if (layer) {
			choice.layerId = layer.id
			chosenLayers[i] = layer
		}
	}

	const choiceErrors: (string | undefined)[] = new Array(choices.length)
	for (let i = 0; i < choices.length; i++) {
		if (!chosenLayers[i] && !choices[i].layerId && (input.onlyIndex === undefined || input.onlyIndex === i)) {
			choiceErrors[i] = 'No suitable layer found'
		}
	}

	return { code: 'ok' as const, chosenLayers, choiceErrors, problems: base.problems }
}

export type BackburnerTemplate = { itemId: string; filter: F.FilterNode }
export type GenerateWithBackburnerInput = LQY.BaseQueryInput & { templates: BackburnerTemplate[]; seed?: string }
export type GenerateWithBackburnerResult = {
	code: 'ok'
	layer: PostProcessedLayer | null
	consumedItemIds: string[]
	// templates whose filter no longer lowers (e.g. references a deleted filter entity); skipped, never consumed
	invalidItemIds: string[]
	templateErrors: Record<string, F.NodeValidationError[]>
	problems: LQY.ConstraintProblem[]
}

// The greedy backburner fold: AND each template into the accumulated constraints oldest-first, skipping any
// template that would leave zero solutions (it stays on the backburner for a future generation; later
// templates are still tried).
export function foldBackburnerTemplates(
	templates: { itemId: string; ir: LE.Ir }[],
	baseWhere: LE.Ir,
	count: (where: LE.Ir) => number,
): { where: LE.Ir; consumedItemIds: string[] } {
	let acc = baseWhere
	const consumedItemIds: string[] = []
	for (const template of templates) {
		const candidate = LE.and([acc, template.ir])
		if (count(candidate) === 0) continue
		acc = candidate
		consumedItemIds.push(template.itemId)
	}
	return { where: acc, consumedItemIds }
}

function countSolutions(ctx: LE.Ctx, where: LE.Ir): number {
	const idCol = ctx.engine.columnIndex('id')
	return ctx.engine.query<LE.SelectResponse>({
		kind: 'select',
		where,
		indicators: [],
		sort: null,
		pageIndex: 0,
		pageSize: 1,
		columns: [idCol],
	}).totalCount
}

export async function generateWithBackburner(args: {
	ctx: LQY.Ctx
	input: GenerateWithBackburnerInput
}): Promise<GenerateWithBackburnerResult> {
	const { ctx, input } = args
	// templates carry their own filters (incl. pool membership), so the fold applies only the repeat rules on
	// top of them; the full configured constraints only shape the draw when no template is consumed
	const repeatBase = buildQueryConstraints(ctx, {
		...input,
		constraints: (input.constraints ?? []).filter((c) => c.type === 'do-not-repeat'),
	})

	const lowered: { itemId: string; ir: LE.Ir }[] = []
	const invalidItemIds: string[] = []
	const templateErrors: Record<string, F.NodeValidationError[]> = {}
	for (const template of input.templates) {
		const res = LE.lowerFilterNode(lowerCtx(ctx), template.filter)
		if (res.code !== 'ok') {
			invalidItemIds.push(template.itemId)
			templateErrors[template.itemId] = res.errors
			continue
		}
		lowered.push({ itemId: template.itemId, ir: res.ir })
	}

	let { where, consumedItemIds } = foldBackburnerTemplates(lowered, repeatBase.where, (w) => countSolutions(ctx, w))
	let problems = repeatBase.problems
	if (consumedItemIds.length === 0) {
		const base = buildQueryConstraints(ctx, input)
		where = base.where
		problems = base.problems
	}

	const names = layerColumns(ctx)
	const columns = columnIndexes(ctx, names)
	const seed = input.seed ?? LQY.getSeed()
	const generated = ctx.engine.query<LE.SelectResponse>({
		kind: 'select',
		where,
		indicators: [],
		sort: { random: { ...generationSpec(ctx, seed, 0, 1), excludeIds: [] } },
		pageIndex: 0,
		pageSize: 1,
		columns,
	})
	const [layer] = postProcessLayers(
		ctx,
		{ rows: generated.rows, names, indicatorResults: [], indicatorConstraints: [], exemptionConstraints: [] },
		input,
	)
	return { code: 'ok', layer: layer ?? null, consumedItemIds, invalidItemIds, templateErrors, problems }
}

// Per-template "does this still have solutions within the base constraints" probe: request-time validation of
// /reqlayer, the panel's per-row satisfiability indicator, and combinability checks when merging two templates.
export async function checkBackburnerTemplates(args: {
	ctx: QueryCtx
	input: LQY.BaseQueryInput & { templates: BackburnerTemplate[] }
}): Promise<{
	code: 'ok'
	// false for an invalid template as well as an unsatisfiable one
	satisfiable: Record<string, boolean>
	// per template whose own filter does not lower
	invalid: Record<string, F.NodeValidationError[]>
	problems: LQY.ConstraintProblem[]
}> {
	const { ctx, input } = args
	const base = buildQueryConstraints(ctx, input)
	const satisfiable: Record<string, boolean> = {}
	const invalid: Record<string, F.NodeValidationError[]> = {}
	for (const template of input.templates) {
		const res = LE.lowerFilterNode(lowerCtx(ctx), template.filter)
		if (res.code !== 'ok') {
			satisfiable[template.itemId] = false
			invalid[template.itemId] = res.errors
			continue
		}
		satisfiable[template.itemId] = countSolutions(ctx, LE.and([base.where, res.ir])) > 0
	}
	return { code: 'ok', satisfiable, invalid, problems: base.problems }
}

export async function layerExists({ input, ctx }: { input: LQY.LayerExistsInput; ctx: LE.Ctx }) {
	const known = input.filter((id) => L.isKnownLayer(id))
	const res = ctx.engine.query<LE.MatchesResponse>({
		kind: 'matches',
		filters: [],
		ids: known.map((id) => LC.packId(id)),
	})
	const existing = new Set<L.LayerId>()
	for (let i = 0; i < known.length; i++) {
		if (res.exists[i]) existing.add(known[i])
	}
	return {
		code: 'ok' as const,
		results: input.map((id) => ({ id, exists: existing.has(id) })),
	}
}

export async function queryLayerComponent(args: { ctx: QueryCtx; input: LQY.LayerComponentInput }) {
	const { ctx, input } = args
	if (!LC.getColumnDef(input.column, ctx.effectiveColsConfig)) return { code: 'err:unknown-column' as const }
	const compiled = buildQueryConstraints(ctx, input)

	const values = ctx.engine.query<(number | null)[]>({
		kind: 'distinct',
		where: compiled.where,
		col: ctx.engine.columnIndex(input.column),
	})
	return {
		code: 'ok' as const,
		values: values.map((value) => LC.fromDbValue(input.column, value, ctx)) as string[],
		problems: compiled.problems,
	}
}

// One part of a summary of the layers a query returns. See LQY.LayersSummaryPart.
export async function queryLayersSummaryPart(args: { ctx: QueryCtx; input: LQY.LayersSummaryPartInput }) {
	const { ctx, input } = args
	const compiled = buildQueryConstraints(ctx, input)
	const { problems } = compiled
	const part = input.part
	switch (part.type) {
		case 'value-counts':
		case 'ranges': {
			const vehicleColumns: string[] = []
			const physicalColumns: string[] = []
			for (const column of part.columns) {
				if (!LC.getColumnDef(column, ctx.effectiveColsConfig)) return { code: 'err:unknown-column' as const, column }
				if (part.type === 'value-counts' && LC.vehicleColumnInfo(column)) vehicleColumns.push(column)
				else if (LC.isVirtualColumn(column, ctx.effectiveColsConfig)) return { code: 'err:unknown-column' as const, column }
				else physicalColumns.push(column)
			}
			const vehicleData = VEH.hasVehicleData(L.StaticLayerComponents) ? L.StaticLayerComponents : undefined
			if (vehicleColumns.length > 0 && !vehicleData) {
				return { code: 'err:unknown-column' as const, column: vehicleColumns[0] }
			}
			if (part.type === 'value-counts') {
				// vehicle columns are counted from the unit record column of their team, queried once per team
				const recordColumns = [...new Set(vehicleColumns.map((column) => LC.UNIT_RECORD_COLUMNS[LC.vehicleColumnInfo(column)!.team]))]
				const queried = [...physicalColumns, ...recordColumns]
				const res = ctx.engine.query<LE.ValueCountsResponse>({
					kind: 'valueCounts',
					where: compiled.where,
					columns: columnIndexes(ctx, queried),
				})
				const valueCounts: Record<string, LQY.ValueCount[]> = {}
				physicalColumns.forEach((column, i) => {
					valueCounts[column] = res[i].map(([value, count]) => ({
						// fromDbValue reads a null boolean as false, which would merge it with the real falses
						value: value === null ? null : (LC.fromDbValue(column, value, ctx) as LQY.ValueCount['value']),
						count,
					}))
				})
				for (const column of vehicleColumns) {
					const info = LC.vehicleColumnInfo(column)!
					const recordCounts = res[queried.indexOf(LC.UNIT_RECORD_COLUMNS[info.team])]
					valueCounts[column] = VEH.vehicleValueCounts(recordCounts, info.kind, vehicleData!)
				}
				return { code: 'ok' as const, result: { type: part.type, valueCounts } satisfies LQY.LayersSummaryPartResult, problems }
			}
			const columns = columnIndexes(ctx, part.columns)
			const filtered = ctx.engine.query<LE.FilteredRangesResponse>({ kind: 'filteredRanges', where: compiled.where, columns })
			const all = ctx.engine.query<LE.RangeResponse[]>({ kind: 'ranges', columns })
			const decode = (column: string, min: number | null, max: number | null): LQY.ValueRange | null =>
				min === null || max === null
					? null
					: { min: LC.fromDbValue(column, min, ctx) as number, max: LC.fromDbValue(column, max, ctx) as number }
			const ranges: Record<string, LQY.ColumnRange> = {}
			part.columns.forEach((column, i) => {
				ranges[column] = {
					results: decode(column, filtered[i]?.[0] ?? null, filtered[i]?.[1] ?? null),
					all: decode(column, all[i].min, all[i].max),
				}
			})
			return { code: 'ok' as const, result: { type: part.type, ranges } satisfies LQY.LayersSummaryPartResult, problems }
		}
		case 'constraint-counts': {
			const constraints = input.constraints ?? []
			const lower = lowerCtx(ctx)
			const counted: { id: string; filter: LE.Ir; conjunct: number | null }[] = []
			const countProblems = [...problems]
			constraints.forEach((constraint, i) => {
				if (constraint.type !== 'filter-entity') return
				let filter = compiled.constraintIrs[i]
				if (!filter) {
					if (problems.some((p) => p.constraintId === constraint.id && p.part === 'filter')) return
					// a constraint that neither filters nor shows an indicator is skipped by the query, so it is lowered here
					const res = LE.lowerFilterEntity(lower, constraint.filterId)
					if (res.code !== 'ok') {
						countProblems.push(constraintProblem(constraint, 'filter', res.errors))
						return
					}
					filter = res.ir
				}
				counted.push({ id: constraint.id, filter, conjunct: compiled.conjunctOf[i] })
			})
			const constraintCounts: Record<string, LQY.ConstraintCount> = {}
			if (counted.length > 0) {
				// every conjunct has to be evaluated whole to say what one of them removes, so skip that when none is asked for
				const anyApplied = counted.some((c) => c.conjunct !== null)
				const res = ctx.engine.query<LE.ConstraintCountsResponse>({
					kind: 'constraintCounts',
					where: compiled.where,
					filters: counted.map((c) => c.filter),
					conjuncts: anyApplied ? compiled.conjuncts : [],
				})
				counted.forEach((c, i) => {
					constraintCounts[c.id] = { matches: res.matches[i], removed: c.conjunct === null ? null : res.removed[c.conjunct] }
				})
			}
			return {
				code: 'ok' as const,
				result: { type: part.type, constraintCounts } satisfies LQY.LayersSummaryPartResult,
				problems: countProblems,
			}
		}
		default:
			assertNever(part)
	}
}

// given a set of layer ids, returns those that fall outside the pool defined by `constraints` (a layer is out of pool
// if it fails an active constraint or does not exist). used to gate queue:force-write. with no constraints nothing is
// out of pool, so the check is inert until an admin marks filters as inPool.
export async function getLayersOutOfPool(args: {
	ctx: QueryCtx
	input: { layerIds: L.LayerId[]; constraints: LQY.Constraint[] }
}): Promise<{ code: 'ok'; outOfPool: L.LayerId[]; problems: LQY.ConstraintProblem[] }> {
	const { ctx } = args
	const { layerIds, constraints } = args.input
	if (constraints.length === 0 || layerIds.length === 0) return { code: 'ok' as const, outOfPool: [], problems: [] }

	const compiled = buildQueryConstraints(ctx, { constraints })

	// ids that aren't in the canonical layer format can never be in the pool
	const known: L.LayerId[] = []
	const packed: number[] = []
	for (const id of layerIds) {
		const layer = L.toLayer(id)
		if (!L.isKnownLayer(layer)) continue
		known.push(id)
		packed.push(LC.packId(layer))
	}
	const res = ctx.engine.query<LE.MatchesResponse>({
		kind: 'matches',
		filters: [compiled.where],
		ids: packed,
	})
	const inPool = new Set<L.LayerId>()
	for (let i = 0; i < known.length; i++) {
		if (res.exists[i] && res.matches[0][i]) inPool.add(known[i])
	}
	return { code: 'ok' as const, outOfPool: layerIds.filter((id) => !inPool.has(id)), problems: compiled.problems }
}

export async function getLayerItemStatuses(args: { ctx: QueryCtx; input: LQY.LayerItemStatusesInput }) {
	const { ctx, input } = args
	const constraints = input.constraints ?? []
	const list = input.list ?? LQY.initLayerItemsState()
	const layerItems = list.layerItems

	// match state is needed for both indication and warning, so evaluate any constraint with either active
	const lower = lowerCtx(ctx)
	const problems: LQY.ConstraintProblem[] = []
	const brokenConstraintIds = new Set<string>()
	const filterConstraints: Extract<LQY.Constraint, { type: 'filter-entity' }>[] = []
	const filterIrs: LE.Ir[] = []
	for (const constraint of constraints) {
		if (constraint.type !== 'filter-entity' || (constraint.showIndicator === 'disabled' && constraint.warn === 'disabled')) continue
		const res = LE.lowerFilterEntity(lower, constraint.filterId)
		if (res.code !== 'ok') {
			problems.push(constraintProblem(constraint, 'filter', res.errors))
			brokenConstraintIds.add(constraint.id)
			continue
		}
		filterConstraints.push(constraint)
		filterIrs.push(res.ir)
	}
	// queried after the filters themselves, one per filter rather than per constraint
	const exemptionSlots = new Map<F.FilterEntityId, number>()
	const exemptionsLowered = new Set<F.FilterEntityId>()
	for (const constraint of filterConstraints) {
		if (exemptionsLowered.has(constraint.filterId)) continue
		exemptionsLowered.add(constraint.filterId)
		const ir = lowerMissExemption(lower, constraint, problems)
		if (!ir) continue
		exemptionSlots.set(constraint.filterId, filterIrs.length)
		filterIrs.push(ir)
	}

	const parse = layerParser()
	const layerIds: L.LayerId[] = []
	const packed: number[] = []
	for (const id of new Set(LQY.getAllLayerIds(layerItems))) {
		const layer = parse(id)
		if (!L.isKnownLayer(layer)) continue
		layerIds.push(id)
		packed.push(LC.packId(layer))
	}
	const res = ctx.engine.query<LE.MatchesResponse>({
		kind: 'matches',
		filters: filterIrs,
		ids: packed,
	})

	const present = new Set<L.LayerId>()
	const matchesByFilter = new Map<F.FilterEntityId, Map<L.LayerId, boolean>>()
	const exemptByFilter = new Map<F.FilterEntityId, Map<L.LayerId, boolean>>()
	for (const constraint of filterConstraints) matchesByFilter.set(constraint.filterId, new Map())
	for (const filterId of exemptionSlots.keys()) exemptByFilter.set(filterId, new Map())
	for (let i = 0; i < layerIds.length; i++) {
		if (res.exists[i]) present.add(layerIds[i])
		for (let f = 0; f < filterConstraints.length; f++) {
			matchesByFilter.get(filterConstraints[f].filterId)!.set(layerIds[i], res.matches[f][i])
		}
		for (const [filterId, slot] of exemptionSlots) exemptByFilter.get(filterId)!.set(layerIds[i], res.matches[slot][i])
	}

	const matchDescriptors: Map<LQY.ItemId, LQY.MatchDescriptor[]> = new Map()
	for (let i = 0; i < layerItems.length; i++) {
		for (const item of LQY.coalesceLayerItems(layerItems[i])) {
			const itemDescriptors = MapUtils.defaultInsGet(matchDescriptors, item.itemId, [])
			for (const constraint of constraints) {
				if (constraint.type === 'filter-anon' || constraint.type === 'filter-menu-items') continue
				if (brokenConstraintIds.has(constraint.id)) continue
				// installed-mods always reports: an unloadable layer is worth saying regardless of how it was applied
				const active =
					constraint.type === 'do-not-repeat' ||
					constraint.type === 'installed-mods' ||
					constraint.showIndicator !== 'disabled' ||
					constraint.warn !== 'disabled'
				if (!active) continue
				switch (constraint.type) {
					case 'do-not-repeat': {
						const descriptors = getRepeatRuleMatchDescriptors(
							list,
							i,
							constraint.id,
							constraint.rule,
							item.layerId,
							item.itemId,
							parse,
						)
						if (descriptors) itemDescriptors.push(...descriptors)
						break
					}

					case 'filter-entity': {
						if (matchesByFilter.get(constraint.filterId)?.get(item.layerId)) {
							itemDescriptors.push({
								type: 'filter-entity',
								constraintId: constraint.id,
								layerId: item.layerId,
								itemId: item.itemId,
							})
						} else if (exemptByFilter.get(constraint.filterId)?.get(item.layerId)) {
							itemDescriptors.push({
								type: 'filter-entity-miss-exempt',
								constraintId: constraint.id,
								layerId: item.layerId,
								itemId: item.itemId,
							})
						}
						break
					}

					// read off the layer id rather than the engine: the collection is one of the id's own components
					case 'installed-mods': {
						const collection = parse(item.layerId).Collection
						if (collection && !constraint.collections.includes(collection)) {
							itemDescriptors.push({
								type: 'installed-mods',
								constraintId: constraint.id,
								layerId: item.layerId,
								itemId: item.itemId,
								collection,
							})
						}
						break
					}

					default:
						assertNever(constraint)
				}
			}
		}
	}

	const warns: LQY.QueueWarning[] = []
	const skipWarningsForTags = input.skipWarningsForTags ?? []
	// a vote warns through its choices, which are the only items given match descriptors
	for (const { item } of LQY.iterItems(layerItems)) {
		if (item.type !== 'single-list-item') continue
		if (!present.has(item.layerId)) continue
		// a layer whose mod is not installed cannot load, whatever else exempts it, so this is checked ahead of every
		// skip below: seeding and training layers ship with their mod as much as any other layer does
		for (const descriptor of matchDescriptors.get(item.itemId) ?? []) {
			if (descriptor.type !== 'installed-mods') continue
			warns.push({
				itemId: item.itemId,
				type: 'unsupported-mod-warning',
				collection: descriptor.collection,
				constraintId: descriptor.constraintId,
			})
		}
		if (LQY.getTags(item)?.some((tag) => skipWarningsForTags.includes(tag))) continue
		// seeding and training layers are played outside the repeat rules by design. Which layers a filter's miss
		// skips is up to that filter's miss exemption.
		const seedingOrTraining = L.isSeedingOrTrainingLayer(parse(item.layerId))
		const itemDescriptors = matchDescriptors.get(item.itemId)
		for (const constraint of constraints) {
			if (brokenConstraintIds.has(constraint.id)) continue
			const matched = LQY.isConstraintMatched(itemDescriptors, constraint.id)
			if (constraint.type === 'filter-entity') {
				const warnMatch = constraint.warn === 'regular' && matched && !seedingOrTraining
				const warnMiss = constraint.warn === 'inverted' && !matched && !LQY.isMissExempt(itemDescriptors, constraint.id)
				if (warnMatch || warnMiss) {
					warns.push({ itemId: item.itemId, type: 'filter-entity-warning', matched, constraintId: constraint.id })
				}
			} else if (constraint.type === 'do-not-repeat' && constraint.warn) {
				if (seedingOrTraining) continue
				const descriptors = itemDescriptors?.filter((d) => d.constraintId === constraint.id)
				if (matched) {
					warns.push({
						itemId: item.itemId,
						type: 'repeat-rule-violation-warning',
						descriptors: descriptors as LQY.RepeatMatchDescriptor[],
					})
				}
			}
		}
	}

	// descriptors are what every display of a violation reads (the indicator tooltip, the underlined field), so a rule
	// that does not indicate drops out here -- after the warns, which it may still raise.
	const unindicated = new Set(constraints.filter((c) => c.type === 'do-not-repeat' && c.showIndicator === 'disabled').map((c) => c.id))
	if (unindicated.size > 0) {
		for (const [itemId, descriptors] of matchDescriptors) {
			matchDescriptors.set(
				itemId,
				descriptors.filter((d) => !unindicated.has(d.constraintId)),
			)
		}
	}

	const statuses: LQY.LayerItemStatuses = {
		present,
		matchDescriptors,
		warns,
		problems,
	}

	return { code: 'ok' as const, statuses }
}

// The search can only track this many queue items. See layer-engine/src/solve.rs.
const MAX_SOLVABLE_QUEUE_LENGTH = 128

// Reorders the queue and swaps teams to break as few warning repeat rules as possible, preferring the arrangement
// closest to the queue as it is. The engine runs the search. This side encodes what each rule compares, mirroring
// getRepeatRuleMatchDescriptors for the comparison and getLayerItemStatuses for which items are exempt from warnings.
// A queued item that ends lookback stays where it is, and splits the queue into segments the engine solves
// separately: no repeat crosses it, so moving a layer across it would change which repeats count.
export async function solveRepeatViolations({ ctx, input }: { ctx: QueryCtx; input: LQY.SolveRepeatViolationsInput }) {
	const list = input.list ?? LQY.initLayerItemsState()
	const items = list.layerItems
	const rules = (input.constraints ?? []).flatMap((c) => (c.type === 'do-not-repeat' && c.warn && c.rule.within > 0 ? [c.rule] : []))

	let queueStart = items.findIndex((item) => item.type !== 'match-history-entry')
	if (queueStart === -1) queueStart = items.length
	const queueItems = items.slice(queueStart)
	if (queueItems.length > MAX_SOLVABLE_QUEUE_LENGTH) return { code: 'err:queue-too-long' as const }
	const parse = layerParser()
	let historyStart = 0
	for (let i = queueStart - 1; i >= 0; i--) {
		if (LQY.isLookbackTerminatingLayerItem(items[i], parse)) {
			historyStart = i + 1
			break
		}
	}
	const interned = new Map<string, number>()
	const intern = (rule: LQY.RepeatRule, value: string | number | null | undefined) => {
		if (value === null || value === undefined || value === '') return LE.NO_RULE_VALUE
		const str = String(value)
		if (LQY.valueFilteredByTargetValues(rule, str)) return LE.NO_RULE_VALUE
		return MapUtils.defaultInsGet(interned, str, interned.size)
	}
	const internLayerWide = (rule: LQY.RepeatRule, field: LQY.LayerWideRepeatRuleField, value: string | null | undefined) => {
		if (!value || LQY.layerWideValueFilteredByTargetValues(rule, field, value)) return LE.NO_RULE_VALUE
		return MapUtils.defaultInsGet(interned, LQY.repeatRuleValue(field, value), interned.size)
	}
	const layers: [number, number][][] = []
	const layerIndexes = new Map<L.LayerId, number>()
	const layerIndex = (layerId: L.LayerId) => {
		let index = layerIndexes.get(layerId)
		if (index !== undefined) return index
		const layer = parse(layerId)
		layers.push(
			rules.map((rule): [number, number] => {
				switch (rule.field) {
					case 'Map':
					case 'Gamemode':
					case 'Layer':
					case 'Size': {
						const value = internLayerWide(rule, rule.field, layer[rule.field])
						return [value, value]
					}
					case 'Faction':
					case 'Unit':
					case 'Alliance':
						return [
							intern(rule, layer[LQY.teamNormalizedRepeatRuleProp(rule.field, 0, 'A')]),
							intern(rule, layer[LQY.teamNormalizedRepeatRuleProp(rule.field, 0, 'B')]),
						]
					case 'UnitMatchup': {
						const value = intern(rule, unitMatchupOf(layer, rule))
						return [value, value]
					}
					default:
						assertNever(rule.field)
				}
			}),
		)
		index = layers.length - 1
		layerIndexes.set(layerId, index)
		return index
	}

	// An asymmetric mode gives each team slot a role, attacking or defending, so swapping its factions changes the layer
	// rather than mirroring it. Otherwise the swapped layer has to exist, and to be in the pool: the server refuses a swap
	// out of it without queue:force-write.
	const pool = buildQueryConstraints(ctx, { constraints: input.poolConstraints ?? [] })
	const swapOf = new Map<L.LayerId, L.LayerId>()
	const lookups: L.KnownLayer[] = []
	for (const id of new Set(LQY.getAllLayerIds(queueItems))) {
		const layer = parse(id)
		if (!L.isKnownLayer(layer)) continue
		lookups.push(layer)
		if (L.ASYMM_GAMEMODES.includes(layer.Gamemode)) continue
		const swapped = L.swapFactions(layer)
		if (!swapped) continue
		swapOf.set(id, swapped.id)
		lookups.push(swapped)
	}
	const lookup = ctx.engine.query<LE.MatchesResponse>({
		kind: 'matches',
		filters: [pool.where],
		ids: lookups.map((layer) => LC.packId(layer)),
	})
	const present = new Set(lookups.filter((_, i) => lookup.exists[i]).map((layer) => layer.id))
	const inPool = new Set(lookups.filter((_, i) => lookup.exists[i] && lookup.matches[0][i]).map((layer) => layer.id))
	const canSwap = (id: L.LayerId) => {
		const swappedId = swapOf.get(id)
		return swappedId !== undefined && inPool.has(swappedId)
	}
	const skipWarningsForTags = input.skipWarningsForTags ?? []
	const noSwapTags = input.noSwapTags ?? []
	const pinned = new Set<LQY.ItemId>(input.pinnedItemIds ?? [])

	const ruleSpecs = rules.map((rule) => ({
		within: rule.within,
		team: LQY.isTeamSpecificRepeatRuleField(rule.field),
		crossTeam: !!rule.crossTeam,
	}))
	const result = {
		code: 'ok' as const,
		status: 'optimal' as LE.SolveRepeatsResponse['status'],
		order: [] as LQY.ItemId[],
		swapped: [] as LQY.ItemId[],
		violations: 0,
		baselineViolations: 0,
		swaps: 0,
		moves: 0,
		problems: pool.problems,
	}
	let segmentStart = 0
	for (let i = 0; i <= queueItems.length; i++) {
		const terminator = i < queueItems.length && LQY.isLookbackTerminatingLayerItem(queueItems[i], parse)
		if (i < queueItems.length && !terminator) continue
		const segment = queueItems.slice(segmentStart, i)
		if (segment.length > 0) {
			const res = ctx.engine.query<LE.SolveRepeatsResponse>({
				kind: 'solveRepeats',
				rules: ruleSpecs,
				layers,
				history: segmentStart === 0 ? items.slice(historyStart, queueStart).map((item) => layerIndex(item.layerId)) : [],
				queue: segment.map((item) => {
					const choices = LQY.coalesceLayerItems(item)
					const targets: number[] = []
					for (const choice of choices) {
						if (!present.has(choice.layerId)) continue
						if (L.isSeedingOrTrainingLayer(parse(choice.layerId))) continue
						if (LQY.getTags(choice)?.some((tag) => skipWarningsForTags.includes(tag))) continue
						targets.push(layerIndex(choice.layerId))
					}
					return {
						sources: LQY.getLookbackItems(item).flatMap((source) =>
							L.isSeedingOrTrainingLayer(parse(source.layerId)) ? [] : [layerIndex(source.layerId)],
						),
						targets,
						// LL.swapFactions swaps a vote all-or-nothing
						swappable:
							canSwap(item.layerId) &&
							choices.every((choice) => canSwap(choice.layerId) && !LQY.getTags(choice)?.some((tag) => noSwapTags.includes(tag))),
						pinned: pinned.has(item.itemId),
					}
				}),
				firstParity: MH.getTeamParityForOffset(
					{ ordinal: list.firstLayerItemParity },
					segmentStart === 0 ? historyStart : queueStart + segmentStart,
				),
				swapCost: input.swapCost ?? 1,
				moveCost: input.moveCost ?? 1,
				maxNodes: input.maxNodes,
			})
			if (res.status !== 'optimal') result.status = res.status
			result.order.push(...res.order.map((j) => segment[j].itemId))
			result.swapped.push(...segment.filter((_, j) => res.swapped[j]).map((item) => item.itemId))
			result.violations += res.violations
			result.baselineViolations += res.baselineViolations
			result.swaps += res.swaps
			result.moves += res.moves
		}
		if (terminator) result.order.push(queueItems[i].itemId)
		segmentStart = i + 1
	}
	return result
}

export async function getLayerInfo({ ctx, input }: { ctx: LE.Ctx; input: { layerId: L.LayerId } }) {
	if (!L.isKnownLayer(input.layerId)) return null
	const names = layerColumns(ctx)
	const row = ctx.engine.query<(number | null)[] | null>({
		kind: 'info',
		id: LC.packId(input.layerId),
		columns: columnIndexes(ctx, names),
	})
	if (!row) return null
	return decodeRow(ctx, row, names)
}

export async function getScoreRanges({ ctx }: { ctx: LE.Ctx }) {
	const floatCols = Object.values(ctx.effectiveColsConfig.defs).filter((col) => col.type === 'float' && col.table === 'extra-cols')
	if (floatCols.length === 0) return []
	const ranges = ctx.engine.query<LE.RangeResponse[]>({
		kind: 'ranges',
		columns: floatCols.map((col) => ctx.engine.columnIndex(col.name)),
	})
	// stored floats are scaled ints; unscale back to the app-facing float domain for the sliders
	return floatCols.map((col, i) => ({
		field: col.name,
		min: LC.fromScaledDbFloat(col, ranges[i].min ?? 0),
		max: LC.fromScaledDbFloat(col, ranges[i].max ?? 0),
	}))
}

// ---------------------------- post-processing ----------------------------

export type PostProcessedLayer = ReturnType<typeof postProcessLayers>[number]

function decodeRow(ctx: LC.Ctx, row: (number | null)[], names: string[]) {
	const layer: Record<string, string | number | boolean | null> = {}
	for (let i = 0; i < names.length; i++) {
		layer[names[i]] = LC.fromDbValue(names[i], row[i], ctx)!
	}
	return layer as L.KnownLayer & Record<string, number | boolean | string | null>
}

function postProcessLayers(
	ctx: LC.Ctx,
	page: {
		rows: (number | null)[][]
		names: string[]
		indicatorResults: boolean[][]
		indicatorConstraints: number[]
		exemptionConstraints: number[]
	},
	baseInput: LQY.BaseQueryInput,
) {
	const list = baseInput.list ?? LQY.initLayerItemsState()
	let cursorIndex: LQY.ItemIndex | null = null
	if (baseInput.cursor) {
		const cursor = LQY.fromLayerListCursor(list, baseInput.cursor)
		cursorIndex = LQY.resolveCursorIndex(list, cursor)
	}
	const constraints = baseInput.constraints ?? []
	const parse = layerParser()

	return page.rows.map((row, rowIndex) => {
		const layer = decodeRow(ctx, row, page.names)
		const layerId = layer.id as L.LayerId
		// null for a constraint the query did not evaluate: one that shows no indicator, or one skipped because it
		// cannot be applied. Neither is a miss.
		const constraintResults: (boolean | null)[] = new Array(constraints.length).fill(null)
		const matchDescriptors: LQY.MatchDescriptor[] = []

		for (let i = 0; i < page.indicatorConstraints.length; i++) {
			const constraintIdx = page.indicatorConstraints[i]
			const constraint = constraints[constraintIdx]
			const matched = page.indicatorResults[rowIndex]?.[i] ?? false
			constraintResults[constraintIdx] = matched
			// installed-mods matches the layers the server *can* load, so the descriptor belongs to the misses
			if (constraint.type === 'installed-mods') {
				if (!matched) {
					matchDescriptors.push({
						type: 'installed-mods',
						constraintId: constraint.id,
						layerId,
						collection: layer.Collection as string,
					})
				}
			} else if (matched) {
				matchDescriptors.push({ type: 'filter-entity', constraintId: constraint.id, layerId })
			}
		}

		const exemptionOffset = page.indicatorConstraints.length
		for (let i = 0; i < page.exemptionConstraints.length; i++) {
			const constraintIdx = page.exemptionConstraints[i]
			if (constraintResults[constraintIdx]) continue
			if (!page.indicatorResults[rowIndex]?.[exemptionOffset + i]) continue
			matchDescriptors.push({ type: 'filter-entity-miss-exempt', constraintId: constraints[constraintIdx].id, layerId })
		}

		// repeat rules are evaluated per item: a violation says which earlier match it repeats, which is not something
		// a condition over the table can express
		for (let i = 0; i < constraints.length; i++) {
			const constraint = constraints[i]
			if (constraint.type !== 'do-not-repeat' || !cursorIndex) continue
			const descriptors = getRepeatRuleMatchDescriptors(
				list,
				cursorIndex.outerIndex,
				constraint.id,
				constraint.rule,
				layerId,
				undefined,
				parse,
			)
			constraintResults[i] = !!descriptors
			if (descriptors && constraint.showIndicator !== 'disabled') matchDescriptors.push(...descriptors)
		}

		return { ...layer, constraints: constraintResults, matchDescriptors }
	})
}

export function getRepeatRuleMatchDescriptors(
	list: LQY.LayerItemsState,
	cursorIndex: number,
	constraintId: string,
	rule: LQY.RepeatRule,
	targetLayerId: L.LayerId,
	targetItemId?: LQY.ItemId,
	parse: LayerParser = L.toLayer,
) {
	const targetLayer = parse(targetLayerId)
	if (L.isSeedingOrTrainingLayer(targetLayer)) return undefined
	const previousLayers = list.layerItems
	const targetLayerTeamParity = MH.getTeamParityForOffset({ ordinal: list.firstLayerItemParity }, cursorIndex)

	const descriptors: LQY.RepeatMatchDescriptor[] = []
	for (let i = cursorIndex - 1; i >= Math.max(cursorIndex - rule.within, 0); i--) {
		const previousItem = previousLayers[i]
		if (LQY.isLookbackTerminatingLayerItem(previousItem, parse)) break
		const layerTeamParity = MH.getTeamParityForOffset({ ordinal: list.firstLayerItemParity }, i)
		for (const layerItem of LQY.getLookbackItems(previousItem)) {
			const layer = parse(layerItem.layerId)
			// a pending vote's seeding or training choice: the vote may still play another choice, so lookback goes on
			if (L.isSeedingOrTrainingLayer(layer)) continue
			const getViolationDescriptor = (
				field: LQY.RepeatMatchDescriptorField,
				sourceField: LQY.RepeatMatchDescriptorField = field,
			): LQY.RepeatMatchDescriptor => ({
				type: 'repeat-rule',
				itemId: targetItemId,
				layerId: targetLayerId,
				constraintId,
				field: field,
				repeatOffset: Math.abs(cursorIndex - i),
				sourceItemId: layerItem.itemId,
				sourceLayerId: layerItem.layerId,
				sourceField,
			})

			switch (rule.field) {
				case 'Map':
				case 'Gamemode':
				case 'Layer':
				case 'Size': {
					const value = layer[rule.field]
					const targetValue = targetLayer[rule.field]
					if (
						value &&
						targetValue &&
						LQY.repeatRuleValue(rule.field, targetValue) === LQY.repeatRuleValue(rule.field, value) &&
						!LQY.layerWideValueFilteredByTargetValues(rule, rule.field, value)
					) {
						descriptors.push(getViolationDescriptor(rule.field))
					}
					break
				}
				case 'Faction':
				case 'Unit':
				case 'Alliance': {
					for (const team of ['A', 'B'] as const) {
						const targetValue = targetLayer[LQY.teamNormalizedRepeatRuleProp(rule.field, targetLayerTeamParity, team)]
						if (!targetValue) continue
						// under crossTeam a target team can match either previous team, but it still yields a single descriptor.
						// the team it matched is the source's own side, so prefer the target's side when both would match.
						const previousTeams: readonly MH.NormedTeamId[] = rule.crossTeam ? [team, team === 'A' ? 'B' : 'A'] : [team]
						for (const previousTeam of previousTeams) {
							const previousValue = layer[LQY.teamNormalizedRepeatRuleProp(rule.field, layerTeamParity, previousTeam)]
							if (previousValue !== targetValue || LQY.valueFilteredByTargetValues(rule, previousValue)) continue
							descriptors.push(getViolationDescriptor(`${rule.field}_${team}`, `${rule.field}_${previousTeam}`))
							break
						}
					}
					break
				}
				case 'UnitMatchup': {
					const previous = unitMatchupOf(layer, rule)
					const target = unitMatchupOf(targetLayer, rule)
					if (!previous || !target || previous !== target) break
					descriptors.push(getViolationDescriptor('UnitMatchup_A'), getViolationDescriptor('UnitMatchup_B'))
					break
				}
				default:
					assertNever(rule.field)
			}
		}
	}
	return descriptors.length > 0 ? descriptors : undefined
}

export const queries = {
	layerExists,
	queryLayerComponent,
	queryLayersSummaryPart,
	getLayerItemStatuses,
	getLayersOutOfPool,
	getLayerInfo,
	genVote,
	checkBackburnerTemplates,
	solveRepeatViolations,
	validateFilter,
}

// FNV-1a. Collisions are acceptable for cache keys, and it behaves the same on both hosts.
function simpleHash(str: string): string {
	return simpleHashInt(str).toString(36)
}

function simpleHashInt(str: string): number {
	let hash = 2166136261
	for (let i = 0; i < str.length; i++) {
		hash ^= str.charCodeAt(i)
		hash = Math.imul(hash, 16777619)
	}
	return hash >>> 0
}
