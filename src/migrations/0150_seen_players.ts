import zlib from 'node:zlib'
import superjson from 'superjson'

import type { MigrationDriver } from '@/server/migrate'

// A kick, ban, chat message or squad creation whose player had not taken part in the match, such as a banned player
// kicked as they connect, now carries that player as `seen`. A replay of the match learns them from it. Without it the
// replay drops the kick, ban or chat message, and cannot name the squad's creator. This writes `seen` onto the events
// recorded before it existed.
//
// A player has taken part in a match once an earlier event of the match put them on the roster: a connect, a
// reconcile, or a roster stated by a RESET, or by a NEW_GAME from before NEW_GAME stopped carrying one. A NEW_GAME
// starts the count again from its own roster. That is the rule a replay of one stored match applies, starting from
// nothing.
//
// The player's identity comes from players, with the name they went by at the time of the event from
// playerUsernames. A player with no players row is left alone, since nothing records who they were.
//
// Hot and archived matches both, since an archived match has no other copy of its events.
export async function up(db: MigrationDriver): Promise<void> {
	const identity = identityLookup(db)
	let rewritten = 0

	// the archive's encoding, inlined: what this migration decoded must not change when the app's format gains a version
	const ENCODING = 'zstd-json-v1'
	// one match at a time, so only one archive is held in memory
	const archivedIds = db.prepare(`SELECT matchId FROM archivedMatches WHERE encoding = ?`).pluck().all(ENCODING) as number[]
	const readArchive = db.prepare(`SELECT events FROM archivedMatches WHERE matchId = ?`).pluck()
	const updateArchive = db.prepare(`UPDATE archivedMatches SET events = ? WHERE matchId = ?`)
	for (const matchId of archivedIds) {
		const events = readArchive.get(matchId) as Buffer
		const packed = JSON.parse(zlib.zstdDecompressSync(events).toString('utf8')) as PackedEvent[]
		const match = matchTracker()
		let changed = false
		for (const event of packed) {
			const json = event.data?.json
			if (!json) continue
			const unseen = match.observe(event.type, json)
			if (!unseen) continue
			const seen = identity(unseen, event.time)
			if (!seen) continue
			json.seen = seen
			changed = true
			rewritten++
		}
		if (!changed) continue
		const blob = zlib.zstdCompressSync(Buffer.from(JSON.stringify(packed), 'utf8'), {
			params: { [zlib.constants.ZSTD_c_compressionLevel]: 12 },
		})
		updateArchive.run(blob, matchId)
	}

	// only the ids are extracted, so no RESET's full roster is parsed in JavaScript
	const hot = db
		.prepare(
			`SELECT id, type, time, matchId,
				CASE
					WHEN type IN ('RESET', 'NEW_GAME') THEN
						(SELECT json_group_array(json_extract(value, '$.ids.eos')) FROM json_each(data, '$.json.state.players'))
					ELSE NULL
				END AS rosterIds,
				CASE
					WHEN type IN ('PLAYER_CONNECTED', 'PLAYER_RECONCILED') THEN json_extract(data, '$.json.player.ids.eos')
					WHEN type = 'SQUAD_CREATED' THEN json_extract(data, '$.json.squad.creator')
					ELSE json_extract(data, '$.json.player')
				END AS player,
				json_type(data, '$.json.seen') IS NOT NULL AS hasSeen
			FROM serverEvents
			WHERE type IN ('RESET', 'NEW_GAME', 'PLAYER_CONNECTED', 'PLAYER_RECONCILED', 'SQUAD_CREATED', ${NAMING_TYPES.map((t) => `'${t}'`).join(', ')})
			ORDER BY matchId, id`,
		)
		.iterate() as Iterable<{
		id: number
		type: string
		time: number
		matchId: number
		rosterIds: string | null
		player: string | null
		hasSeen: number
	}>
	// written once the read is done, since the connection takes no writes while a statement is iterating
	const found: { id: number; seen: Seen }[] = []
	let matchId: number | null = null
	let match = matchTracker()
	for (const row of hot) {
		if (row.matchId !== matchId) {
			matchId = row.matchId
			match = matchTracker()
		}
		const json: EventJson = {
			state: row.rosterIds ? { players: (JSON.parse(row.rosterIds) as (string | null)[]).map((eos) => ({ ids: { eos } })) } : undefined,
			player: row.type === 'PLAYER_CONNECTED' || row.type === 'PLAYER_RECONCILED' ? { ids: { eos: row.player } } : row.player,
			squad: row.type === 'SQUAD_CREATED' ? { creator: row.player } : undefined,
			seen: row.hasSeen ? {} : undefined,
		}
		const unseen = match.observe(row.type, json)
		if (!unseen) continue
		const seen = identity(unseen, row.time)
		if (!seen) continue
		found.push({ id: row.id, seen })
	}
	const readData = db.prepare(`SELECT data FROM serverEvents WHERE id = ?`).pluck()
	const updateData = db.prepare(`UPDATE serverEvents SET data = ? WHERE id = ?`)
	for (const { id, seen } of found) {
		const data = superjson.parse<Record<string, unknown>>(readData.get(id) as string)
		updateData.run(superjson.stringify({ ...data, seen }), id)
		rewritten++
	}

	console.info(`0150_seen_players: recorded the player on ${rewritten} kick(s), ban(s), chat message(s) and squad creation(s)`)
}

