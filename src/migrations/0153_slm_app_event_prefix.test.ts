import DatabaseConstructor from 'better-sqlite3'
import { expect, test } from 'vitest'

import { up } from './0153_slm_app_event_prefix'

function makeDb() {
	const db = new DatabaseConstructor(':memory:')
	db.exec(`
		CREATE TABLE appEvents (id TEXT PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL);
		CREATE TABLE savedQueries (id TEXT PRIMARY KEY, query TEXT NOT NULL);
	`)
	return db
}

const typeOf = (db: DatabaseConstructor.Database, id: string) =>
	(db.prepare(`SELECT type FROM appEvents WHERE id = ?`).get(id) as { type: string }).type
const queryOf = (db: DatabaseConstructor.Database, id: string) =>
	JSON.parse((db.prepare(`SELECT query FROM savedQueries WHERE id = ?`).get(id) as { query: string }).query)

const eventType = (node: object) => ({ type: 'column', column: 'event.type', ...node })

test('prefixes every app event type once, and keeps what each saved query matched', async () => {
	const db = makeDb()
	const insertEvent = db.prepare(`INSERT INTO appEvents (id, type, data) VALUES (?, ?, '{}')`)
	insertEvent.run('a', 'QUEUE_UPDATED')
	insertEvent.run('b', 'PLAYER_KICKED')

	const insertQuery = db.prepare(`INSERT INTO savedQueries (id, query) VALUES (?, ?)`)
	insertQuery.run('basic', JSON.stringify({ types: ['PLAYER_TIMED_OUT', 'PLAYER_KICKED', 'PLAYER_DIED'], reasons: ['Cheating'] }))
	insertQuery.run(
		'tree',
		JSON.stringify({
			mode: 'advanced',
			q: {
				type: 'and',
				children: [
					{ type: 'eq', neg: true, args: [eventType({}), { type: 'value', value: 'MAP_SET' }] },
					{ type: 'eq', neg: false, args: [eventType({}), { type: 'value', value: 'VOTE_ENDED' }] },
					{ type: 'in', neg: false, args: [eventType({}), { type: 'values', values: ['SQUAD_RENAMED', 'NEW_GAME'] }] },
					{
						type: 'eq',
						neg: false,
						args: [
							{ type: 'column', column: 'chat.message' },
							{ type: 'value', value: 'MAP_SET' },
						],
					},
				],
			},
		}),
	)
	const untouched = JSON.stringify({ types: ['PLAYER_DIED'] })
	insertQuery.run('plain', untouched)

	await up(db)
	await up(db)

	expect(typeOf(db, 'a')).toBe('SLM_QUEUE_UPDATED')
	expect(typeOf(db, 'b')).toBe('SLM_PLAYER_KICKED')
	expect(queryOf(db, 'basic')).toEqual({
		types: ['SLM_PLAYER_TIMED_OUT', 'PLAYER_KICKED', 'SLM_PLAYER_KICKED', 'PLAYER_DIED'],
		reasons: ['Cheating'],
	})
	expect(queryOf(db, 'tree').q.children).toEqual([
		{ type: 'in', neg: true, args: [eventType({}), { type: 'values', values: ['MAP_SET', 'SLM_MAP_SET'] }] },
		{ type: 'eq', neg: false, args: [eventType({}), { type: 'value', value: 'SLM_VOTE_ENDED' }] },
		{ type: 'in', neg: false, args: [eventType({}), { type: 'values', values: ['SQUAD_RENAMED', 'SLM_SQUAD_RENAMED', 'NEW_GAME'] }] },
		{
			type: 'eq',
			neg: false,
			args: [
				{ type: 'column', column: 'chat.message' },
				{ type: 'value', value: 'MAP_SET' },
			],
		},
	])
	expect((db.prepare(`SELECT query FROM savedQueries WHERE id = 'plain'`).get() as { query: string }).query).toBe(untouched)
})
