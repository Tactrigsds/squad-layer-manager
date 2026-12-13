import type { MigrationDriver } from '@/server/migrate'

// players stores a player's name and clan tag apart, as `name` and `tag`, and `username` becomes a virtual column
// joining them. `tag` is NULL while the split is unknown, which leaves the whole in-game name in `name`, and '' for
// a player known to wear no tag.
//
// playerUsernames becomes the history of `name` alone, and the new playerTags the history of `tag`. 95% of the
// name changes it recorded were a tag going on or off, most of them RCON reporting a player without their tag until
// it loads after a map change. The history is rewritten with those folded away, and the tags they carried move to
// playerTags.
//
// usernameSearch keeps every name it already holds, so a player stays findable by any full name recorded before.
//
// Runs with foreign_keys OFF (the runner's default), which keeps the tables referencing players pointing at the
// rebuilt table.

// how long after a player appears RCON may still report them without their tag; inlined from pending-events
const TAG_LOAD_WINDOW_MS = 60_000

export async function up(db: MigrationDriver): Promise<void> {
	const columns = db.prepare(`PRAGMA table_xinfo(players)`).all() as { name: string }[]
	if (columns.some((c) => c.name === 'tag')) return

	const indexes = (
		db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'players' AND sql IS NOT NULL`).all() as {
			sql: string
		}[]
	).map((r) => r.sql)

	db.exec(`CREATE TABLE __new_players (
		eosId text PRIMARY KEY NOT NULL,
		steamId text,
		epicId text,
		name text NOT NULL,
		tag text,
		username text GENERATED ALWAYS AS (CASE WHEN tag IS NULL OR tag = '' THEN name ELSE tag || ' ' || name END) VIRTUAL,
		createdAt integer,
		modifiedAt integer
	)`)
	const split = splitSql('username', 'usernameNoTag')
	db.exec(`INSERT INTO __new_players (eosId, steamId, epicId, name, tag, createdAt, modifiedAt)
		SELECT eosId, steamId, epicId, ${split.name}, ${split.tag}, createdAt, modifiedAt FROM players`)
	// takes the old table's triggers with it
	db.exec(`DROP TABLE players`)
	db.exec(`ALTER TABLE __new_players RENAME TO players`)
	for (const sql of indexes) db.exec(sql)

	db.exec(`CREATE TABLE playerTags (
		playerId TEXT NOT NULL REFERENCES players(eosId) ON DELETE CASCADE,
		time INTEGER NOT NULL,
		tag TEXT NOT NULL,
		PRIMARY KEY (playerId, time, tag)
	) WITHOUT ROWID`)

	// the search index already holds every name the history does, and rewriting the history must not index them again
	const searchTrigger = (
		db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'playerUsernamesSearchInsert'`).get() as
			| { sql: string }
			| undefined
	)?.sql
	db.exec(`DROP TRIGGER IF EXISTS playerUsernamesSearchInsert`)
	rewriteHistory(db)
	if (searchTrigger) db.exec(searchTrigger)
	createTriggers(db)
}

// name and tag from a username and the tagless name a join log gave, as SQL over the two columns
function splitSql(username: string, noTag: string) {
	const known = `${noTag} IS NOT NULL AND substr(${username}, -length(${noTag})) = ${noTag}`
	return {
		name: `CASE WHEN ${known} THEN ${noTag} ELSE ${username} END`,
		tag: `CASE WHEN ${known} THEN trim(substr(${username}, 1, length(${username}) - length(${noTag}))) END`,
	}
}

type HistoryRow = { playerId: string; time: number; username: string }

function rewriteHistory(db: MigrationDriver) {
	const players = new Map(
		(db.prepare(`SELECT eosId, name, tag FROM players`).all() as { eosId: string; name: string; tag: string | null }[]).map((p) => [
			p.eosId,
			p,
		]),
	)
	// read whole rather than iterated: better-sqlite3 refuses the writes below while an iterator is open
	const rows = db.prepare(`SELECT playerId, time, username FROM playerUsernames ORDER BY playerId, time`).all() as HistoryRow[]
	db.exec(`DELETE FROM playerUsernames`)
	const insertName = db.prepare(`INSERT OR IGNORE INTO playerUsernames (playerId, time, username) VALUES (?, ?, ?)`)
	const insertTag = db.prepare(`INSERT OR IGNORE INTO playerTags (playerId, time, tag) VALUES (?, ?, ?)`)

	let start = 0
	while (start < rows.length) {
		let end = start
		while (end < rows.length && rows[end].playerId === rows[start].playerId) end++
		const player = players.get(rows[start].playerId)
		const history = rows.slice(start, end)
		start = end
		if (!player) continue

		let lastName: string | null = null
		let lastTag: string | null = null
		for (let i = 0; i < history.length; i++) {
			const row = history[i]
			// a name ending in the player's known tagless name is that name under some tag
			const known = player.tag !== null && player.name !== '' && row.username.endsWith(player.name)
			const name = known ? player.name : row.username
			if (lastName === null || collapse(name) !== collapse(lastName)) {
				insertName.run(row.playerId, row.time, name)
				lastName = name
			}
			if (!known) continue
			const tag = row.username.slice(0, row.username.length - player.name.length).trim()
			const next = history[i + 1]
			// the untagged report RCON makes while the tag loads, not the player taking it off
			if (tag === '' && next && next.time - row.time < TAG_LOAD_WINDOW_MS) continue
			if (tag !== lastTag) {
				insertTag.run(row.playerId, row.time, tag)
				lastTag = tag
			}
		}
	}
}

