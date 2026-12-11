import DatabaseConstructor from 'better-sqlite3'
import zlib from 'node:zlib'
import superjson from 'superjson'
import { describe, expect, test } from 'vitest'

import * as SE from '@/models/server-events.models'

import { up } from './0150_seen_players'

type Row = { id: number; type: string; time: number; matchId: number; data: Record<string, unknown> }

const player = (eos: string) => ({
	ids: { eos, username: eos },
	teamId: 1,
	squadId: null,
	isLeader: false,
	isAdmin: false,
	role: 'Rifleman',
})
const squad = (creator: string, uniqueId: number) => ({
	squadId: uniqueId,
	teamId: 1,
	squadName: 'Alpha',
	locked: false,
	creator,
	uniqueId,
})
const chat = (eos: string) => ({ message: 'hi', channel: { type: 'ChatAll' }, player: eos })

const ROWS: Row[] = [
	{ id: 1, type: 'NEW_GAME', time: 100, matchId: 1, data: { source: 'server-roll', layerId: 'L' } },
	{ id: 2, type: 'RESET', time: 110, matchId: 1, data: { source: 'server-roll', state: { players: [player('eos-on')], squads: [] } } },
	// on the roster since the RESET
	{ id: 3, type: 'PLAYER_KICKED', time: 120, matchId: 1, data: { player: 'eos-on' } },
	// kicked as they connect: named, once a match
	{ id: 4, type: 'PLAYER_KICKED', time: 130, matchId: 1, data: { player: 'eos-banned' } },
	{ id: 5, type: 'PLAYER_KICKED', time: 140, matchId: 1, data: { player: 'eos-banned' } },
	// chatting before they were given a team, then connecting
	{ id: 6, type: 'CHAT_MESSAGE', time: 150, matchId: 1, data: chat('eos-loading') },
	{ id: 7, type: 'PLAYER_CONNECTED', time: 160, matchId: 1, data: { player: player('eos-late') } },
	{ id: 8, type: 'CHAT_MESSAGE', time: 170, matchId: 1, data: chat('eos-late') },
	// no players row, so nothing records who they were
	{ id: 9, type: 'PLAYER_BANNED', time: 180, matchId: 1, data: { interval: '1d', player: 'eos-unknown' } },
	// a new match starts from nothing
	{ id: 10, type: 'PLAYER_KICKED', time: 200, matchId: 2, data: { player: 'eos-banned' } },
	// a squad created by a player already named in this match, and one by a player who took part only in the last one
	{ id: 11, type: 'SQUAD_CREATED', time: 210, matchId: 2, data: { squad: squad('eos-banned', 1) } },
	{ id: 12, type: 'SQUAD_CREATED', time: 220, matchId: 2, data: { squad: squad('eos-late', 2) } },
]

const PLAYERS = [
	{ eosId: 'eos-on', username: 'On', usernameNoTag: null, steamId: null },
	{ eosId: 'eos-banned', username: '[TAG] Banned Now', usernameNoTag: 'Banned Now', steamId: '76561198000000001' },
	{ eosId: 'eos-loading', username: 'Loading', usernameNoTag: null, steamId: null },
	{ eosId: 'eos-late', username: 'Late', usernameNoTag: null, steamId: null },
]
// eos-banned was renamed after the first match
const USERNAMES = [
	{ playerId: 'eos-banned', time: 50, username: 'Banned Then' },
	{ playerId: 'eos-banned', time: 190, username: '[TAG] Banned Now' },
	// recorded only after the message, as a player's first name can be
	{ playerId: 'eos-loading', time: 155, username: 'Loading' },
]

