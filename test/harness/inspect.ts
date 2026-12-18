import zlib from 'node:zlib'
import superjson from 'superjson'

import type { EmuPlayer } from '@/emulator'
import type * as BB from '@/models/backburner.models'
import type * as F from '@/models/filter.models'
import * as MH from '@/models/match-history.models'
import type * as Pop from '@/models/population.models'
import type * as USR from '@/models/users.models'

import type { AppFixture } from './app-fixture'

// Readers over a fixture's persisted state and RCON traffic, for assertions. Each db reader opens a
// fresh read-only connection, so it sees the app's latest committed write rather than a held snapshot.

// the layerQueue column is superjson-encoded, so the payload sits under `.json`
export function savedQueue(
	app: AppFixture,
	serverId: string = app.serverId,
): {
	type: string
	itemId: string
	layerId?: string
	source: { type: string; pluginId?: string; requesters?: { steamId?: string }[] }
	choices?: { layerId: string }[]
	tags?: string[]
	voteConfig?: { displayProps?: string[]; choiceTexts?: { layerId: string; text: string }[] }
}[] {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT layerQueue FROM servers WHERE id = ?`).get(serverId) as { layerQueue: string }
		return JSON.parse(row.layerQueue).json
	} finally {
		db.close()
	}
}

// both owner columns, as stored: neither set means SLM owns the filter
export function filterOwner(app: AppFixture, filterId: string): { ownerUserId: string | null; ownerPluginId: string | null } | undefined {
	const db = app.readDb()
	try {
		return db.prepare(`SELECT ownerUserId, ownerPluginId FROM filters WHERE id = ?`).get(filterId) as
			| { ownerUserId: string | null; ownerPluginId: string | null }
			| undefined
	} finally {
		db.close()
	}
}

export function savedFilter(app: AppFixture, filterId: string): F.FilterNode | undefined {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT filter FROM filters WHERE id = ?`).get(filterId) as { filter: string } | undefined
		return row && JSON.parse(row.filter)
	} finally {
		db.close()
	}
}

export function savedBackburner(app: AppFixture): { itemId: string; filter: Parameters<typeof BB.describeTemplate>[1] }[] {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT backburner FROM servers WHERE id = ?`).get(app.serverId) as { backburner: string }
		return JSON.parse(row.backburner).json
	} finally {
		db.close()
	}
}

export function savedPool(app: AppFixture): {
	skipWarningsForTags?: string[]
	repeatRulesetId: string | null
	generateLayers?: boolean
	generateVotes?: { enabled: boolean; displayProps: string[] }
} {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT settings FROM servers WHERE id = ?`).get(app.serverId) as { settings: string }
		return JSON.parse(row.settings).json.queue.mainPool
	} finally {
		db.close()
	}
}

export function latestMatch(app: AppFixture): { id: number; layerId: string } {
	const db = app.readDb()
	try {
		return db.prepare(`SELECT id, layerId FROM matchHistory ORDER BY id DESC LIMIT 1`).get() as { id: number; layerId: string }
	} finally {
		db.close()
	}
}

// who set a match's layer, as recorded in its setBy columns
export function matchSetBy(app: AppFixture, matchId: number): { type: string; requesters: USR.GuiOrChatUserId[] | null } {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT setByType, setByRequesters FROM matchHistory WHERE id = ?`).get(matchId) as {
			setByType: string
			setByRequesters: string | null
		}
		return { type: row.setByType, requesters: row.setByRequesters ? superjson.parse(row.setByRequesters) : null }
	} finally {
		db.close()
	}
}

// A finished match's stored scoreline, or undefined until the backfill has replayed and tallied it
export function matchCombatStats(app: AppFixture, matchId: number): MH.MatchCombatStats | undefined {
	const db = app.readDb()
	try {
		const row = db
			.prepare(`SELECT team1Kills, team1Wounds, team1Deaths, team2Kills, team2Wounds, team2Deaths FROM matchHistory WHERE id = ?`)
			.get(matchId) as MH.CombatStatsColumns | undefined
		return row && MH.combatStatsFromColumns(row)
	} finally {
		db.close()
	}
}

// A finished match's stored population samples, or undefined until the backfill has sampled it
export function matchPopulation(app: AppFixture, matchId: number): Pop.Samples | undefined {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT samples FROM matchPopulation WHERE matchId = ?`).get(matchId) as { samples: Buffer } | undefined
		return row && (JSON.parse(zlib.zstdDecompressSync(row.samples).toString('utf8')) as Pop.Samples)
	} finally {
		db.close()
	}
}

