import DatabaseConstructor from 'better-sqlite3'
import { expect, test } from 'vitest'

import { up } from './0156_timeouts_as_kicks'

function makeDb() {
	const db = new DatabaseConstructor(':memory:')
	db.exec(`
		CREATE TABLE appEvents (id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL);
		CREATE TABLE savedQueries (id TEXT PRIMARY KEY, query TEXT NOT NULL);
	`)
	return db
}

const eventOf = (db: DatabaseConstructor.Database, id: string) => {
	const row = db.prepare(`SELECT type, data FROM appEvents WHERE id = ?`).get(id) as { type: string; data: string }
	return { type: row.type, data: JSON.parse(row.data) }
}
const queryOf = (db: DatabaseConstructor.Database, id: string) =>
	JSON.parse((db.prepare(`SELECT query FROM savedQueries WHERE id = ?`).get(id) as { query: string }).query)

const eventType = (node: object) => ({ type: 'column', column: 'event.type', ...node })

test('a timeout becomes a kick that carries it, and saved queries follow', async () => {
	const db = makeDb()
	const reason = { kind: 'preset', label: 'Cheating', text: 'cheating' }
	const insertEvent = db.prepare(`INSERT INTO appEvents (id, type, data) VALUES (?, ?, ?)`)
	insertEvent.run(
		'timeout',
		'SLM_PLAYER_TIMED_OUT',
		JSON.stringify({
			json: { counted: true, target: 'eos1', timeoutId: 't1', durationMs: 60_000, expiresAt: 1_700_000_060_000, reason },
		}),
	)
	const kick = JSON.stringify({ json: { counted: false, targets: ['eos2', 'eos3'] } })
	insertEvent.run('kick', 'SLM_PLAYER_KICKED', kick)

	const insertQuery = db.prepare(`INSERT INTO savedQueries (id, query) VALUES (?, ?)`)
	insertQuery.run('basic', JSON.stringify({ types: ['SLM_PLAYER_TIMED_OUT', 'SLM_PLAYER_KICKED', 'PLAYER_DIED'] }))
	insertQuery.run(
		'tree',
		JSON.stringify({
			mode: 'advanced',
			q: {
				type: 'or',
				children: [
					{ type: 'eq', neg: false, args: [eventType({}), { type: 'value', value: 'SLM_PLAYER_TIMED_OUT' }] },
					{ type: 'in', neg: true, args: [eventType({}), { type: 'values', values: ['SLM_PLAYER_TIMED_OUT', 'NEW_GAME'] }] },
					{
						type: 'eq',
						neg: false,
						args: [
							{ type: 'column', column: 'chat.message' },
							{ type: 'value', value: 'SLM_PLAYER_TIMED_OUT' },
						],
					},
				],
			},
		}),
	)

	await up(db)
	await up(db)

	expect(eventOf(db, 'timeout')).toEqual({
		type: 'SLM_PLAYER_KICKED',
		data: {
			json: {
				counted: true,
				targets: ['eos1'],
				timeout: { timeoutId: 't1', durationMs: 60_000, expiresAt: 1_700_000_060_000 },
				reason,
			},
		},
	})
	expect((db.prepare(`SELECT data FROM appEvents WHERE id = 'kick'`).get() as { data: string }).data).toBe(kick)
	expect(queryOf(db, 'basic')).toEqual({ types: ['SLM_PLAYER_KICKED', 'PLAYER_DIED'] })
	expect(queryOf(db, 'tree').q.children).toEqual([
		{ type: 'eq', neg: false, args: [eventType({}), { type: 'value', value: 'SLM_PLAYER_KICKED' }] },
		{ type: 'in', neg: true, args: [eventType({}), { type: 'values', values: ['SLM_PLAYER_KICKED', 'NEW_GAME'] }] },
		{
			type: 'eq',
			neg: false,
			args: [
				{ type: 'column', column: 'chat.message' },
				{ type: 'value', value: 'SLM_PLAYER_TIMED_OUT' },
			],
		},
	])
})
