import type { MigrationDriver } from '@/server/migrate'

export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`
		CREATE TABLE IF NOT EXISTS apiTokens (
			id text PRIMARY KEY NOT NULL,
			userId text NOT NULL REFERENCES users(discordId) ON DELETE CASCADE,
			name text NOT NULL,
			secretHash text NOT NULL,
			createdAt integer NOT NULL,
			lastUsedAt integer
		);
		CREATE INDEX IF NOT EXISTS apiTokensUserIdIndex ON apiTokens (userId);
	`)
}
