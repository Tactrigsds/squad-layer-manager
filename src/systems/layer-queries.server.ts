import { z } from '@/lib/zod'
import * as CB from '@/models/constraint-builders.models'
import * as CS from '@/models/context-shared.models'
import * as F from '@/models/filter.models'
import * as LC from '@/models/layer-columns.models'
import type * as LE from '@/models/layer-engine.models'
import * as LQY from '@/models/layer-queries.models'
import type * as LQ from '@/models/layer-queue.models'
import * as L from '@/models/layer.models'
import type * as MH from '@/models/match-history.models'
import * as SETTINGS from '@/models/settings.models'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as FilterEntity from '@/systems/filter-entity.server'
import * as LayerEngine from '@/systems/layer-engine.server'
import * as LayerQueriesShared from '@/systems/layer-queries.shared'
import * as LayerQueue from '@/systems/layer-queue.server'
import * as MatchHistory from '@/systems/match-history.server'
import * as Settings from '@/systems/settings.server'
import * as SquadServer from '@/systems/squad-server.server'

const module = initModule('layer-queries')
let log!: CS.Logger
const orpcBase = getOrpcBase(module)

export function setup() {
	log = module.getLogger()
}

export const router = {
	getLayerInfo: orpcBase.input(z.object({ layerId: L.LayerIdSchema })).handler(async ({ context: ctx, input }) => {
		const lqContext = { ...ctx, ...(await resolveLayerEngineContext()) }
		return await LayerQueriesShared.getLayerInfo({ ctx: lqContext, input })
	}),

	// A page of the layer table for a caller without the engine, such as an MCP or REST client. The web app queries
	// the engine in its own worker.
	queryLayers: orpcBase
		.input(
			z.object({
				filter: F.FilterNodeSchema.optional().describe('Return only layers this filter matches.'),
				serverId: z
					.string()
					.optional()
					.describe("Judge each layer against this server's layer pool and repeat rules, and report the result on the layer."),
				position: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						'With serverId: the queue position the layer would be added at, from 0. Repeat rules are judged there. Defaults to the end of the queue.',
					),
				inPool: z.boolean().default(false).describe("With serverId: return only layers in the server's layer pool."),
				noRepeats: z.boolean().default(false).describe('With serverId: return only layers that break no repeat rule at `position`.'),
				sort: LQY.LayersQuerySortSchema.optional(),
				pageIndex: z.number().int().nonnegative().default(0),
				pageSize: z.number().int().min(1).max(100).default(LQY.DEFAULT_PAGE_SIZE),
			}),
		)
		.handler(async ({ context: ctx, input }) => {
			const constraints: LQY.Constraint[] = []
			if (input.filter) constraints.push(CB.filterAnon('filter', input.filter))
			let list: LQY.LayerItemsState | undefined
			let poolConstraintId: string | undefined
			if (input.serverId !== undefined) {
				const ctxRes = await SquadServer.tryCtx(ctx, input.serverId)
				if (ctxRes.code !== 'ok') return ctxRes
				const settings = SquadServer.getServerState(ctxRes.ctx).settings
				const pool = SETTINGS.getPoolFilterConstraint(settings, { applyAs: input.inPool ? 'regular' : 'disabled' })
				if (pool) {
					constraints.push(pool)
					poolConstraintId = pool.id
				}
				Settings.repeatRulesFor(settings).forEach((rule, index) => {
					constraints.push(
						CB.repeatRule(SETTINGS.getRepeatRuleConstraintId('mainPool', index), rule, {
							filterApplState: input.noRepeats ? 'inverted' : 'disabled',
						}),
					)
				})
				list = await resolveLayerItemsState(ctxRes.ctx)
			}
			const queryCtx: LQY.Ctx = {
				...ctx,
				log,
				...(await resolveLayerEngineContext()),
				filters: FilterEntity.state.filters,
				generationConfig: Settings.GLOBAL_SETTINGS.layerGeneration,
			}
			const queryInput: LQY.LayersQueryInput = {
				constraints,
				list,
				cursor:
					list &&
					(input.position === undefined
						? { type: 'end' }
						: { type: 'index', index: { outerIndex: input.position, innerIndex: null } }),
				action: list && 'add',
				sort: input.sort ?? null,
				pageIndex: input.pageIndex,
				pageSize: input.pageSize,
			}
			for await (const part of LayerQueriesShared.queryLayersStreamed({ ctx: queryCtx, input: queryInput })) {
				if (part.code !== 'layers-page') continue
				const poolIndex = constraints.findIndex((c) => c.id === poolConstraintId)
				const poolMode =
					poolIndex === -1 ? undefined : (constraints[poolIndex] as Extract<LQY.Constraint, { type: 'filter-entity' }>).poolFilterMode
				const layers = part.layers.map(({ id, constraints: results, matchDescriptors, ...columns }) => ({
					layerId: id,
					...columns,
					...(list && {
						// null when the server has no pool filter
						inPool: poolMode === undefined || results[poolIndex] === null ? null : results[poolIndex] === (poolMode === 'include'),
						repeats: matchDescriptors.flatMap((d) =>
							d.type === 'repeat-rule'
								? [{ field: d.field, repeatOffset: d.repeatOffset, sourceItemId: d.sourceItemId, sourceLayerId: d.sourceLayerId }]
								: [],
						),
					}),
				}))
				return { code: 'ok' as const, layers, totalCount: part.totalCount, pageCount: part.pageCount, problems: part.problems }
			}
			throw new Error('the layer query yielded no page')
		}),

	// the distinct values of a layer column among the layers a filter matches, with the number of layers holding each
	listColumnValues: orpcBase
		.input(
			z.object({
				column: z
					.string()
					.describe(
						'A layer column, such as Map, Gamemode, Faction_1, Unit_1, Alliance_1, Vehicle_1 or VehicleType_1. _1 and _2 name the team.',
					),
				filter: F.FilterNodeSchema.optional().describe('Count only layers this filter matches.'),
			}),
		)
		.handler(async ({ context: ctx, input }) => {
			const queryCtx = await resolveAnonLayerQueryCtx(ctx)
			const res = await LayerQueriesShared.queryLayersSummaryPart({
				ctx: queryCtx,
				input: {
					constraints: input.filter ? [CB.filterAnon('filter', input.filter)] : [],
					part: { type: 'value-counts', columns: [input.column] },
				},
			})
			if (res.code !== 'ok') return { ...res, msg: `${input.column} is not a layer column whose values can be listed.` }
			if (res.result.type !== 'value-counts') throw new Error('the summary part answered with another type')
			return { code: 'ok' as const, values: res.result.valueCounts[input.column], problems: res.problems }
		}),

	listMaps: orpcBase
		.input(
			z.object({
				search: z
					.string()
					.optional()
					.describe('Return only layers whose map or layer name contains this text. Case, spaces and punctuation are ignored.'),
			}),
		)
		.handler(({ input }) => {
			const needle = input.search && searchKey(input.search)
			const byMap = new Map<string, { layer: string; gamemode: string; version: string | null; size: string }[]>()
			for (const config of L.StaticLayerComponents.mapLayers) {
				if (needle && !searchKey(config.Layer).includes(needle) && !searchKey(config.Map).includes(needle)) continue
				let layers = byMap.get(config.Map)
				if (!layers) byMap.set(config.Map, (layers = []))
				layers.push({ layer: config.Layer, gamemode: config.Gamemode, version: config.LayerVersion, size: config.Size })
			}
			return { code: 'ok' as const, maps: [...byMap].map(([map, layers]) => ({ map, layers })) }
		}),
}

