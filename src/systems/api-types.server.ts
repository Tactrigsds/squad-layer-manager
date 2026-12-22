// The shapes of the larger values the MCP server and the REST API return, as JSON Schema, for a caller that has to
// read them without the TypeScript types. Each is rendered from the zod schema the app itself validates with.

import { z } from '@/lib/zod'
import * as AppEvents from '@/models/app-events.models'
import * as F from '@/models/filter.models'
import * as LL from '@/models/layer-list.models'
import * as LQY from '@/models/layer-queries.models'
import * as SE from '@/models/server-events.models'
import * as SETTINGS from '@/models/settings.models'
import * as SM from '@/models/squad.models'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'

const module = initModule('api-types')
const orpcBase = getOrpcBase(module)

const SERVER_EVENT_PREFIX = 'server-event:'
const APP_EVENT_PREFIX = 'app-event:'

const OTHER_TYPES: Record<string, z.ZodType> = {
	player: SM.PlayerSchema,
	'queue-item': LL.ItemSchema,
	'filter-node': F.FilterNodeSchema,
	'repeat-rule': LQY.RepeatRuleSchema,
	'global-settings': SETTINGS.GlobalSettingsSchema,
	'server-settings': SETTINGS.PublicServerSettingsSchema,
}

const appEventTypes = AppEvents.AppEventSchema.options.flatMap((option) => [...option.shape.type.values])

function schemaOf(name: string): z.ZodType | undefined {
	if (name.startsWith(SERVER_EVENT_PREFIX)) {
		const type = name.slice(SERVER_EVENT_PREFIX.length)
		return SE.EventSchema.options.find((option) => option.shape.type.safeParse(type).success)
	}
	if (name.startsWith(APP_EVENT_PREFIX)) {
		const type = name.slice(APP_EVENT_PREFIX.length)
		return AppEvents.AppEventSchema.options.find((option) => option.shape.type.safeParse(type).success)
	}
	return Object.hasOwn(OTHER_TYPES, name) ? OTHER_TYPES[name] : undefined
}

export const router = {
	list: orpcBase.handler(() => ({
		code: 'ok' as const,
		serverEvents: Object.keys(SE.EVENT_META).map((type) => SERVER_EVENT_PREFIX + type),
		appEvents: appEventTypes.map((type) => APP_EVENT_PREFIX + type),
		other: Object.keys(OTHER_TYPES),
	})),

	describe: orpcBase
		.input(z.object({ name: z.string().describe('A name from apiTypes.list, such as "server-event:PLAYER_DIED".') }))
		.handler(({ input }) => {
			const schema = schemaOf(input.name)
			if (!schema) return { code: 'err:unknown-type' as const, msg: `No type is named ${input.name}. apiTypes.list returns every name.` }
			const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' })
			return { code: 'ok' as const, name: input.name, schema: jsonSchema }
		}),
}
