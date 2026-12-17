/**
 * Draws a server's next queue item when its queue runs out. SLM's built-in generator does it unless the server's
 * `queue.mainPool.generator` setting hands it to a plugin that registered a generator for the server (see
 * src/models/layer-generation.models.ts). A plugin's generator that throws, times out, returns an invalid result or
 * stops is replaced by the built-in generator for that draw, and the caller reports the failure.
 */
import * as Obj from '@/lib/object-utils'
import * as Prom from '@/lib/promise-utils'
import * as Rx from '@/lib/rxjs'
import { assertNever } from '@/lib/type-guards'
import type * as CS from '@/models/context-shared.models'
import * as F from '@/models/filter.models'
import * as LGEN from '@/models/layer-generation.models'
import type * as LQY from '@/models/layer-queries.models'
import type * as LQ from '@/models/layer-queue.models'
import * as L from '@/models/layer.models'
import type * as MH from '@/models/match-history.models'
import * as ATTRS from '@/models/otel-attrs.models'
import type * as PLG from '@/models/plugins.models'
import * as V from '@/models/vote.models'
import { initModule } from '@/server/logger'
import * as LayerQueries from '@/systems/layer-queries.server'
import * as LayerQueriesShared from '@/systems/layer-queries.shared'
import type * as PluginsSys from '@/systems/plugins.server'

const module = initModule('layer-generation')
let log!: CS.Logger

export function setup() {
	log = module.getLogger()
}

/** A plugin's generator. `ctx.signal` aborts when the generator runs out of time or the plugin stops. */
export type Generator = (ctx: PluginsSys.ServerCtx<any>, input: LGEN.Input) => Promise<LGEN.Result>

type Registration = { ctx: PluginsSys.ServerCtx<any>; generate: Generator }

const registrations = new Map<string, Map<PLG.PluginId, Registration>>()

/** Emits after every registration and unregistration. */
export const registrationsChanged$ = new Rx.Subject<void>()

/**
 * Registers the plugin's generator for the ctx's server, replacing one it registered before. The registration ends
 * with the ctx, or when the returned function is called.
 */
export function register(ctx: PluginsSys.ServerCtx<any>, generate: Generator): () => void {
	let forServer = registrations.get(ctx.serverId)
	if (!forServer) {
		forServer = new Map()
		registrations.set(ctx.serverId, forServer)
	}
	const reg: Registration = { ctx, generate }
	forServer.set(ctx.plugin.id, reg)
	registrationsChanged$.next()
	const unregister = () => {
		const current = registrations.get(ctx.serverId)
		if (current?.get(ctx.plugin.id) !== reg) return
		current.delete(ctx.plugin.id)
		if (current.size === 0) registrations.delete(ctx.serverId)
		registrationsChanged$.next()
	}
	ctx.cleanup.push(unregister)
	return unregister
}

/** Drops every generator the plugin registered, on any server. */
export function unregisterPlugin(pluginId: PLG.PluginId) {
	let changed = false
	for (const [serverId, forServer] of registrations) {
		if (!forServer.delete(pluginId)) continue
		changed = true
		if (forServer.size === 0) registrations.delete(serverId)
	}
	if (changed) registrationsChanged$.next()
}

/** The plugins with a generator registered for the server, sorted by id. */
export function registeredPlugins(serverId: string): PLG.PluginId[] {
	return [...(registrations.get(serverId)?.keys() ?? [])].toSorted()
}

/** The servers the plugin has a generator registered for. */
export function serverIdsFor(pluginId: PLG.PluginId): string[] {
	return [...registrations].flatMap(([serverId, forServer]) => (forServer.has(pluginId) ? [serverId] : []))
}

export type Failure = { pluginId: PLG.PluginId; reason: LGEN.GeneratorFailure; detail?: string }

export type Generated = {
	result: LGEN.DefaultResult
	/** The plugin whose generator drew the result. Null for the built-in generator. */
	pluginId: PLG.PluginId | null
	/** Set when the setting chose a plugin, and the built-in generator ran in its place. */
	failure: Failure | null
}

type GenerateCtx = MH.Ctx & LQ.Ctx & { serverId: string }

export function owner(serverId: string, setting: LGEN.GeneratorSetting): LGEN.Owner {
	return LGEN.resolveOwner(setting, registeredPlugins(serverId))
}

