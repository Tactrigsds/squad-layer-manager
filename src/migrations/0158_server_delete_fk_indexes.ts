import type { MigrationDriver } from '@/server/migrate'

// Indexes for the foreign keys that cascade from deleting a server or a match. Without them sqlite enforces each
// cascade by scanning the whole child table, once for the server and once per match, and a tutorial server's delete
// blocked the event loop for about 21s in production.
export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`CREATE INDEX serverEventIndexServerIdIndex ON serverEventIndex (serverId)`)
	db.exec(`CREATE INDEX playerEventIndexServerIdIndex ON playerEventIndex (serverId)`)
	db.exec(`CREATE INDEX playerEventIndexMatchIdIndex ON playerEventIndex (matchId)`)
	db.exec(`CREATE INDEX timeoutsIssuedServerIdIndex ON timeouts (issuedServerId)`)
}