const NAMING_TYPES = ['PLAYER_KICKED', 'PLAYER_BANNED', 'CHAT_MESSAGE']

type EventJson = {
	state?: { players?: { ids?: { eos?: string | null } }[] }
	player?: { ids?: { eos?: string | null } } | string | null
	squad?: { creator?: string | null }
	seen?: unknown
}
type PackedEvent = { id: number; type: string; time: number; data: { json?: EventJson } | null }

// The players who have taken part in one match so far, fed its events in order. `observe` returns the player an
// event names who has not taken part yet, and records them as having done so.
function matchTracker() {
	const recent = new Set<string>()
	return {
		observe(type: string, json: EventJson): string | undefined {
			if (type === 'NEW_GAME') recent.clear()
			if (type === 'RESET' || type === 'NEW_GAME') {
				for (const player of json.state?.players ?? []) if (player.ids?.eos) recent.add(player.ids.eos)
				return
			}
			if (type === 'PLAYER_CONNECTED' || type === 'PLAYER_RECONCILED') {
				const eos = typeof json.player === 'object' ? json.player?.ids?.eos : undefined
				if (eos) recent.add(eos)
				return
			}
			const eos = type === 'SQUAD_CREATED' ? json.squad?.creator : NAMING_TYPES.includes(type) ? json.player : undefined
			if (typeof eos !== 'string') return
			if (recent.has(eos)) return
			recent.add(eos)
			if (json.seen) return
			return eos
		},
	}
}

type Seen = {
	ids: { eos: string; username: string; usernameNoTag?: string; steam?: string; epic?: string }
	isAdmin: boolean
	adminGroups: string[]
	discordRoles: string[]
}

// the player as players records them, under the name they went by at `time`: the newest name taken at or before it,
// or failing that the first one recorded
function identityLookup(db: MigrationDriver) {
	const player = db.prepare(`SELECT username, usernameNoTag, steamId, epicId FROM players WHERE eosId = ?`)
	const nameAt = db
		.prepare(
			`SELECT username FROM playerUsernames WHERE playerId = ?
			ORDER BY time <= ? DESC, CASE WHEN time <= ? THEN -time ELSE time END LIMIT 1`,
		)
		.pluck()
	return (eos: string, time: number): Seen | undefined => {
		const row = player.get(eos) as
			| { username: string; usernameNoTag: string | null; steamId: string | number | bigint | null; epicId: string | null }
			| undefined
		if (!row) return
		const username = (nameAt.get(eos, time, time) as string | undefined) ?? row.username
		const ids: Seen['ids'] = { eos, username }
		if (row.usernameNoTag && username.endsWith(row.usernameNoTag)) ids.usernameNoTag = row.usernameNoTag
		if (row.steamId !== null) ids.steam = String(row.steamId)
		if (row.epicId) ids.epic = row.epicId
		return { ids, isAdmin: false, adminGroups: [], discordRoles: [] }
	}
}