function migrate(archived: boolean) {
	const db = new DatabaseConstructor(':memory:')
	db.exec(
		`CREATE TABLE serverEvents (id INTEGER PRIMARY KEY, type TEXT NOT NULL, time INTEGER NOT NULL, matchId INTEGER NOT NULL, data TEXT NOT NULL)`,
	)
	db.exec(`CREATE TABLE archivedMatches (matchId INTEGER PRIMARY KEY, encoding TEXT NOT NULL, events BLOB NOT NULL)`)
	db.exec(`CREATE TABLE players (eosId TEXT PRIMARY KEY, username TEXT NOT NULL, usernameNoTag TEXT, steamId TEXT, epicId TEXT)`)
	db.exec(`CREATE TABLE playerUsernames (playerId TEXT NOT NULL, time INTEGER NOT NULL, username TEXT NOT NULL)`)
	const insertPlayer = db.prepare(`INSERT INTO players (eosId, username, usernameNoTag, steamId) VALUES (?, ?, ?, ?)`)
	for (const p of PLAYERS) insertPlayer.run(p.eosId, p.username, p.usernameNoTag, p.steamId)
	const insertName = db.prepare(`INSERT INTO playerUsernames (playerId, time, username) VALUES (?, ?, ?)`)
	for (const n of USERNAMES) insertName.run(n.playerId, n.time, n.username)

	if (archived) {
		const byMatch = Map.groupBy(ROWS, (row) => row.matchId)
		const insert = db.prepare(`INSERT INTO archivedMatches (matchId, encoding, events) VALUES (?, 'zstd-json-v1', ?)`)
		for (const [matchId, rows] of byMatch) {
			const packed = rows.map((r) => ({
				id: r.id,
				type: r.type,
				time: r.time,
				appEventId: null,
				version: 1,
				data: superjson.serialize(r.data),
			}))
			insert.run(matchId, zlib.zstdCompressSync(Buffer.from(JSON.stringify(packed), 'utf8')))
		}
	} else {
		const insert = db.prepare(`INSERT INTO serverEvents (id, type, time, matchId, data) VALUES (?, ?, ?, ?, ?)`)
		for (const r of ROWS) insert.run(r.id, r.type, r.time, r.matchId, superjson.stringify(r.data))
	}
	return { db, run: () => up(db as any) }
}

function migratedEvents(db: DatabaseConstructor.Database, archived: boolean) {
	if (!archived) {
		const rows = db.prepare(`SELECT id, type, time, matchId, data FROM serverEvents ORDER BY id`).all() as {
			id: number
			type: string
			time: number
			matchId: number
			data: string
		}[]
		return rows.map((row) => parse({ ...row, data: JSON.parse(row.data) }))
	}
	const archives = db.prepare(`SELECT matchId, events FROM archivedMatches ORDER BY matchId`).all() as {
		matchId: number
		events: Buffer
	}[]
	return archives.flatMap((archive) =>
		(
			JSON.parse(zlib.zstdDecompressSync(archive.events).toString('utf8')) as { id: number; type: string; time: number; data: unknown }[]
		).map((e) => parse({ ...e, matchId: archive.matchId })),
	)
}

function parse(row: { id: number; type: string; time: number; matchId: number; data: unknown }) {
	const res = SE.parseEventRow({
		...row,
		type: row.type as SE.Event['type'],
		time: new Date(row.time),
		appEventId: null,
		version: 1,
		data: row.data as any,
	})
	if (res.code !== 'ok') throw new Error(res.error)
	return res.event
}

const seenOf = (events: SE.Event[]) =>
	Object.fromEntries(events.map((e) => [e.id, 'seen' in e && e.seen ? e.seen.ids : undefined]).filter(([, seen]) => seen))

describe('0150_seen_players', () => {
	for (const archived of [false, true]) {
		test(`records each player a match names before they took part, once a match, squad creators included (${archived ? 'archived' : 'hot'})`, async () => {
			const { db, run } = migrate(archived)
			await run()
			const events = migratedEvents(db, archived)
			expect(seenOf(events)).toEqual({
				4: { eos: 'eos-banned', username: 'Banned Then', steam: '76561198000000001' },
				6: { eos: 'eos-loading', username: 'Loading' },
				10: { eos: 'eos-banned', username: '[TAG] Banned Now', usernameNoTag: 'Banned Now', steam: '76561198000000001' },
				12: { eos: 'eos-late', username: 'Late' },
			})
			expect(events.find((e) => e.id === 4)).toMatchObject({ seen: { isAdmin: false, adminGroups: [], discordRoles: [] } })
		})
	}

	test('leaves an event that already names its player alone on a second run', async () => {
		const { db, run } = migrate(false)
		await run()
		const once = migratedEvents(db, false)
		await run()
		expect(migratedEvents(db, false)).toEqual(once)
	})
})
