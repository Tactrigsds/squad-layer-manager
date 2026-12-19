import type { MigrationDriver } from '@/server/migrate'

export async function up(db: MigrationDriver): Promise<void> {
	db.exec(`
		ALTER TABLE apiTokens ADD COLUMN "grant" text NOT NULL DEFAULT '{"readOnly":false,"permissions":null,"serverIds":null}';

		CREATE TABLE IF NOT EXISTS oauthClients (
			id text PRIMARY KEY NOT NULL,
			name text NOT NULL,
			redirectUris text NOT NULL,
			createdAt integer NOT NULL
		);
		CREATE INDEX IF NOT EXISTS oauthClientsCreatedAtIndex ON oauthClients (createdAt);

		CREATE TABLE IF NOT EXISTS oauthGrants (
			id text PRIMARY KEY NOT NULL,
			userId text NOT NULL REFERENCES users(discordId) ON DELETE CASCADE,
			clientId text NOT NULL REFERENCES oauthClients(id) ON DELETE CASCADE,
			"grant" text NOT NULL,
			accessHash text NOT NULL,
			accessExpiresAt integer NOT NULL,
			refreshHash text NOT NULL,
			refreshExpiresAt integer NOT NULL,
			createdAt integer NOT NULL,
			lastUsedAt integer
		);
		CREATE INDEX IF NOT EXISTS oauthGrantsUserIdIndex ON oauthGrants (userId);
		CREATE INDEX IF NOT EXISTS oauthGrantsClientIdIndex ON oauthGrants (clientId);
	`)
}
