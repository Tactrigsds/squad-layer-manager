import type { VisibilityState } from '@tanstack/react-table'

import * as CD from '@/lib/ctx-def'
import * as Gen from '@/lib/generator-utils'
import * as ItemMut from '@/lib/item-mutations'
import * as Obj from '@/lib/object-utils'
import { assertNever, isNullOrUndef } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import * as CB from '@/models/constraint-builders.models'
import * as CS from '@/models/context-shared.models'
import * as FB from '@/models/filter-builders.models'
import { t } from '@/models/messages.models'
import * as SDoc from '@/models/schema-docs.models'
import * as V from '@/models/vote.models'

import * as F from './filter.models'
import * as LC from './layer-columns.models'
import * as LE from './layer-engine.models'
import * as LL from './layer-list.models'
import type * as LTag from './layer-tags.models'
import * as L from './layer.models'
import * as MH from './match-history.models'

export const RepeatRuleFieldSchema = z.enum(['Map', 'Layer', 'Gamemode', 'Faction', 'Unit', 'UnitMatchup', 'Alliance', 'Size'])
export type RepeatRuleField = z.infer<typeof RepeatRuleFieldSchema>
export const RepeatRuleSchema = z.object({
	field: RepeatRuleFieldSchema.meta(SDoc.of({ label: t('Field') })),
	label: z
		.string()
		.min(1)
		.max(100)
		.optional()
		.meta(SDoc.of({ label: t('Label'), description: t('What to call the rule wherever it is shown. Defaults to the field name.') })),
	targetValues: z
		.array(z.string())
		.optional()
		.meta(SDoc.of({ label: t('Target Values'), description: t('A "Whitelist" of values which the rule applies to') })),
	within: z
		.number()
		.min(0)
		.max(50)
		.meta(
			SDoc.of({
				label: t('Within'),
				description: t('the number of matches in which this rule applies. if 0, the rule should be ignored'),
			}),
		),
	crossTeam: z
		.boolean()
		.optional()
		.meta(
			SDoc.of({
				label: t('Cross-team'),
				description: t(
					"For a team-specific field, pool both teams' values together: a value one team played counts as a repeat for the other team too. Ignored for fields that are not team-specific.",
				),
			}),
		),
})
export type RepeatRule = z.infer<typeof RepeatRuleSchema>
export function valueFilteredByTargetValues(rule: RepeatRule, value?: string): boolean {
	if (!rule.targetValues || rule.targetValues.length === 0) return false
	return !rule.targetValues.includes(value as string)
}

export type LayerWideRepeatRuleField = 'Map' | 'Gamemode' | 'Layer' | 'Size'

// FRAAS is RAAS with fog of war turned off partway through, so repeat rules read both as one gamemode, (F)RAAS, and a
// layer of either as the same layer, such as Narva_(F)RAAS_v1. The combined value is also what a target value holds.
export const RAAS_FAMILY = '(F)RAAS'
const RAAS_FAMILY_IN_LAYER = /\(F\)RAAS|FRAAS|RAAS/

export function repeatRuleValue(field: LayerWideRepeatRuleField, value: string): string {
	switch (field) {
		case 'Gamemode':
			return value === 'RAAS' || value === 'FRAAS' ? RAAS_FAMILY : value
		case 'Layer':
			return value.replace(RAAS_FAMILY_IN_LAYER, RAAS_FAMILY)
		case 'Map':
		case 'Size':
			return value
		default:
			assertNever(field)
	}
}

// every raw value that repeatRuleValue reads as `value`
export function repeatRuleEquivalents(field: LayerWideRepeatRuleField, value: string): string[] {
	const canonical = repeatRuleValue(field, value)
	switch (field) {
		case 'Gamemode':
			return canonical === RAAS_FAMILY ? ['RAAS', 'FRAAS'] : [canonical]
		case 'Layer':
			return canonical.includes(RAAS_FAMILY)
				? [canonical.replace(RAAS_FAMILY, 'RAAS'), canonical.replace(RAAS_FAMILY, 'FRAAS')]
				: [canonical]
		case 'Map':
		case 'Size':
			return [canonical]
		default:
			assertNever(field)
	}
}

// the values a rule on `field` can target, each once, as repeatRuleValue reads them
export function repeatRuleTargetValues(field: RepeatRuleField, values: readonly string[]): string[] {
	switch (field) {
		case 'Gamemode':
		case 'Layer':
			return [...new Set(values.map((value) => repeatRuleValue(field, value)))]
		case 'Map':
		case 'Size':
		case 'Faction':
		case 'Unit':
		case 'UnitMatchup':
		case 'Alliance':
			return [...values]
		default:
			assertNever(field)
	}
}

// a raw value standing in for a target value, for lookups such as the collection a value belongs to
export function repeatRuleTargetGroupingValue(field: RepeatRuleField, value: string): string {
	return field === 'Gamemode' || field === 'Layer' ? repeatRuleEquivalents(field, value)[0] : value
}

