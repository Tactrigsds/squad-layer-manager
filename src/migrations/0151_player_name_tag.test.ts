import DatabaseConstructor from 'better-sqlite3'
import { expect, test } from 'vitest'

import { up } from './0151_player_name_tag'

type Db = DatabaseConstructor.Database

// the tables 0151 reads and rewrites, as 0139, 0148 and 0150 left them
function makeDb() {
	const db = new DatabaseConstructor(':memory:')
	// as the migration runner sets it: with it on, rebuilding players would cascade into playerUsernames
	db.pragma('foreign_keys = OFF')
	db.exec(`
		CREATE TABLE players (eosId text PRIMARY KEY NOT NULL, steamId text, epicId text, username text NOT NULL,
			usernameNoTag text, createdAt integer, modifiedAt integer);
		CREATE UNIQUE INDEX players_steamId_unique ON players (steamId);
		CREATE TABLE playerUsernames (playerId TEXT NOT NULL REFERENCES players(eosId) ON DELETE CASCADE, time INTEGER NOT NULL,
			username TEXT NOT NULL, PRIMARY KEY (playerId, time, username)) WITHOUT ROWID;
		CREATE TABLE playerGroupsStale (playerId TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;
		CREATE VIRTUAL TABLE usernameSearch USING fts5(username, eosId UNINDEXED, tokenize='trigram');
		CREATE TRIGGER playerUsernamesSearchInsert AFTER INSERT ON playerUsernames
			WHEN NOT EXISTS (SELECT 1 FROM playerUsernames WHERE playerId = new.playerId AND username = new.username AND time <> new.time)
		BEGIN
			INSERT INTO usernameSearch (username, eosId) VALUES (new.username, new.playerId);
		END;
	`)
	return db
}

function seed(db: Db, eosId: string, current: { username: string; usernameNoTag: string | null }, names: [number, string][]) {
	db.prepare(`INSERT INTO players (eosId, username, usernameNoTag, createdAt, modifiedAt) VALUES (?, ?, ?, 0, 0)`).run(
		eosId,
		current.username,
		current.usernameNoTag,
	)
	const insert = db.prepare(`INSERT INTO playerUsernames (playerId, time, username) VALUES (?, ?, ?)`)
	for (const [time, username] of names) insert.run(eosId, time, username)
}

const column = (db: Db, sql: string, eosId: string) =>
	(db.prepare(sql).all(eosId) as Record<string, unknown>[]).map((r) => Object.values(r)[0])
const names = (db: Db, eosId: string) => column(db, `SELECT username FROM playerUsernames WHERE playerId = ? ORDER BY time`, eosId)
const tags = (db: Db, eosId: string) => column(db, `SELECT tag FROM playerTags WHERE playerId = ? ORDER BY time`, eosId)
const player = (db: Db, eosId: string) => db.prepare(`SELECT name, tag, username FROM players WHERE eosId = ?`).get(eosId)

test('splits names and tags, and folds tag changes out of the name history', async () => {
	const db = makeDb()
	// a tag that drops at each map load and comes back seconds later, then a real tag change and a rename
	seed(db, 'grey', { username: '[TT] grey', usernameNoTag: 'grey' }, [
		[0, 'grey'],
		[5_000, '[TT]  grey'],
		[1_000_000, 'grey'],
		[1_010_000, '[TT] grey'],
		[2_000_000, '[XX] grey'],
	])
	seed(db, 'renamer', { username: 'Bo', usernameNoTag: null }, [
		[0, 'Smelly Pee'],
		[1_000, 'Bo'],
	])
	seed(db, 'untagged', { username: 'plain', usernameNoTag: 'plain' }, [[0, 'plain']])
	const searchRows = () => (db.prepare(`SELECT count(*) AS n FROM usernameSearch`).get() as { n: number }).n
	const indexed = searchRows()

	await up(db)

	expect(player(db, 'grey')).toEqual({ name: 'grey', tag: '[TT]', username: '[TT] grey' })
	expect(names(db, 'grey')).toEqual(['grey'])
	expect(tags(db, 'grey')).toEqual(['[TT]', '[XX]'])

	expect(player(db, 'renamer')).toEqual({ name: 'Bo', tag: null, username: 'Bo' })
	expect(names(db, 'renamer')).toEqual(['Smelly Pee', 'Bo'])
	expect(tags(db, 'renamer')).toEqual([])

	expect(player(db, 'untagged')).toEqual({ name: 'plain', tag: '', username: 'plain' })
	expect(db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'players_steamId_unique'`).get()).toBeDefined()
	expect(searchRows()).toBe(indexed)
})

test('the new triggers record name and tag changes apart', async () => {
	const db = makeDb()
	seed(db, 'p', { username: '[TT] grey', usernameNoTag: null }, [[0, '[TT] grey']])
	await up(db)

	// the tag comes to light: the name history takes the tagless spelling
	db.exec(`UPDATE players SET name = 'grey', tag = '[TT]', modifiedAt = 10 WHERE eosId = 'p'`)
	expect(names(db, 'p')).toEqual(['grey'])
	expect(tags(db, 'p')).toEqual(['[TT]'])
	const found = db.prepare(`SELECT DISTINCT eosId FROM usernameSearch WHERE usernameSearch MATCH '"[TT] grey"'`).all()
	expect(found).toEqual([{ eosId: 'p' }])

	db.exec(`UPDATE players SET tag = '', modifiedAt = 20 WHERE eosId = 'p'`)
	db.exec(`UPDATE players SET name = 'Bo', modifiedAt = 30 WHERE eosId = 'p'`)
	expect(names(db, 'p')).toEqual(['grey', 'Bo'])
	expect(tags(db, 'p')).toEqual(['[TT]', ''])
	expect(db.prepare(`SELECT count(*) AS n FROM playerGroupsStale`).get()).toEqual({ n: 1 })
})
