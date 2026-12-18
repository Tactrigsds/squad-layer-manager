import type { MigrationDriver } from '@/server/migrate'

// Every admin action against players now records whether it counts against them. Actions taken before this counted
// only when an admin took them, so the backfill keeps that. adminIncidents gains `counted` and `actorPluginIds`, and is
// emptied so the first boot rebuilds it, now with the actions of plugins and SLM itself.
export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`UPDATE appEvents
		SET data = json_set(data, '$.json.counted', json(CASE WHEN actorType IN ('slm-user', 'ingame-user') THEN 'true' ELSE 'false' END))
		WHERE type IN ('PLAYER_WARNED', 'PLAYER_KICKED', 'PLAYER_TIMED_OUT', 'PLAYER_KILLED', 'PLAYER_REMOVED_FROM_SQUAD', 'COMMANDER_DEMOTED')`)

	db.exec(`DELETE FROM adminIncidents`)
	db.exec(`ALTER TABLE adminIncidents ADD COLUMN counted INTEGER NOT NULL DEFAULT 1`)
	db.exec(`ALTER TABLE adminIncidents ADD COLUMN actorPluginIds TEXT NOT NULL DEFAULT '[]'`)
}
