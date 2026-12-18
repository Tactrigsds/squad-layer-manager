import DatabaseConstructor from 'better-sqlite3'
import superjson from 'superjson'
import { expect, test } from 'vitest'

import { up } from './0152_counted_admin_actions'

// the tables 0152 reads and rewrites, as 0149 left them
function makeDb() {
	const db = new DatabaseConstructor(':memory:')
	db.exec(`
		CREATE TABLE appEvents (id text PRIMARY KEY NOT NULL, type text NOT NULL, actorType text NOT NULL, data text NOT NULL);
		CREATE TABLE adminIncidents (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, playerId TEXT NOT NULL, kind TEXT NOT NULL,
			serverId TEXT, matchId INTEGER, startTime INTEGER NOT NULL, endTime INTEGER NOT NULL, actionCount INTEGER NOT NULL,
			reasons TEXT NOT NULL, actorUserIds TEXT NOT NULL, actorPlayerIds TEXT NOT NULL, appEventIds TEXT NOT NULL);
	`)
	return db
}

test('admin actions by admins count, those by plugins and SLM do not, and the incidents are emptied for a rebuild', async () => {
	const db = makeDb()
	const insert = db.prepare(`INSERT INTO appEvents (id, type, actorType, data) VALUES (?, ?, ?, ?)`)
	const data = (fields: object) => JSON.stringify(superjson.serialize({ targets: ['eos'], ...fields }))
	insert.run('web', 'PLAYER_KICKED', 'slm-user', data({ reason: { template: 'x', vars: {} } }))
	insert.run('chat', 'PLAYER_WARNED', 'ingame-user', data({ message: 'stop' }))
	insert.run('afk', 'PLAYER_KICKED', 'plugin', data({}))
	insert.run('settings', 'SETTINGS_UPDATED', 'slm-user', data({}))
	db.exec(`INSERT INTO adminIncidents (playerId, kind, startTime, endTime, actionCount, reasons, actorUserIds, actorPlayerIds, appEventIds)
		VALUES ('eos', 'kick', 0, 0, 1, '{}', '[]', '[]', '["web"]')`)

	await up(db as any)

	const rows = db.prepare(`SELECT id, data FROM appEvents ORDER BY id`).all() as { id: string; data: string }[]
	const counted = Object.fromEntries(rows.map((r) => [r.id, (superjson.deserialize(JSON.parse(r.data)) as any).counted]))
	expect(counted).toEqual({ web: true, chat: true, afk: false, settings: undefined })
	const web = superjson.deserialize(JSON.parse(rows.find((r) => r.id === 'web')!.data))
	expect(web).toEqual({ targets: ['eos'], reason: { template: 'x', vars: {} }, counted: true })
	expect(db.prepare(`SELECT count(*) AS n FROM adminIncidents`).get()).toEqual({ n: 0 })
	db.exec(`INSERT INTO adminIncidents (playerId, kind, startTime, endTime, actionCount, reasons, actorUserIds, actorPlayerIds, appEventIds)
		VALUES ('eos', 'kick', 0, 0, 1, '{}', '[]', '[]', '[]')`)
	expect(db.prepare(`SELECT counted, actorPluginIds FROM adminIncidents`).get()).toEqual({ counted: 1, actorPluginIds: '[]' })
})