// valueFilteredByTargetValues, with a target value covering every value repeatRuleValue reads the same
export function layerWideValueFilteredByTargetValues(rule: RepeatRule, field: LayerWideRepeatRuleField, value: string): boolean {
	if (!rule.targetValues || rule.targetValues.length === 0) return false
	const canonical = repeatRuleValue(field, value)
	return !rule.targetValues.some((target) => repeatRuleValue(field, target) === canonical)
}

export type TeamSpecificRepeatRuleField = 'Faction' | 'Unit' | 'Alliance'
export function isTeamSpecificRepeatRuleField(field: RepeatRuleField): field is TeamSpecificRepeatRuleField {
	switch (field) {
		case 'Faction':
		case 'Unit':
		case 'Alliance':
			return true
		// a matchup is already unordered, so it has no per-team reading for crossTeam to widen
		case 'UnitMatchup':
		case 'Map':
		case 'Layer':
		case 'Gamemode':
		case 'Size':
			return false
		default:
			assertNever(field)
	}
}

// A matchup names both sides at once and does not care which side is which, so it is written with its two units in a
// fixed order. That makes it parity-independent: neither the team1/team2 swap nor crossTeam can change what it matches.
// This one string is the matchup's identity everywhere: the lookback's dedup key, the comparison against a candidate
// layer, and the value a targetValues entry holds. The separator is deliberately not translated, because the value is
// persisted in server settings and must not change meaning with the reader's language.
export const UNIT_MATCHUP_SEPARATOR = ' vs '

export function unitMatchupValue(a: string, b: string): string {
	return a <= b ? `${a}${UNIT_MATCHUP_SEPARATOR}${b}` : `${b}${UNIT_MATCHUP_SEPARATOR}${a}`
}

// every matchup two units can form, mirrors included, in the order they should be offered
export function unitMatchupOptions(units: readonly string[]): string[] {
	const sorted = [...units].sort()
	const options: string[] = []
	for (let i = 0; i < sorted.length; i++) {
		for (let j = i; j < sorted.length; j++) options.push(unitMatchupValue(sorted[i], sorted[j]))
	}
	return options
}

// the one place that knows which layer column a team-specific rule reads for a given normalized team
export function teamNormalizedRepeatRuleProp(field: TeamSpecificRepeatRuleField, parity: number, team: MH.NormedTeamId) {
	switch (field) {
		case 'Faction':
			return MH.getTeamNormalizedFactionProp(parity, team)
		case 'Unit':
			return MH.getTeamNormalizedUnitProp(parity, team)
		case 'Alliance':
			return MH.getTeamNormalizedAllianceProp(parity, team)
		default:
			assertNever(field)
	}
}

export type Constraint =
	| {
			type: 'filter-anon'
			filter: F.FilterNode
			filterApplState: 'regular'
			showIndicator: 'disabled'
			id: string
	  }
	| {
			type: 'filter-entity'
			filterId: F.FilterEntityId
			filterApplState: FilterApplicationState
			showIndicator: IndicatorState
			warn: FilterApplicationState
			// set only on the single pool-membership constraint; consumers key off this to find it
			poolFilterMode?: 'include' | 'exclude'
			id: string
	  }
	| {
			type: 'do-not-repeat'
			rule: RepeatRule
			filterApplState: FilterApplicationState
			warn: boolean
			showIndicator: 'regular' | 'disabled'
			id: string
	  }
	| {
			type: 'filter-menu-items'
			items: FilterMenuItem[]
			filterApplState: 'regular'
			showIndicator: 'disabled'
			id: string
	  }
	// which of the catalog's collections the server has installed. There is one of these per query at most, and
	// consumers find it by type.
	| {
			type: 'installed-mods'
			collections: string[]
			filterApplState: FilterApplicationState
			showIndicator: IndicatorState
			id: string
	  }

// A constraint whose filter does not lower. Queries skip it, as if it were disabled, and report it.
export type ConstraintProblem = {
	// a filter menu item's is `filter-menu:<field>`
	constraintId: string
	constraintType: Constraint['type']
	filterId?: F.FilterEntityId
	part: F.FilterPart
	errors: F.NodeValidationError[]
}

export function filterMenuItemConstraintId(field: string) {
	return `filter-menu:${field}`
}

export type FilterMenuItem = {
	field: string
	node?: F.FilterNode
	returnPossibleValues: boolean
	// siblings that this menu item *shouldn't* be filtered by
	excludedSiblings?: string[]
}

