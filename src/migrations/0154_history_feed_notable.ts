import type { MigrationDriver } from '@/server/migrate'

// The DEFAULT feed filter is renamed NOTABLE, and a query without a `feed` now means ALL for every result type, where an
// events query used to mean DEFAULT. A saved events query that left `feed` out spells NOTABLE, so it keeps its results.
// `query` is plain json, and a query without a `type` is an events query.
export async function up(db: MigrationDriver): Promise<void> {
	const rows = db.prepare(`SELECT id, query FROM savedQueries`).all() as { id: string; query: string }[]
	const update = db.prepare(`UPDATE savedQueries SET query = ? WHERE id = ?`)
	for (const row of rows) {
		const query = JSON.parse(row.query) as { type?: string; feed?: string }
		const next = { ...query }
		if (query.feed === 'DEFAULT' || (query.feed === undefined && (query.type ?? 'events') === 'events')) next.feed = 'NOTABLE'
		if (query.feed === 'ALL') delete next.feed
		const json = JSON.stringify(next)
		if (json !== row.query) update.run(json, row.id)
	}
}