function searchKey(text: string) {
	return text.toLowerCase().replace(/[^a-z0-9]/g, '')
}

export async function resolveLayerQueryCtx<Ctx extends MH.Ctx & LQ.Ctx>(ctx: Ctx): Promise<Ctx & LQY.Ctx> {
	return {
		...ctx,
		log,
		...(await resolveLayerEngineContext()),
		filters: FilterEntity.state.filters,
		generationConfig: Settings.GLOBAL_SETTINGS.layerGeneration,
	}
}

// for evaluating anonymous filters against explicit layer ids, with no queue or match-history attachment
// (getLayersOutOfPool only reads the engine and the filter entities)
export async function resolveAnonLayerQueryCtx<Ctx extends object>(ctx: Ctx): Promise<Ctx & LayerQueriesShared.QueryCtx> {
	return { ...ctx, ...(await resolveLayerEngineContext()), filters: FilterEntity.state.filters }
}

export async function resolveLayerItemsState(ctx: MH.Ctx & LQ.Ctx & CS.AbortSignal): Promise<LQY.LayerItemsState> {
	return LQY.resolveLayerItemsState(LayerQueue.getSavedQueue(ctx), await MatchHistory.getRecentMatches(ctx))
}

async function resolveLayerEngineContext(): Promise<LE.Ctx> {
	return {
		...CS.init(),
		engine: await LayerEngine.getEngine(),
		// derived from the extra columns the layer data shipped with, and memoized on them, so every request shares
		// one config object
		effectiveColsConfig: LC.getEffectiveColumnConfig(),
	}
}