export const LAYERS_QUERY_SORT_DIRECTION = z.enum(['ASC', 'DESC', 'ASC:ABS', 'DESC:ABS'])
export type LayersQuerySortDirection = z.infer<typeof LAYERS_QUERY_SORT_DIRECTION>
export const LayersQuerySortSchema = z
	.discriminatedUnion('type', [
		z.object({
			type: z.literal('column').meta(SDoc.of({ label: t('Type') })),
			sortBy: z.string().meta(SDoc.of({ label: t('Sort By') })),
			direction: LAYERS_QUERY_SORT_DIRECTION.optional()
				.prefault('ASC')
				.meta(SDoc.of({ label: t('Direction') })),
		}),
		z.object({
			type: z.literal('random').meta(SDoc.of({ label: t('Type') })),
			seed: z
				.string()
				.optional()
				.meta(SDoc.of({ label: t('Seed') })),
		}),
	])
	.meta(SDoc.of({ options: { column: t('By column'), random: t('Random') } }))

export type LayersQuerySort = z.infer<typeof LayersQuerySortSchema>

export const DEFAULT_SORT: LayersQuerySort = {
	type: 'column',
	sortBy: 'Asymmetry_Score',
	direction: 'ASC',
}
export const DEFAULT_PAGE_SIZE = 20

export type LayersQueryInput = {
	pageIndex?: number
	pageSize: number
	sort: LayersQuerySort | null
	selectedLayers?: L.LayerId[]
} & BaseQueryInput

export namespace GenVote {
	export type Input = BaseQueryInput & {
		// choice constraints to be considered "present" aka we should ensure uniqueness among choices for this key
		uniqueConstraints: V.GenVote.ChoiceConstraintKey[]
		choices: V.GenVote.Choice[]
		seed?: string
		onlyIndex?: number
	}

	export function getChoiceFilterNode(choices: V.GenVote.Choice[], uniqueConstraints: V.GenVote.ChoiceConstraintKey[], index: number) {
		const choice = choices[index]
		if (!choice) {
			return null
		}

		let nodes: F.FilterNode[] = []

		for (const [key, colKey] of V.GenVote.iterChoiceCols()) {
			if (!choice.choiceConstraints[key]) continue
			const constraint = choice.choiceConstraints[key]
			nodes.push(FB.eq(colKey, constraint as string))
		}

		for (let i = 0; i < choices.length; i++) {
			if (index === i) continue
			const otherChoice = choices[i]
			if (otherChoice.layerId) {
				nodes.push(FB.neq('id', otherChoice.layerId))
			}

			const layer = otherChoice.layerId ? L.toLayer(otherChoice.layerId) : null
			for (const [key, colKey] of V.GenVote.iterChoiceCols()) {
				let value: string

				// don't repeat any values that have already been chosen for columns referencing "explicitely mapped keys", as in  we set a choice constraint for that key
				if (uniqueConstraints.includes(key)) {
					if (layer && layer[colKey]) {
						value = layer[colKey] as string
					} else if (otherChoice.choiceConstraints?.[key]) {
						value = otherChoice.choiceConstraints[key] as string
					} else {
						continue
					}

					nodes.push(FB.neq(colKey, value))
				}
			}
		}

		return FB.and(nodes)
	}
}

export type LayerComponentInput = BaseQueryInput & { column: LC.GroupByColumn }

// A summary of a query's results is fetched in parts, so that a page query sent meanwhile runs between them rather
// than behind all of them.
export type LayersSummaryPart =
	| { type: 'value-counts'; columns: string[] }
	| { type: 'ranges'; columns: string[] }
	| { type: 'constraint-counts' }

export type LayersSummaryPartInput = BaseQueryInput & { part: LayersSummaryPart }

export type ValueCount = { value: string | number | boolean | null; count: number }
export type ValueRange = { min: number; max: number }
// each null when every layer it covers holds null in the column
export type ColumnRange = { results: ValueRange | null; all: ValueRange | null }

export type ConstraintCount = {
	// how many results match the constraint's filter
	matches: number
	// how many layers the constraint alone removes from the results, or null when it isn't applied
	removed: number | null
}

export type LayersSummaryPartResult =
	| { type: 'value-counts'; valueCounts: Record<string, ValueCount[]> }
	| { type: 'ranges'; ranges: Record<string, ColumnRange> }
	// keyed by constraint id. Only filter-entity constraints are counted.
	| { type: 'constraint-counts'; constraintCounts: Record<string, ConstraintCount> }

export type LayersSummary = {
	valueCounts: Record<string, ValueCount[]> | null
	// a column is missing until its range arrives
	ranges: Record<string, ColumnRange>
	constraintCounts: Record<string, ConstraintCount> | null
	complete: boolean
	problems: ConstraintProblem[]
}

export type LayerExistsInput = L.LayerId[]

export type SearchIdsInput = {
	queryString: string
	constraints?: Constraint[]
}

export type LayerItemStatusesInput = BaseQueryInput & { skipWarningsForTags?: LTag.TagId[] }

export type SolveRepeatViolationsInput = LayerItemStatusesInput & {
	// keep their position and teams, such as the item already set as the next layer on the server
	pinnedItemIds?: LL.ItemId[]
	// an item carrying any of these keeps its teams
	noSwapTags?: LTag.TagId[]
	// an item is only swapped when the swapped layer passes these
	poolConstraints?: Constraint[]
	// an edit costs swapCost per swapped item, plus moveCost per pair of items whose order is reversed
	swapCost?: number
	moveCost?: number
	maxNodes?: number
}

