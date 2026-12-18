import type { MigrationDriver } from '@/server/migrate'

// Every app event type gains the SLM_ prefix, so no app event shares a name with a server event. Saved history queries
// name event types in `types` and in advanced trees. A name both families had matched both, so it becomes both names.
// `query` is plain json.

const SHARED = new Set(['MAP_SET', 'PLAYER_KICKED', 'PLAYER_WARNED', 'SQUAD_DISBANDED', 'SQUAD_RENAMED'])
const APP_ONLY = new Set([
	'ANNOUNCEMENT_SENT',
	'APP_RESTARTED',
	'APP_STARTED',
	'BACKUP_CREATED',
	'BROADCAST_SENT',
	'COMMANDER_DEMOTED',
	'FILTER_BROKEN',
	'FILTER_CHANGED',
	'FILTER_CONTRIBUTOR_CHANGED',
	'FOG_OF_WAR_TOGGLED',
	'LAYER_GENERATED_WITHOUT_FILTERS',
	'LAYER_GENERATOR_FAILED',
	'LAYER_REQUEST_ADDED',
	'LAYER_REQUEST_CONSUMED',
	'LAYER_REQUEST_REMOVED',
	'MATCH_ENDED',
	'MATCH_LAYERS_RECONCILED',
	'PERMISSION_DENIED',
	'PLAYER_FLAGS_UPDATED',
	'PLAYER_KILLED',
	'PLAYER_NOTE_ADDED',
	'PLAYER_REMOVED_FROM_SQUAD',
	'PLAYER_TIMED_OUT',
	'PLUGIN_DATA_PURGED',
	'PLUGIN_EVENT',
	'PLUGIN_SETTINGS_UPDATED',
	'QUEUE_UPDATED',
	'ROTATION_CHANGED',
	'ROTATION_CONTRIBUTOR_CHANGED',
	'RCON_COMMAND_RUN',
	'SCHEDULED_JOB_CANCELLED',
	'SCHEDULED_JOB_FAILED',
	'SCHEDULED_JOB_SUCCESS',
	'SERVER_REGISTRY_CHANGED',
	'SETTINGS_UPDATED',
	'SWITCH_REQUESTS_FULFILLED',
	'TEAM_CHANGE_FORCED',
	'TEAMSWAPS_UPDATED',
	'TIMEOUT_CANCELLED',
	'USER_ACCOUNT_CHANGED',
	'VOTE_ABORTED',
	'VOTE_ENDED',
	'VOTE_STARTED',
])

function renamed(type: unknown): unknown[] {
	if (typeof type !== 'string') return [type]
	if (APP_ONLY.has(type)) return [`SLM_${type}`]
	if (SHARED.has(type)) return [type, `SLM_${type}`]
	return [type]
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

// An event-type comparison is `eq` against one value or `in` against a list. An `eq` on a shared name becomes an `in`
// on both names, keeping its `neg`.
function renameNode(node: Json): Json {
	if (Array.isArray(node)) return node.map(renameNode)
	if (typeof node !== 'object' || node === null) return node
	const out: { [key: string]: Json } = {}
	for (const [key, value] of Object.entries(node)) out[key] = renameNode(value)
	const args = out.args
	const onEventType =
		Array.isArray(args) &&
		args.some(
			(arg) => typeof arg === 'object' && arg !== null && !Array.isArray(arg) && arg.type === 'column' && arg.column === 'event.type',
		)
	if (!onEventType) return out
	out.args = args.map((arg) => {
		if (typeof arg !== 'object' || arg === null || Array.isArray(arg)) return arg
		if (arg.type === 'values' && Array.isArray(arg.values)) return { ...arg, values: [...new Set(arg.values.flatMap(renamed))] as Json[] }
		return arg
	})
	if (out.type !== 'eq') return out
	const valueIndex = out.args.findIndex((arg) => typeof arg === 'object' && arg !== null && !Array.isArray(arg) && arg.type === 'value')
	if (valueIndex === -1) return out
	const valueArg = out.args[valueIndex] as { [key: string]: Json }
	const names = renamed(valueArg.value) as Json[]
	if (names.length === 1) {
		out.args[valueIndex] = { ...valueArg, value: names[0] }
		return out
	}
	out.type = 'in'
	out.args[valueIndex] = { type: 'values', values: names }
	return out
}

export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`UPDATE appEvents SET type = 'SLM_' || type WHERE type NOT LIKE 'SLM\\_%' ESCAPE '\\'`)

	const rows = db.prepare(`SELECT id, query FROM savedQueries`).all() as { id: string; query: string }[]
	const update = db.prepare(`UPDATE savedQueries SET query = ? WHERE id = ?`)
	for (const row of rows) {
		const query = JSON.parse(row.query) as { [key: string]: Json }
		const next = { ...query }
		if (Array.isArray(query.types)) next.types = [...new Set(query.types.flatMap(renamed))] as Json[]
		if (query.q !== undefined) next.q = renameNode(query.q)
		const json = JSON.stringify(next)
		if (json !== row.query) update.run(json, row.id)
	}
}
