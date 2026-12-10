import type { MigrationDriver } from '@/server/migrate'

// adminIncidents: the admin actions taken against each player through SLM, with a burst of warns as one row. It starts
// empty, which makes the first boot build it from appEvents (see AdminIncidents.rebuildIfEmpty).
//
// Also adds the `action` dimension to appEventAssociations, so the history page can search admin actions by their
// message shorthand and a warn by who it was aimed at. Re-runs the backfill the way 0146 does, over the admin action
// events.
export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`CREATE TABLE adminIncidents (
		id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
		playerId TEXT NOT NULL,
		kind TEXT NOT NULL,
		serverId TEXT,
		matchId INTEGER,
		startTime INTEGER NOT NULL,
		endTime INTEGER NOT NULL,
		actionCount INTEGER NOT NULL,
		reasons TEXT NOT NULL,
		actorUserIds TEXT NOT NULL,
		actorPlayerIds TEXT NOT NULL,
		appEventIds TEXT NOT NULL
	)`)
	db.exec(`CREATE INDEX adminIncidentsPlayerTimeIndex ON adminIncidents (playerId, startTime)`)
	db.exec(`CREATE INDEX adminIncidentsPlayerKindIndex ON adminIncidents (playerId, kind, endTime)`)
	db.exec(`CREATE INDEX adminIncidentsMatchIndex ON adminIncidents (matchId)`)

	db.exec(`UPDATE appEvents SET feedVisible = NULL WHERE type IN (
		'PLAYER_WARNED', 'PLAYER_KICKED', 'PLAYER_TIMED_OUT', 'PLAYER_KILLED', 'PLAYER_REMOVED_FROM_SQUAD', 'COMMANDER_DEMOTED'
	)`)
}