export type LayerItemStatuses = {
	present: Set<L.LayerId>

	// descriptors will only be present for an item if the item has a repeat rule violation, or a filter which evaluates to true.
	// This means that, for example, if constraint in question has a filterApplState of 'inverted', none of the returned items will contain descriptors for that constraint. This will need to be changed if we want to return more complex details for evaluated filters
	matchDescriptors: Map<ItemId, MatchDescriptor[]>
	warns: QueueWarning[]
	// constraints that were not checked, because their filters do not lower
	problems: ConstraintProblem[]
}

export type LayerItemStatusesPart = { layerItemStatuses: LayerItemStatuses }

export const LAYER_ITEM_ACTION = z.enum(['add', 'edit'])
export type LayerItemAction = z.infer<typeof LAYER_ITEM_ACTION>

export type BaseQueryInput = {
	constraints?: Constraint[]
	list?: LayerItemsState

	// no cursor or action == repeat rules ignored : we perform a conversion to a layer query cursor
	cursor?: LL.Cursor
	action?: LayerItemAction
}

export function mergeBaseInputs(a: BaseQueryInput, b: BaseQueryInput): BaseQueryInput {
	return {
		...a,
		...b,
		constraints: [...(a.constraints || []), ...(b.constraints || [])],
	}
}

export type ItemIndex = LL.ItemIndex

export function offsetListIndexToItemIndex(state: LayerItemsState, index: LL.ItemIndex): ItemIndex {
	for (const { index: currentIndex, item } of iterItems(state.layerItems)) {
		if (item.type === 'match-history-entry') continue
		return { outerIndex: currentIndex.outerIndex + index.outerIndex, innerIndex: index.innerIndex }
	}
	return { outerIndex: state.layerItems.length, innerIndex: index.innerIndex }
}

// cleaning this shit up is incentive to move to zod 4
export const SpecialItemId = {
	FIRST_LIST_ITEM: 0,
	LAST_LIST_ITEM: 1,
}

export type SpecialItemId = (typeof SpecialItemId)[keyof typeof SpecialItemId]

export const CursorSchema = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('item-relative'),
		itemId: z.union([z.string(), z.literal(SpecialItemId.FIRST_LIST_ITEM), z.literal(SpecialItemId.LAST_LIST_ITEM)]),
		position: z.enum(['before', 'after', 'on']),
	}),
	z.object({
		type: z.literal('index'),
		index: z.object({
			outerIndex: z.number(),
			innerIndex: z.number().nullable(),
		}),
	}),
])

export type Cursor = z.infer<typeof CursorSchema>

export function fromLayerListCursor(state: LayerItemsState, cursor: LL.Cursor): Cursor {
	if (cursor.type === 'index') {
		return {
			type: 'index',
			index: offsetListIndexToItemIndex(state, cursor.index),
		}
	}
	if (cursor.type === 'item-relative') return cursor
	if (cursor.type === 'start') {
		return {
			type: 'item-relative',
			itemId: SpecialItemId.FIRST_LIST_ITEM,
			position: 'before',
		}
	}
	if (cursor.type === 'end') {
		return {
			type: 'item-relative',
			itemId: SpecialItemId.LAST_LIST_ITEM,
			position: 'after',
		}
	}
	assertNever(cursor)
}

export type GenLayerQueueItemsOptions = {
	numToAdd: number
	numVoteChoices: number
	itemType: 'layer' | 'vote'
	baseFilterId?: F.FilterEntityId
}

export function getEditFilterPageBaseInput(filter: F.FilterNode): BaseQueryInput {
	return { constraints: [CB.filterAnon('edited-filter', filter)] }
}

export type RepeatMatchDescriptorField =
	| 'Map'
	| 'Gamemode'
	| 'Layer'
	| 'Size'
	| 'Faction_A'
	| 'Faction_B'
	| 'Unit_A'
	| 'Unit_B'
	| 'UnitMatchup_A'
	| 'UnitMatchup_B'
	| 'Alliance_A'
	| 'Alliance_B'

// describes how a repeat rules has been violated. an item can possibly violate multiple repeat rules.
// written from the described item's point of view: `field`/`layerId` are its own, `source*` belong to the earlier
// item it repeats. under crossTeam the two ends can sit on opposite normalized teams, so the source carries its own
// field rather than borrowing the described item's.
export type RepeatMatchDescriptor = {
	type: 'repeat-rule'
	constraintId: string
	field: RepeatMatchDescriptorField
	itemId?: ItemId
	layerId: L.LayerId
	repeatOffset: number
	// the previous itemId that caused this repeat rule to be violated
	sourceItemId: ItemId
	sourceLayerId: L.LayerId
	sourceField: RepeatMatchDescriptorField
}

