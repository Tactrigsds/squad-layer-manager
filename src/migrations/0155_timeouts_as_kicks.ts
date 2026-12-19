import type { MigrationDriver } from '@/server/migrate'

// SLM_PLAYER_TIMED_OUT folds into SLM_PLAYER_KICKED: a timeout is a kick with a `timeout` property. `data` is superjson,
// whose plain values sit under `$.json`. Saved history queries that named the timeout event now name the kick event,
// which also matches plain kicks. adminIncidents keeps its rows: an incident's kind and event ids are unchanged.

const OLD = 'SLM_PLAYER_TIMED_OUT'
const NEW = 'SLM_PLAYER_KICKED'

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

const renamed = (value: Json): Json => (value === OLD ? NEW : value)

// An event-type comparison is `eq` against one value or `in` against a list.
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
		if (arg.type === 'values' && Array.isArray(arg.values)) return { ...arg, values: [...new Set(arg.values.map(renamed))] }
		if (arg.type === 'value') return { ...arg, value: renamed(arg.value) }
		return arg
	})
	return out
}

export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`UPDATE appEvents
		SET type = '${NEW}',
			data = json_set(
				json_remove(data, '$.json.target', '$.json.timeoutId', '$.json.durationMs', '$.json.expiresAt'),
				'$.json.targets', json_array(json_extract(data, '$.json.target')),
				'$.json.timeout', json_object(
					'timeoutId', json_extract(data, '$.json.timeoutId'),
					'durationMs', json_extract(data, '$.json.durationMs'),
					'expiresAt', json_extract(data, '$.json.expiresAt')
				)
			)
		WHERE type = '${OLD}'`)

	const rows = db.prepare(`SELECT id, query FROM savedQueries`).all() as { id: string; query: string }[]
	const update = db.prepare(`UPDATE savedQueries SET query = ? WHERE id = ?`)
	for (const row of rows) {
		const query = JSON.parse(row.query) as { [key: string]: Json }
		const next = { ...query }
		if (Array.isArray(query.types)) next.types = [...new Set(query.types.map(renamed))]
		if (query.q !== undefined) next.q = renameNode(query.q)
		const json = JSON.stringify(next)
		if (json !== row.query) update.run(json, row.id)
	}
}