export async function generate(ctx: GenerateCtx, setting: LGEN.GeneratorSetting, input: LGEN.Input): Promise<Generated> {
	const chosen = owner(ctx.serverId, setting)
	if (chosen.type === 'builtin') {
		const failure: Failure | null =
			chosen.reason === 'unavailable' && setting.type === 'plugin' ? { pluginId: setting.pluginId, reason: 'unavailable' } : null
		return { result: await generateDefault(ctx, input), pluginId: null, failure }
	}
	const reg = registrations.get(ctx.serverId)!.get(chosen.pluginId)!
	const res = await runPluginGenerator(reg, input)
	if (res.code === 'ok') return { result: res.result, pluginId: chosen.pluginId, failure: null }
	const failure: Failure = { pluginId: chosen.pluginId, reason: res.reason, detail: res.detail }
	log.warn({ [ATTRS.Plugin.ID]: chosen.pluginId }, "plugin %s's generator was passed over: %s", chosen.pluginId, res.detail ?? res.reason)
	return { result: await generateDefault(ctx, input), pluginId: null, failure }
}

async function runPluginGenerator(
	reg: Registration,
	input: LGEN.Input,
): Promise<{ code: 'ok'; result: LGEN.DefaultResult } | { code: 'err'; reason: LGEN.GeneratorFailure; detail?: string }> {
	const timeout = AbortSignal.timeout(LGEN.GENERATOR_TIMEOUT_MS)
	const signal = Prom.anySignal(reg.ctx.signal, timeout)!
	let result: LGEN.Result
	try {
		// a copy, so a generator that edits its input cannot change what the built-in generator draws from after it
		result = await Prom.raceAbort(reg.generate({ ...reg.ctx, signal }, Obj.deepClone(input)), signal)
	} catch (err) {
		if (reg.ctx.signal.aborted) return { code: 'err', reason: 'unavailable' }
		if (timeout.aborted) return { code: 'err', reason: 'timeout' }
		return { code: 'err', reason: 'error', detail: err instanceof Error ? err.message : String(err) }
	}
	const invalid = await invalidResultReason(reg.ctx, result, input)
	if (invalid) return { code: 'err', reason: 'invalid-result', detail: invalid }
	switch (result.type) {
		case 'layer':
			return {
				code: 'ok',
				result: {
					type: 'layer',
					layerId: result.layerId,
					consumedRequestIds: result.consumedRequestIds ?? [],
					problems: result.problems ?? [],
				},
			}
		case 'vote':
			return { code: 'ok', result: { type: 'vote', layerIds: result.layerIds, problems: result.problems ?? [] } }
		default:
			assertNever(result)
	}
}

// A plugin is typed against the api, not checked by it, so the result is checked here as unknown input.
async function invalidResultReason(ctx: MH.Ctx & LQ.Ctx, result: LGEN.Result, input: LGEN.Input): Promise<string | undefined> {
	const r = result as unknown
	if (typeof r !== 'object' || r === null || !('type' in r)) return 'the result is not an object with a type'
	let layerIds: unknown[]
	switch (r.type) {
		case 'layer': {
			if (!('layerId' in r)) return 'the result has no layerId'
			layerIds = [r.layerId]
			const consumed = 'consumedRequestIds' in r ? r.consumedRequestIds : undefined
			if (consumed !== undefined) {
				if (!Array.isArray(consumed)) return 'consumedRequestIds is not an array'
				const pending = new Set(input.layerRequests.map((request) => request.itemId))
				const unknown = consumed.filter((id) => !pending.has(id as string))
				if (unknown.length > 0) return `consumedRequestIds names requests that are not pending: ${unknown.join(', ')}`
			}
			break
		}
		case 'vote': {
			if (!('layerIds' in r) || !Array.isArray(r.layerIds)) return 'the result has no layerIds array'
			layerIds = r.layerIds
			if (layerIds.length < LGEN.MIN_VOTE_CHOICES) return `a vote needs at least ${LGEN.MIN_VOTE_CHOICES} choices`
			if (new Set(layerIds).size !== layerIds.length) return 'a vote repeats a layer'
			break
		}
		default:
			return `unknown result type ${JSON.stringify(r.type)}`
	}
	const notIds = layerIds.filter((id) => typeof id !== 'string' && typeof id !== 'number')
	if (notIds.length > 0) return `${JSON.stringify(notIds[0])} is not a layer id`
	const res = await LayerQueriesShared.layerExists({ ctx: await LayerQueries.resolveLayerQueryCtx(ctx), input: layerIds as L.LayerId[] })
	const unknown = res.results.filter((r) => !r.exists).map((r) => r.id)
	if (unknown.length > 0) return `unknown layer ${unknown.join(', ')}`
}