// the same match, told from the source item's side, so a consumer highlighting that item reads its own field.
export function repeatDescriptorFromSourcePerspective(descriptor: RepeatMatchDescriptor & { itemId: ItemId }): RepeatMatchDescriptor {
	return {
		...descriptor,
		field: descriptor.sourceField,
		layerId: descriptor.sourceLayerId,
		itemId: descriptor.sourceItemId,
		sourceField: descriptor.field,
		sourceLayerId: descriptor.layerId,
		sourceItemId: descriptor.itemId,
	}
}

// shows whether a filter entity has been matched or not
export type FilterEntityMatchDescriptor = {
	type: 'filter-entity'
	constraintId: string
	itemId?: ItemId
	layerId: L.LayerId
}
// the layer misses the constraint's filter, but matches that filter's miss exemption, so the miss is not indicated
export type FilterEntityMissExemptDescriptor = {
	type: 'filter-entity-miss-exempt'
	constraintId: string
	itemId?: ItemId
	layerId: L.LayerId
}
// the layer's collection is not among the server's installed mods, so the server cannot load it
export type UnsupportedModMatchDescriptor = {
	type: 'installed-mods'
	constraintId: string
	itemId?: ItemId
	layerId: L.LayerId
	collection: string
}
export type MatchDescriptor =
	| RepeatMatchDescriptor
	| FilterEntityMatchDescriptor
	| FilterEntityMissExemptDescriptor
	| UnsupportedModMatchDescriptor

// whether `descriptors` say the layer matched constraint `constraintId`. An exempt miss is still a miss.
export function isConstraintMatched(descriptors: readonly MatchDescriptor[] | undefined, constraintId: string) {
	return !!descriptors?.some((d) => d.constraintId === constraintId && d.type !== 'filter-entity-miss-exempt')
}

export function isMissExempt(descriptors: readonly MatchDescriptor[] | undefined, constraintId: string) {
	return !!descriptors?.some((d) => d.constraintId === constraintId && d.type === 'filter-entity-miss-exempt')
}

export function resolveRepeatedFieldToDescriptorMap(descriptors: MatchDescriptor[], teamParity: number) {
	const violatedFields: Map<keyof L.KnownLayer, RepeatMatchDescriptor> = new Map()
	for (const descriptor of descriptors) {
		if (descriptor.type === 'filter-entity' || descriptor.type === 'filter-entity-miss-exempt' || descriptor.type === 'installed-mods')
			continue
		if (descriptor.type === 'repeat-rule') {
			violatedFields.set(resolveLayerPropertyForRepeatDescriptorField(descriptor, teamParity), descriptor)
			continue
		}
		assertNever(descriptor)
	}
	return violatedFields
}

export function resolveLayerPropertyForRepeatDescriptorField(descriptor: RepeatMatchDescriptor, teamParity: number) {
	switch (descriptor.field) {
		case 'Map':
		case 'Layer':
		case 'Size':
		case 'Gamemode':
			return descriptor.field
		case 'Faction_A':
			return MH.getTeamNormalizedFactionProp(teamParity, 'A')
		case 'Faction_B':
			return MH.getTeamNormalizedFactionProp(teamParity, 'B')
		// a matchup implicates both unit slots, so it reports one descriptor per side and highlights both
		case 'Unit_A':
		case 'UnitMatchup_A':
			return MH.getTeamNormalizedUnitProp(teamParity, 'A')
		case 'Unit_B':
		case 'UnitMatchup_B':
			return MH.getTeamNormalizedUnitProp(teamParity, 'B')
		case 'Alliance_A':
			return MH.getTeamNormalizedAllianceProp(teamParity, 'A')
		case 'Alliance_B':
			return MH.getTeamNormalizedAllianceProp(teamParity, 'B')
		default:
			assertNever(descriptor.field)
	}
}

export function getFactionAndUnitValue(faction: string, unit: string | null | undefined) {
	return faction + '_' + unit || ''
}

export type ItemId = LL.ItemId | number
export type SingleListItem = {
	type: 'single-list-item'
	itemId: LL.ItemId
	layerId: L.LayerId
	tags?: LTag.TagId[]
}

export type VoteListItem = {
	type: 'vote-list-item'
	choices: SingleListItem[]
	voteDecided: boolean
	// the vote ran to an outcome: a winner, or too few votes to pick one. An aborted vote can be run again.
	voteTookPlace: boolean
	itemId: LL.ItemId
	layerId: L.LayerId
}

export type MatchHistoryItem = {
	type: 'match-history-entry'
	layerId: L.LayerId
	itemId: number
}

export type LayerItem = SingleListItem | VoteListItem | MatchHistoryItem

{
	const _ = {} as LayerItem satisfies LL.SparseItem
	const _id = _.itemId satisfies ItemId
}

