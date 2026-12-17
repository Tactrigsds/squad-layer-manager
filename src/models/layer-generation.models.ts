/**
 * Who generates a server's next layer or vote when its queue runs out: SLM's built-in generator, or a plugin that
 * registered one for the server. `queue.mainPool.generator` in the server settings decides, through resolveOwner.
 * The registry and the generation itself are kept in src/systems/layer-generation.server.ts.
 */
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import type * as F from '@/models/filter.models'
import type * as LQY from '@/models/layer-queries.models'
import type * as L from '@/models/layer.models'
import { t } from '@/models/messages.models'
import * as PLG from '@/models/plugins.models'
import * as SDoc from '@/models/schema-docs.models'

/**
 * `auto` hands generation to the one plugin that registered a generator for the server, and keeps the built-in
 * generator when none or several have. `builtin` always keeps it, and `plugin` names the plugin that generates.
 *
 * Open: new members may be added without a breaking plugin API bump (see API_VERSION).
 */
export const GeneratorSettingSchema = z
	.discriminatedUnion('type', [
		z.object({ type: z.literal('auto').meta(SDoc.of({ label: t('Type') })) }),
		z.object({ type: z.literal('builtin').meta(SDoc.of({ label: t('Type') })) }),
		z.object({
			type: z.literal('plugin').meta(SDoc.of({ label: t('Type') })),
			pluginId: PLG.PluginIdSchema.meta(SDoc.of({ label: t('Plugin') })),
		}),
	])
	.meta(SDoc.of({ options: { auto: t('Automatic'), builtin: t('SLM'), plugin: t('A plugin') } }))
export type GeneratorSetting = z.infer<typeof GeneratorSettingSchema>

/**
 * The generator that runs, and for the built-in one why it runs:
 * - `chosen`: the setting asks for it
 * - `none-registered`: the setting is `auto` and no plugin registered a generator
 * - `contested`: the setting is `auto` and several plugins registered one
 * - `unavailable`: the setting names a plugin that has no generator registered for the server
 *
 * Open, along with `reason`: new members may be added without a breaking plugin API bump (see API_VERSION).
 */
export type Owner =
	| { type: 'builtin'; reason: 'chosen' | 'none-registered' | 'contested' | 'unavailable' }
	| { type: 'plugin'; pluginId: PLG.PluginId }

export function resolveOwner(setting: GeneratorSetting, registered: readonly PLG.PluginId[]): Owner {
	switch (setting.type) {
		case 'builtin':
			return { type: 'builtin', reason: 'chosen' }
		case 'plugin':
			return registered.includes(setting.pluginId)
				? { type: 'plugin', pluginId: setting.pluginId }
				: { type: 'builtin', reason: 'unavailable' }
		case 'auto':
			if (registered.length === 1) return { type: 'plugin', pluginId: registered[0] }
			return { type: 'builtin', reason: registered.length === 0 ? 'none-registered' : 'contested' }
		default:
			assertNever(setting)
	}
}

/** A pending layer request: the filter a generated layer has to match to satisfy it. */
export type LayerRequest = { itemId: string; filter: F.FilterNode }

/** What a generator draws from. The built-in generator applies all of it. */
export type Input = {
	/** The installed mods, the pool filter, the generation filters and the repeat rules that apply to generation. */
	constraints: LQY.Constraint[]
	/** Pending layer requests, oldest first. One generated layer can satisfy several. */
	layerRequests: LayerRequest[]
	/** The queue and recent matches the repeat rules are measured against. */
	list: LQY.LayerItemsState
	seed: string
	/** Whether the server's settings ask for a vote rather than a single layer. A pending layer request still wins. */
	vote: boolean
}

/** What a plugin's generator returns. */
export type Result =
	| {
			type: 'layer'
			layerId: L.LayerId
			/** The layer requests the layer satisfies, which leave the request list. */
			consumedRequestIds?: string[]
			/** Constraints that were left out because their filters cannot be applied, reported to admins. */
			problems?: LQY.ConstraintProblem[]
	  }
	| {
			type: 'vote'
			/** At least MIN_VOTE_CHOICES distinct layers. */
			layerIds: L.LayerId[]
			problems?: LQY.ConstraintProblem[]
	  }

/** What the built-in generator returns. Passing it on as a plugin generator's result is always valid. */
export type DefaultResult =
	| { type: 'layer'; layerId: L.LayerId; consumedRequestIds: string[]; problems: LQY.ConstraintProblem[] }
	| { type: 'vote'; layerIds: L.LayerId[]; problems: LQY.ConstraintProblem[] }

export const MIN_VOTE_CHOICES = 2

/** How long a plugin's generator may run before SLM aborts it and generates with the built-in generator. */
export const GENERATOR_TIMEOUT_MS = 10_000

/**
 * Why a plugin's generator was passed over for the built-in one at generation time.
 *
 * Open: new members may be added without a breaking plugin API bump (see API_VERSION).
 */
export const GeneratorFailureSchema = z.enum(['error', 'timeout', 'invalid-result', 'unavailable'])
export type GeneratorFailure = z.infer<typeof GeneratorFailureSchema>