/**
 * The built-in generator. A pending layer request outranks a vote: the requested layer is generated on its own. A
 * vote has one choice per map, and becomes a single layer when the repeat rules leave fewer than 2 maps.
 */
export async function generateDefault(ctx: MH.Ctx & LQ.Ctx, input: LGEN.Input): Promise<LGEN.DefaultResult> {
	const layerCtx = await LayerQueries.resolveLayerQueryCtx(ctx)
	let layer = input.layerRequests.length > 0 || !input.vote ? await generateLayer(layerCtx, input, input.constraints) : null
	if (input.vote && !layer?.consumedRequestIds.length) {
		const vote = await generateVoteChoices(layerCtx, input)
		if (vote.layerIds.length >= LGEN.MIN_VOTE_CHOICES) return { type: 'vote', layerIds: vote.layerIds, problems: vote.problems }
		log.warn('only %d map(s) available for a generated vote, generating a single layer instead', vote.layerIds.length)
	}
	layer ??= await generateLayer(layerCtx, input, input.constraints)
	return { type: 'layer', ...layer }
}

// Draws a single layer, folding in whatever layer requests fit. A configured filter that cannot be applied is left
// out of the draw and reported in `problems`. Falls back to dropping the repeat rules, and then to
// L.defaultLayerId(), rather than leave the queue empty.
async function generateLayer(
	layerCtx: LQY.Ctx,
	input: LGEN.Input,
	constraints: LQY.Constraint[],
): Promise<{ layerId: L.LayerId; consumedRequestIds: string[]; problems: LQY.ConstraintProblem[] }> {
	const fallback = { layerId: L.defaultLayerId(), consumedRequestIds: [] as string[], problems: [] }
	try {
		const res = await LayerQueriesShared.generateWithBackburner({
			ctx: layerCtx,
			input: {
				constraints,
				templates: input.layerRequests,
				list: input.list,
				cursor: { type: 'start' },
				action: 'add',
				seed: input.seed,
			},
		})
		for (const [itemId, errors] of Object.entries(res.templateErrors)) {
			log.warn(
				'layer request %s cannot be applied and was skipped:\n%s',
				itemId,
				errors.map((error) => F.describeNodeValidationError(error)).join('\n'),
			)
		}
		if (res.layer) return { layerId: res.layer.id, consumedRequestIds: res.consumedItemIds, problems: res.problems }
		const noDnrConstraints = constraints.filter((c) => c.type !== 'do-not-repeat')
		if (noDnrConstraints.length < constraints.length) {
			log.info('no layers found with do-not-repeat constraints applied, retrying without')
			return await generateLayer(layerCtx, input, noDnrConstraints)
		}
		log.warn(`No layers found for constraints: %o`, { constraints })
		return fallback
	} catch (e) {
		log.error(e, 'Error generating layer')
		return fallback
	}
}

// Draws up to V.DEFAULT_NUM_CHOICES layers, each on a different map. Unlike generateLayer it never drops the repeat
// rules, so it can return fewer choices than asked for.
async function generateVoteChoices(
	layerCtx: LQY.Ctx,
	input: LGEN.Input,
): Promise<{ layerIds: L.LayerId[]; problems: LQY.ConstraintProblem[] }> {
	try {
		const res = await LayerQueriesShared.genVote({
			ctx: layerCtx,
			input: {
				constraints: input.constraints,
				list: input.list,
				cursor: { type: 'start' },
				action: 'add',
				choices: Array.from({ length: V.DEFAULT_NUM_CHOICES }, () => V.GenVote.initChoice()),
				uniqueConstraints: ['Map'],
				seed: input.seed,
			},
		})
		if (res.code !== 'ok') {
			log.error(`Invalid choices when generating vote: %o`, { cause: res.choices })
			return { layerIds: [], problems: [] }
		}
		return { layerIds: res.chosenLayers.flatMap((layer) => (layer ? [layer.id] : [])), problems: res.problems }
	} catch (e) {
		log.error(e, 'Error generating vote')
		return { layerIds: [], problems: [] }
	}
}
