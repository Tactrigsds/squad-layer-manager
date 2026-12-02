import type { MigrationDriver } from '@/server/migrate'

// bmPlayerFlags: the org's battlemetrics flags on each known player, mirrored so history can filter on them and the
// group index can be computed without a BM request per player. bmFlagSyncs records, for each kind of sync that reads
// flag holders from BM, when the last one started and which org flags it read.
//
// playerGroups: the group each player resolves to under each configured grouping, so history can filter players by
// group. playerGroupsInputs holds one row: a hash of the inputs held outside this database (the groupings, and the
// admin lists when a grouping reads them) that the index was last computed against. It starts empty, which makes the
// first boot compute the whole index. playerGroupsStale holds the players whose groups need recomputing. Triggers
// mark a player stale when a fact the grouping rules read from this database changes: their name, their steam id, or
// a flag.
export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`CREATE TABLE bmPlayerFlags (
		flagId TEXT NOT NULL,
		playerId TEXT NOT NULL REFERENCES players(eosId) ON DELETE CASCADE,
		PRIMARY KEY (flagId, playerId)
	) WITHOUT ROWID`)
	db.exec(`CREATE INDEX bmPlayerFlagsPlayerIndex ON bmPlayerFlags (playerId)`)

	db.exec(`CREATE TABLE bmFlagSyncs (
		kind TEXT PRIMARY KEY NOT NULL,
		startedAt INTEGER NOT NULL,
		flagIds TEXT NOT NULL
	)`)

	db.exec(`CREATE TABLE playerGroups (
		groupingId TEXT NOT NULL,
		groupName TEXT NOT NULL,
		playerId TEXT NOT NULL REFERENCES players(eosId) ON DELETE CASCADE,
		PRIMARY KEY (groupingId, groupName, playerId)
	) WITHOUT ROWID`)
	db.exec(`CREATE INDEX playerGroupsPlayerIndex ON playerGroups (playerId, groupingId)`)

	db.exec(`CREATE TABLE playerGroupsInputs (
		inputsKey TEXT PRIMARY KEY NOT NULL
	)`)

	db.exec(`CREATE TABLE playerGroupsStale (
		playerId TEXT PRIMARY KEY NOT NULL
	) WITHOUT ROWID`)

	// NOT EXISTS rather than OR IGNORE: the players writers are upserts, and a trigger's statements take the conflict
	// handling of the statement that fired them, so OR IGNORE would abort the upsert on an already-stale player
	db.exec(`CREATE TRIGGER playersGroupsStaleInsert AFTER INSERT ON players BEGIN
		INSERT INTO playerGroupsStale (playerId) SELECT new.eosId WHERE NOT EXISTS (SELECT 1 FROM playerGroupsStale WHERE playerId = new.eosId);
	END`)
	db.exec(`CREATE TRIGGER playersGroupsStaleUpdate AFTER UPDATE OF username, usernameNoTag, steamId ON players
		WHEN new.username IS NOT old.username OR new.usernameNoTag IS NOT old.usernameNoTag OR new.steamId IS NOT old.steamId
	BEGIN
		INSERT INTO playerGroupsStale (playerId) SELECT new.eosId WHERE NOT EXISTS (SELECT 1 FROM playerGroupsStale WHERE playerId = new.eosId);
	END`)
	db.exec(`CREATE TRIGGER bmPlayerFlagsGroupsStaleInsert AFTER INSERT ON bmPlayerFlags BEGIN
		INSERT INTO playerGroupsStale (playerId) SELECT new.playerId WHERE NOT EXISTS (SELECT 1 FROM playerGroupsStale WHERE playerId = new.playerId);
	END`)
	db.exec(`CREATE TRIGGER bmPlayerFlagsGroupsStaleDelete AFTER DELETE ON bmPlayerFlags BEGIN
		INSERT INTO playerGroupsStale (playerId) SELECT old.playerId WHERE NOT EXISTS (SELECT 1 FROM playerGroupsStale WHERE playerId = old.playerId);
	END`)
}