export type LayerItemsState = {
	layerItems: OrderedLayerItems
	firstLayerItemParity: number
}
export function initLayerItemsState(): LayerItemsState {
	return {
		layerItems: [],
		firstLayerItemParity: 0,
	}
}

export function resolveId(item: LayerItem | ItemId) {
	if (typeof item === 'string' || typeof item === 'number') return item
	if (item.type === 'match-history-entry') {
		return item.itemId
	}
	return item.itemId
}

export type OrderedLayerItems = LayerItem[]
export function isVoteListitem(item: LayerItem): item is VoteListItem {
	if (item.type === 'match-history-entry') return false
	return LL.isVoteItem(item)
}

export function isLayerListItem(item: LayerItem): item is SingleListItem | VoteListItem {
	return item.type === 'single-list-item' || item.type === 'vote-list-item'
}
export function isLayerListItemId(itemId: ItemId | SpecialItemId): itemId is LL.ItemId {
	return typeof itemId === 'string'
}

export function coalesceLayerItems(item: LayerItem) {
	return isVoteListitem(item) ? item.choices : [item]
}

export type LayerItemsIterResult = { index: ItemIndex; item: LayerItem }
export const iterItems = LL.iterItems

export function findItemById(items: LayerItem[], itemId: ItemId | SpecialItemId): LayerItemsIterResult | undefined {
	if (itemId === SpecialItemId.FIRST_LIST_ITEM) {
		return Gen.find(LL.iterItems(items), ({ item }) => item.type === 'single-list-item' || item.type === 'vote-list-item')
	}
	if (itemId === SpecialItemId.LAST_LIST_ITEM) {
		return Gen.find(
			LL.iterItems(items, { reverse: true }),
			({ item }) => item.type === 'single-list-item' || item.type === 'vote-list-item',
		)
	}

	return LL.findItemById(items, itemId)
}

// export function findItemByCursor(items: LayerItem[], cursor: Cursor): LayerItemsIterResult | undefined {
// 	if (cursor.type === 'item-relative') {
// 	}
// 	for (const res of IterItems(items)) {
// 		if (res.item.id === cursor.id) {
// 			return res
// 		}
// 	}
// 	return undefined
// }

export type SerialLayerItem = string
export function fromSerial(id: SerialLayerItem | LayerItem): LayerItem {
	if (typeof id === 'string') {
		const json = atob(id)
		return JSON.parse(json)
	}
	return id
}

export function resolveLayerItemsState(layerList: LL.List, history: MH.MatchDetails[]): LayerItemsState {
	const layerItems: OrderedLayerItems = []
	const firstLayerItemParity = history[0]?.ordinal ?? 0
	for (const entry of history) {
		layerItems.push(getLayerItemForMatchHistoryEntry(entry))
	}

	for (const item of layerList) {
		layerItems.push(getItemForLayerListItem(item))
	}

	return { layerItems, firstLayerItemParity }
}

// mirrors LL.splice with small changes
export function splice(list: LayerItem[], index: ItemIndex, deleteCount: number, ...items: LayerItem[]) {
	if (index.innerIndex !== null) {
		const parentItem = list[index.outerIndex]
		if (!isVoteListitem(parentItem)) throw new Error('Cannot splice non-vote item index on a vote choice')

		const newItems = Gen.map(iterItems(...items), (res) => res.item)
		const newSingleItems = Gen.filter(newItems, (item) => !isVoteListitem(item)) as Generator<SingleListItem>

		parentItem.choices.splice(index.innerIndex, deleteCount, ...newSingleItems)
		if (parentItem.choices.length === 0) {
			list.splice(index.outerIndex, 1)
		}
		if (parentItem.choices.length === 1) {
			// only one choice left, just make this a regular item
			const regularItem: LayerItem = {
				type: 'single-list-item',
				itemId: parentItem.itemId,
				layerId: parentItem.layerId,
			}
			list.splice(index.outerIndex, 1, regularItem)
		}
		if (!parentItem.voteDecided) {
			parentItem.layerId = parentItem.choices[0].layerId
		}
	} else {
		list.splice(index.outerIndex, deleteCount, ...items)
	}
}

export function resolveCursorIndex(orderedItemsState: LayerItemsState, cursor: Cursor): ItemIndex | null {
	const orderedItems = orderedItemsState.layerItems

	if (cursor.type === 'item-relative') {
		const { index } = Obj.destrNullable(findItemById(orderedItems, cursor.itemId))
		if (!index) {
			if (cursor.itemId === SpecialItemId.FIRST_LIST_ITEM || cursor.itemId === SpecialItemId.LAST_LIST_ITEM) {
				return { outerIndex: orderedItems.length, innerIndex: null }
			}
			return null
		}
		if (cursor.position === 'after') return LL.shiftIndex(index, 1)
		return index
	}

	if (cursor.type === 'index') {
		return cursor.index
	}

	assertNever(cursor)
}