// a match's ordinal on its server, which is what the match-history read api takes rather than the row id
export function matchOrdinal(app: AppFixture, matchId: number): number {
	const db = app.readDb()
	try {
		return (db.prepare(`SELECT ordinal FROM matchHistory WHERE id = ?`).get(matchId) as { ordinal: number }).ordinal
	} finally {
		db.close()
	}
}

// the global settings row as the column holds it: superjson-encoded, secrets sealed
export function savedServerSettings(app: AppFixture): unknown {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT settings FROM servers WHERE id = ?`).get(app.serverId) as { settings: string }
		return superjson.parse(row.settings)
	} finally {
		db.close()
	}
}

export function savedGlobalSettings(app: AppFixture): Record<string, any> {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT settings FROM globalSettings WHERE id = 1`).get() as { settings: string }
		return JSON.parse(row.settings).json
	} finally {
		db.close()
	}
}

// a rotation's row, its json columns decoded, or undefined when there is none
export function savedRotation(
	app: AppFixture,
	id: string,
):
	| {
			name: string
			archived: boolean
			tags: string[]
			items: {
				type: string
				layerId: string
				tags?: string[]
				notes?: { text: string; author?: string }[]
				choices?: { layerId: string }[]
			}[]
	  }
	| undefined {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT name, archived, items, tags FROM rotations WHERE id = ?`).get(id) as
			| { name: string; archived: number; items: string; tags: string }
			| undefined
		if (!row) return undefined
		return { name: row.name, archived: row.archived === 1, items: JSON.parse(row.items).json, tags: JSON.parse(row.tags).json }
	} finally {
		db.close()
	}
}

export type SavedRepeatRuleset = {
	id: string
	name: string
	ownerServerId?: string
	rules: {
		field: string
		label?: string
		within: number
		autogen?: boolean
		warn?: boolean
		indicate?: boolean
		targetValues?: string[]
	}[]
}

// the ruleset the test server points at, as the global settings row holds it
export function savedServerRepeatRuleset(app: AppFixture): SavedRepeatRuleset | undefined {
	const id = savedPool(app).repeatRulesetId
	return (savedGlobalSettings(app).repeatRulesets as SavedRepeatRuleset[] | undefined)?.find((r) => r.id === id)
}

// every SLM_SETTINGS_UPDATED event's payload as persisted, serialized, for asserting what the audit log never holds
export function settingsUpdatedBlobs(app: AppFixture): string[] {
	const db = app.readDb()
	try {
		const rows = db.prepare(`SELECT data FROM appEvents WHERE type = 'SLM_SETTINGS_UPDATED'`).all() as { data: string }[]
		return rows.map((r) => r.data)
	} finally {
		db.close()
	}
}

export function appEventTypes(app: AppFixture, matchId?: number): string[] {
	const db = app.readDb()
	try {
		const rows = (
			matchId === undefined
				? db.prepare(`SELECT type FROM appEvents`).all()
				: db.prepare(`SELECT type FROM appEvents WHERE matchId = ?`).all(matchId)
		) as { type: string }[]
		return rows.map((r) => r.type)
	} finally {
		db.close()
	}
}

// the deserialized payload of every app event of `type`, oldest first
export function appEventData<T>(app: AppFixture, type: string): T[] {
	const db = app.readDb()
	try {
		const rows = db.prepare(`SELECT data FROM appEvents WHERE type = ? ORDER BY time`).all(type) as { data: string }[]
		return rows.map((row) => {
			const parsed = JSON.parse(row.data)
			return (parsed.json ?? parsed) as T
		})
	} finally {
		db.close()
	}
}

// a player's admin incidents, oldest first
export function incidentsOf(app: AppFixture, eosId: string): { kind: string; counted: boolean }[] {
	const db = app.readDb()
	try {
		const rows = db.prepare(`SELECT kind, counted FROM adminIncidents WHERE playerId = ? ORDER BY startTime`).all(eosId) as {
			kind: string
			counted: number
		}[]
		return rows.map((r) => ({ kind: r.kind, counted: r.counted === 1 }))
	} finally {
		db.close()
	}
}

// the tickets a match's latest TICKETS_CHANGED recorded, team 1 first
export function latestTickets(app: AppFixture, matchId: number): [number, number] | undefined {
	const db = app.readDb()
	try {
		const row = db
			.prepare(`SELECT data FROM serverEvents WHERE type = 'TICKETS_CHANGED' AND matchId = ? ORDER BY id DESC LIMIT 1`)
			.get(matchId) as { data: string } | undefined
		if (!row) return undefined
		const parsed = JSON.parse(row.data)
		const data = parsed.json ?? parsed
		return [data.team1Tickets, data.team2Tickets]
	} finally {
		db.close()
	}
}

// the procedures a user was refused and what they lacked, from the audit log
export function refusals(app: AppFixture, userId: bigint): { procedure: string; failures: string[] }[] {
	const db = app.readDb()
	try {
		const rows = db
			.prepare(`SELECT data FROM appEvents WHERE type = 'SLM_PERMISSION_DENIED' AND actorUserId = ?`)
			.all(userId.toString()) as {
			data: string
		}[]
		return rows.map((row) => {
			const parsed = JSON.parse(row.data)
			const data = parsed.json ?? parsed
			return { procedure: data.procedure, failures: data.failures }
		})
	} finally {
		db.close()
	}
}

// how many chat messages a history search over this text will find. The fts index joined to the event index
// the query anchors on, because the two are written separately and only their intersection is reachable: an
// event whose player the app has not persisted yet is dropped from the event index and never retried, while
// its text lands in the fts index regardless.
export function searchableChatMatches(app: AppFixture, needle: string): number {
	const db = app.readDb()
	try {
		const row = db
			.prepare(
				`SELECT count(*) AS n FROM playerEventIndex
				 WHERE serverEventId IN (SELECT serverEventId FROM chatSearch WHERE chatSearch MATCH ?)`,
			)
			.get(needle) as { n: number }
		return row.n
	} finally {
		db.close()
	}
}

/** The event ids of the recorded chat messages matching `needle`, oldest first. */
export function chatEventIds(app: AppFixture, needle: string): number[] {
	const db = app.readDb()
	try {
		const rows = db.prepare(`SELECT serverEventId AS id FROM chatSearch WHERE chatSearch MATCH ? ORDER BY serverEventId`).all(needle) as {
			id: number
		}[]
		return rows.map((row) => row.id)
	} finally {
		db.close()
	}
}

// how many of a player's events reached the history index. Zero until the app has persisted the player, so
// this is what says an arranged join has landed and the player's later events will be indexed rather than
// dropped.
export function indexedEventsFor(app: AppFixture, eosId: string): number {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT count(*) AS n FROM playerEventIndex WHERE playerId = ?`).get(eosId) as { n: number }
		return row.n
	} finally {
		db.close()
	}
}

// index rows naming this player at one end of a kill, which is what an attacker/victim filter reads
export function indexedKillsFor(app: AppFixture, eosId: string, assocType: 'attacker' | 'victim'): number {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT count(*) AS n FROM playerEventIndex WHERE playerId = ? AND assocType = ?`).get(eosId, assocType) as {
			n: number
		}
		return row.n
	} finally {
		db.close()
	}
}

// the stored column as written, so a test can see that it is sealed rather than the plaintext token
export function savedBmToken(app: AppFixture, userId: bigint): string | undefined {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT token FROM battlemetricsUserTokens WHERE userId = ?`).get(userId.toString()) as
			| { token: string }
			| undefined
		return row?.token
	} finally {
		db.close()
	}
}

// every AdminWarn the app addressed to this player, in order. Warns name their target by eos or steam id.
export function warnsTo(app: AppFixture, player: Pick<EmuPlayer, 'eos' | 'steam'>): string[] {
	return app.emu.rcon.commandLog
		.filter((c) => c.body.startsWith('AdminWarn') && (c.body.includes(player.eos) || c.body.includes(player.steam)))
		.map((c) => c.body)
}
