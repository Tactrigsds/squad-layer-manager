import type * as LGEN from '@/models/layer-generation.models'
import * as LayerGeneration from '@/systems/layer-generation.server'
import type * as PluginsSys from '@/systems/plugins.server'

/**
 * Taking over layer generation: drawing a server's next layer or vote when its queue runs out.
 *
 * A plugin registers a generator for a server with `register`, from a `Servers.setup` callback. Whether the
 * generator runs is the server's `queue.mainPool.generator` setting: under the default, `auto`, it runs when no
 * other plugin registered one for the server, and SLM's built-in generator runs when several have, until an admin
 * chooses one. `owner` reports which generator runs now.
 *
 * `generateDefault` runs the built-in generator, so a generator can build on it: change the input's constraints
 * first, check its result afterwards, or hand over to it entirely for a while. Its result is always a valid result
 * for a generator to return.
 *
 * When a generator throws, runs past `GENERATOR_TIMEOUT_MS`, returns an invalid result or stops, SLM draws that queue
 * item with the built-in generator, records a SLM_LAYER_GENERATOR_FAILED event and warns the admins in game. A result
 * is invalid when it names a layer this install does not know, a vote has fewer than `MIN_VOTE_CHOICES` choices or
 * repeats one, or it consumes a layer request that is not pending.
 *
 * Generation holds the queue: a queue edit made from inside a generator waits for generation to end, and so times
 * the generator out.
 */

export type { DefaultResult, GeneratorSetting, Input, LayerRequest, Owner, Result } from '@/models/layer-generation.models'
export { GENERATOR_TIMEOUT_MS, MIN_VOTE_CHOICES } from '@/models/layer-generation.models'
export type Generator = LayerGeneration.Generator

/**
 * Registers the plugin's generator for the ctx's server, replacing one it registered there before. The registration
 * ends when the server goes down, when the plugin stops, or when the returned function is called.
 */
export function register(ctx: PluginsSys.ServerCtx<any>, generate: Generator): () => void {
	return LayerGeneration.register(ctx, generate)
}

/** Runs SLM's built-in generator on `input`. Reads nothing from the server beyond its layer data. */
export async function generateDefault(ctx: PluginsSys.ServerCtx<any>, input: LGEN.Input): Promise<LGEN.DefaultResult> {
	return await LayerGeneration.generateDefault(ctx, input)
}

/** The generator that runs for the ctx's server now, given its settings and the generators registered for it. */
export function owner(ctx: PluginsSys.ServerCtx<any>): LGEN.Owner {
	return LayerGeneration.owner(ctx.serverId, ctx.serverSettings.settings.queue.mainPool.generator)
}