export function resolveTeamParityForCursor(state: LayerItemsState, cursor: Cursor) {
	// if (!input.cursor)  return
	const index = resolveCursorIndex(state, cursor)
	return MH.getTeamParityForOffset({ ordinal: state.firstLayerItemParity }, index?.outerIndex ?? 0)
}

// The items a later item's repeat rules look back at. A vote that has not taken place may still play any of its
// choices, so every choice counts.
export function getLookbackItems(item: LayerItem): readonly LayerItem[] {
	return item.type === 'vote-list-item' && !item.voteTookPlace ? item.choices : [item]
}

// A seeding or training layer ends lookback, whether played or queued: nothing before it counts as a repeat of
// anything after it. A vote ends lookback only when every layer it may still play is one.
export function isLookbackTerminatingLayerItem(item: LayerItem, parse: (layerId: L.LayerId) => L.UnvalidatedLayer = L.toLayer): boolean {
	return getLookbackItems(item).every((lookbackItem) => L.isSeedingOrTrainingLayer(parse(lookbackItem.layerId)))
}

export function getAllLayerIds(items: OrderedLayerItems) {
	const ids: L.LayerId[] = []
	for (const { item } of iterItems(...items)) {
		ids.push(item.layerId)
	}
	return ids
}

export function getItemForLayerListItem(item: LL.Item): LayerItem {
	if (LL.isVoteItem(item)) {
		const voteDecided = item.endingVoteState?.code === 'ended:winner'
		return {
			type: 'vote-list-item',
			itemId: item.itemId,
			voteDecided,
			voteTookPlace: voteDecided || item.endingVoteState?.code === 'ended:insufficient-votes',
			layerId: item.layerId,
			choices: item.choices.map((choice) => ({
				type: 'single-list-item',
				itemId: choice.itemId,
				layerId: choice.layerId,
				tags: choice.tags,
			})),
		}
	}
	return {
		type: 'single-list-item',
		itemId: item.itemId,
		layerId: item.layerId,
		tags: item.tags,
	}
}

// A vote item holds no tags of its own, so it inherits them from the choice it currently stands for -- the one whose
// layer its warnings are about.
export function getTags(item: LayerItem): LTag.TagId[] | undefined {
	if (item.type === 'match-history-entry') return undefined
	if (item.type === 'vote-list-item') return item.choices.find((choice) => choice.layerId === item.layerId)?.tags
	return item.tags
}

export function getLayerItemForMatchHistoryEntry(entry: MH.MatchDetails): LayerItem {
	return {
		type: 'match-history-entry',
		itemId: entry.historyEntryId,
		layerId: entry.layerId,
	}
}

// whether statuses computed for `statusesFor` hold for the item as `current` has it: the item holds the same layers in
// both. An item just edited or added is not covered until the next status query answers.
export function statusesCoverItem(statusesFor: LayerItemsState | null, current: LayerItemsState, itemId: ItemId): boolean {
	if (!statusesFor) return false
	if (statusesFor === current) return true
	const layersOf = (items: OrderedLayerItems) => {
		const { item } = Obj.destrNullable(LL.findItemById(items, itemId))
		if (!item) return undefined
		return isVoteListitem(item) ? item.choices.map((choice) => choice.layerId).join(',') : item.layerId
	}
	const layers = layersOf(current.layerItems)
	return layers !== undefined && layers === layersOf(statusesFor.layerItems)
}

export function getParityForLayerItem(state: LayerItemsState, item: LayerItem | string) {
	if (!state.layerItems) return 0
	const itemId = typeof item === 'string' ? item : item.itemId
	const { index } = Obj.destrNullable(LL.findItemById(state.layerItems, itemId))
	if (isNullOrUndef(index)) {
		console.warn('Item not found when getting parity, setting 0 instead', item)
		return 0
	}
	const parity = index.outerIndex + (state.firstLayerItemParity ?? 0)
	return parity
}

/**
 * Gets the query context for editing a particular layer item
 */
// export function getQueryCursorForLayerItem(
// 	_item: ParentVoteItem | LayerItem | SerialLayerItem,
// 	action: LayerItemCursorAction,
// ): Cursor {
// 	const itemId = typeof _item === 'string' ? _item : isParentVoteItem(_item) ? _item.parentItemId : toSerial(_item)
// 	return {
// 		type: 'id',
// 		action: action,
// 		itemId,
// 	}
// }

export function getQueryCursorForItemIndex(index: ItemIndex): Cursor {
	return {
		type: 'index',
		index,
	}
}

export const LayerTableConfigSchema = z.object({
	orderedColumns: z
		.array(
			z.object({
				name: z.string().meta(SDoc.of({ label: t('Name') })),
				visible: z
					.boolean()
					.optional()
					.meta(SDoc.of({ label: t('Visible'), description: t('default true') })),
			}),
		)
		.meta(SDoc.of({ label: t('Ordered Columns') })),
	defaultSortBy: LayersQuerySortSchema.meta(SDoc.of({ label: t('Default Sort') })),
	// must stay bidirectionally codec-able (no z.preprocess/one-way transforms): the settings system round-trips
	// GlobalSettings through .encode() for the editor form, which throws on a unidirectional transform
	extraLayerSelectMenuItems: z
		.array(F.EditableCompNodeSchema)
		.optional()
		.meta(SDoc.of({ label: t('Extra Layer Select Menu Items'), opaque: true })),
})