function collapse(name: string) {
	return name.replace(/\s+/g, ' ').trim()
}

function createTriggers(db: MigrationDriver) {
	const now = `CAST(unixepoch('subsec') * 1000 AS INTEGER)`
	db.exec(`CREATE TRIGGER playersNameHistoryInsert AFTER INSERT ON players BEGIN
		INSERT OR IGNORE INTO playerUsernames (playerId, time, username)
		VALUES (new.eosId, coalesce(new.modifiedAt, new.createdAt, ${now}), new.name);
	END`)
	// A name that only lost a prefix while the tag was unknown was the tag coming to light, not a rename: the history
	// takes the tagless spelling instead of gaining a row.
	db.exec(`CREATE TRIGGER playersNameHistoryUpdate AFTER UPDATE OF name ON players
		WHEN new.name IS NOT old.name AND NOT (old.tag IS NULL AND substr(old.name, -length(new.name)) = new.name)
	BEGIN
		INSERT OR IGNORE INTO playerUsernames (playerId, time, username)
		VALUES (new.eosId, coalesce(new.modifiedAt, ${now}), new.name);
	END`)
	db.exec(`CREATE TRIGGER playersNameRevealed AFTER UPDATE OF name ON players
		WHEN new.name IS NOT old.name AND old.tag IS NULL AND substr(old.name, -length(new.name)) = new.name
	BEGIN
		UPDATE OR IGNORE playerUsernames SET username = new.name WHERE playerId = new.eosId AND username = old.name;
	END`)
	db.exec(`CREATE TRIGGER playersTagHistoryInsert AFTER INSERT ON players WHEN new.tag IS NOT NULL BEGIN
		INSERT OR IGNORE INTO playerTags (playerId, time, tag)
		VALUES (new.eosId, coalesce(new.modifiedAt, new.createdAt, ${now}), new.tag);
	END`)
	db.exec(`CREATE TRIGGER playersTagHistoryUpdate AFTER UPDATE OF tag ON players
		WHEN new.tag IS NOT NULL AND new.tag IS NOT old.tag
	BEGIN
		INSERT OR IGNORE INTO playerTags (playerId, time, tag)
		VALUES (new.eosId, coalesce(new.modifiedAt, ${now}), new.tag);
	END`)
	// the first time a player wears a tag, their full name under it becomes searchable, and the tag with it
	db.exec(`CREATE TRIGGER playerTagsSearchInsert AFTER INSERT ON playerTags
		WHEN new.tag <> '' AND NOT EXISTS (
			SELECT 1 FROM playerTags WHERE playerId = new.playerId AND tag = new.tag AND time <> new.time
		)
	BEGIN
		INSERT INTO usernameSearch (username, eosId) SELECT username, eosId FROM players WHERE eosId = new.playerId;
	END`)
	db.exec(`CREATE TRIGGER playersUsernameSearchDelete AFTER DELETE ON players BEGIN
		DELETE FROM usernameSearch WHERE eosId = old.eosId;
	END`)
	db.exec(`CREATE TRIGGER playersGroupsStaleInsert AFTER INSERT ON players BEGIN
		INSERT INTO playerGroupsStale (playerId) SELECT new.eosId WHERE NOT EXISTS (SELECT 1 FROM playerGroupsStale WHERE playerId = new.eosId);
	END`)
	db.exec(`CREATE TRIGGER playersGroupsStaleUpdate AFTER UPDATE OF name, tag, steamId ON players
		WHEN new.name IS NOT old.name OR new.tag IS NOT old.tag OR new.steamId IS NOT old.steamId
	BEGIN
		INSERT INTO playerGroupsStale (playerId) SELECT new.eosId WHERE NOT EXISTS (SELECT 1 FROM playerGroupsStale WHERE playerId = new.eosId);
	END`)
}