export type LayerTableConfig = z.infer<typeof LayerTableConfigSchema>

export type EffectiveColumnAndTableConfig = LayerTableConfig & LC.EffectiveColumnConfig

export function getDefaultColVisibilityState(cfg: EffectiveColumnAndTableConfig): VisibilityState {
	const res = Object.fromEntries(
		Object.values(cfg.defs).map((col) => {
			const colDef = cfg.orderedColumns.find((c) => c.name === col.name)
			const visible = colDef ? (colDef.visible ?? true) : false
			return [col.name, visible]
		}),
	)
	return res
}

export const FILTER_APPLICATION = z.enum(['regular', 'inverted', 'disabled'])
export type FilterApplicationState = z.infer<typeof FILTER_APPLICATION>
export type FilterApplication = { filterId: F.FilterEntityId; applyAs: FilterApplicationState }
export const INDICATOR_STATE = z.enum(['regular', 'inverted', 'disabled', 'both'])
export type IndicatorState = z.infer<typeof INDICATOR_STATE>

export type ExtraQueryFiltersState = {
	extraFilters: Set<F.FilterEntityId>
}

export type ExtraQueryFiltersStore = ExtraQueryFiltersState

export function getSeed() {
	const bytes = crypto.getRandomValues(new Uint8Array(8))
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export type QueueWarning = {
	itemId: ItemId
} & (
	| {
			type: 'repeat-rule-violation-warning'
			descriptors: RepeatMatchDescriptor[]
	  }
	| {
			type: 'filter-entity-warning'
			matched: boolean
			constraintId: string
	  }
	| {
			type: 'unsupported-mod-warning'
			collection: string
			constraintId: string
	  }
)

// A repeat violation is the same one as before iff the same pair of items still trips the same rule. Neither the offset
// between them nor the descriptor's field belongs in the key: an item added or deleted ahead of the pair changes the
// offset, and shifts both items by one index, which flips the parity a Faction/Alliance rule normalizes its team slot
// by. Both move without the pair repeating anything it was not repeating before.
function repeatViolationKey(itemId: ItemId, descriptor: RepeatMatchDescriptor) {
	return `${itemId}:${descriptor.constraintId}:${descriptor.sourceItemId}`
}

// The warnings an edit session is answerable for: those on items it touched, plus repeat violations it created between
// items it did not. A deletion or a move can push two layers within a rule's window without either being edited, so the
// second case is found by diffing against the warnings the saved queue would raise on its own.
//
// A null baseline means the saved queue's warnings are not known yet, and nothing can be attributed, so everything is
// reported rather than silently dropped.
export function filterEditInducedWarnings(
	warns: QueueWarning[],
	baselineWarns: QueueWarning[] | null,
	list: LL.List,
	mutations: ItemMut.Mutations,
): QueueWarning[] {
	if (!baselineWarns) return warns

	// a vote's choices warn in their own right, but only the vote itself is recorded as mutated
	const editedItemIds = ItemMut.getAllMutationIds(mutations)
	for (const item of list) {
		if (!LL.isVoteItem(item) || !editedItemIds.has(item.itemId)) continue
		for (const choice of item.choices) editedItemIds.add(choice.itemId)
	}

	const baselineKeys = new Set<string>()
	for (const warn of baselineWarns) {
		if (warn.type !== 'repeat-rule-violation-warning') continue
		for (const descriptor of warn.descriptors) baselineKeys.add(repeatViolationKey(warn.itemId, descriptor))
	}

	const induced: QueueWarning[] = []
	for (const warn of warns) {
		const itemWasEdited = typeof warn.itemId === 'string' && editedItemIds.has(warn.itemId)
		if (warn.type === 'filter-entity-warning' || warn.type === 'unsupported-mod-warning') {
			if (itemWasEdited) induced.push(warn)
		} else if (warn.type === 'repeat-rule-violation-warning') {
			if (itemWasEdited) {
				induced.push(warn)
				continue
			}
			const newDescriptors = warn.descriptors.filter((d) => !baselineKeys.has(repeatViolationKey(warn.itemId, d)))
			if (newDescriptors.length > 0) induced.push({ ...warn, descriptors: newDescriptors })
		} else assertNever(warn)
	}
	return induced
}

export type Ctx = CS.Ctx & LE.Ctx & CS.Log & F.Ctx & LC.Ctx.Generation
export const CtxDef = CD.mergeDefs([LE.CtxDef, CS.LogDef, F.CtxDef, LC.Ctx.GenerationDef], { name: 'layerQuery' })
