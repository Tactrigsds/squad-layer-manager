import * as fs from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { makePlayer } from '@/emulator'
import * as L from '@/models/layer.models'

import { type AppFixture, createAppFixture } from '../harness/app-fixture'
import { cmd, LAYERS, queue } from '../harness/arrange'
import { latestMatch, savedQueue, warnsTo } from '../harness/inspect'
import { rearrange } from '../harness/rearrange'

// The failure modes a long-running server actually hits: the app itself is down when the map rolls, rcon
// drops, the game rotates its log. The app has to notice and pick back up on its own -- these are the paths
// where a hang or a lost event stream would otherwise go unnoticed until someone complains.
//
// One app carries all three, in that order: the missed roll needs the seeded head still unplayed, so it runs
// before the faults that roll the map themselves.

const ADMIN_STEAM_ID = '76561198000000001'

let app: AppFixture

beforeAll(async () => {
	app = await createAppFixture({
		layerQueue: queue(LAYERS.gorodokRaas, LAYERS.sumariSeed, LAYERS.skorpoRaas),
		admins: [ADMIN_STEAM_ID],
		adminSteamIds: [ADMIN_STEAM_ID],
	})
}, 120_000)

afterAll(async () => {
	await app?.dispose()
})

// A roll the app was not running for still consumes the queue item the app set as next. Nothing tells it that on
// the way back up -- it reads the current layer off rcon, not the roll it missed -- so the head has to be
// reconciled against what is actually playing, or the layer gets set as next a second time and played twice.
describe('a map roll that happened while the app was down', () => {
	it('consumes the queue head the server already played', async () => {
		// the head is the item the server is about to play in the roll below
		expect(savedQueue(app)[0]?.layerId).toBe(LAYERS.gorodokRaas)
		// The fixture returns before the first boot records the match it found playing. Restarting before then makes the
		// roll below the server's first recorded match, and the app consumes the head only once it has history for the server.
		await app.waitFor(() => latestMatch(app), { label: 'the first boot recording the match it found playing' })

		await app.restart(() => {
			app.emu.world.handleCommand(L.getLayerCommand(LAYERS.gorodokRaas, 'set-next'))
			app.emu.world.startNewGame()
		})

		// the head is the layer now playing, so it has been played already: the next item is what is next
		await app.waitFor(() => savedQueue(app)[0]?.layerId === LAYERS.sumariSeed, {
			label: 'the played head consumed rather than queued again',
			timeoutMs: 45_000,
		})
		// the rcon faults below must not land while the new head is still being written
		await app.waitFor(() => app.emu.world.nextLayer?.layer === 'Sumari_Seed_v1', {
			label: 'the new head set as next on the server',
			timeoutMs: 30_000,
		})
	})
})

// the players queued in the saved switch requests
function savedSwitchRequesters(): string[] {
	const db = app.readDb()
	try {
		const row = db.prepare(`SELECT switchRequests FROM servers`).get() as { switchRequests: string | null } | undefined
		if (!row?.switchRequests) return []
		return (JSON.parse(row.switchRequests) as { json: { requests: { playerId: string }[] } }).json.requests.map((r) => r.playerId)
	} finally {
		db.close()
	}
}

function resyncDisconnectsOf(eos: string): number {
	const db = app.readDb()
	try {
		const row = db
			.prepare(
				`SELECT count(*) as n FROM serverEvents WHERE type = 'PLAYER_DISCONNECTED' AND matchId = ?
				 AND json_extract(data, '$.json.resync') = 1 AND data LIKE ?`,
			)
			.get(latestMatch(app).id, `%${eos}%`) as { n: number }
		return row.n
	} finally {
		db.close()
	}
}

// A restart within a match rebuilds the roster from the match's stored events, and the first poll reports only what
// changed while the app was down. Everything else that follows the roster has to come back holding what it held.
describe('a restart within a match', () => {
	const admin = makePlayer({ name: ' restart_admin', steam: ADMIN_STEAM_ID, teamId: 1 })
	const swapped = makePlayer({ name: ' restart_swapped', teamId: 2 })
	const waiter = makePlayer({ name: 'restart_waiter', teamId: 1 })
	const leaver = makePlayer({ name: 'restart_leaver', teamId: 1 })

	it('keeps queued team swaps and switch requests, dropping only who left', async () => {
		for (const player of [admin, swapped, waiter, leaver]) app.emu.world.connectPlayer(player)
		// even teams, so a switch request queues instead of swapping at once
		for (let i = 0; i < 2; i++) app.emu.world.connectPlayer(makePlayer({ name: `restart_filler_${i}`, teamId: 2 }))
		await app.waitForRosterSync()

		app.emu.world.chat(admin, 'ChatAdmin', cmd('swapnext restart_swapped'))
		await app.waitFor(() => warnsTo(app, admin).some((w) => /^AdminWarn \S+ Queued /.test(w)), {
			label: 'the swap queued',
			timeoutMs: 20_000,
		})
		app.emu.world.chat(waiter, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, waiter).some((w) => w.includes('#1 in line')), { label: 'waiter queued', timeoutMs: 20_000 })
		app.emu.world.chat(leaver, 'ChatAll', cmd('switch'))
		await app.waitFor(() => savedSwitchRequesters().includes(leaver.eos), { label: 'both requests persisted', timeoutMs: 20_000 })

		await app.restart(() => {
			app.emu.world.disconnectPlayer(leaver)
		})
		await app.waitForRosterSync()

		await app.waitFor(() => savedSwitchRequesters().join() === waiter.eos, {
			label: 'the saved requests restored without the player who left',
			timeoutMs: 20_000,
		})
		expect(resyncDisconnectsOf(leaver.eos)).toBe(1)
		// the feed state was rebuilt from the stored match, so the events after the restart agree with it
		expect(fs.readFileSync(app.logFile, 'utf8')).not.toContain('as inconsistent')

		// the swap survived the restart, so the next roll applies it
		app.emu.rcon.commandLog.length = 0
		app.emu.world.endMatch()
		app.emu.world.startNewGame()
		await app.emu.expectCommand(new RegExp(`^AdminForceTeamChange ${swapped.eos}$`), { timeoutMs: 30_000 })

		for (const player of [admin, swapped, waiter]) app.emu.world.disconnectPlayer(player)
		await app.waitForRosterSync()
	})
})

function resyncsFromReconnect(): number {
	const db = app.readDb()
	try {
		const row = db
			.prepare(`SELECT count(*) as n FROM serverEvents WHERE type = 'ROSTER_SYNCED' AND json_extract(data, '$.json.source') = ?`)
			.get('rcon-reconnected') as { n: number }
		return row.n
	} finally {
		db.close()
	}
}

describe('recovering from a broken squad server', () => {
	it('reconnects and resumes polling after rcon drops', async () => {
		await app.emu.expectCommand(/^ListPlayers$/, { timeoutMs: 20_000 })

		await app.emu.cycleRcon({ downMs: 1_000 })

		// the app comes back on its own: it re-polls the roster it can no longer trust
		app.emu.rcon.commandLog.length = 0
		await app.emu.expectCommand(/^ListPlayers$/, { timeoutMs: 30_000 })

		// and the reconnect is recorded, so an admin can see the server dropped
		await app.waitFor(
			() => {
				const db = app.readDb()
				try {
					const row = db.prepare(`SELECT count(*) as n FROM serverEvents WHERE type = 'RCON_DISCONNECTED'`).get() as { n: number }
					return row.n > 0
				} finally {
					db.close()
				}
			},
			{ label: 'the disconnect recorded as a server event', timeoutMs: 25_000 },
		)

		// The reconnect is not finished until the roster has been resynced. Until that ROSTER_SYNCED lands the app is
		// still syncing, and a log-derived join in that window is reported by the resync rather than as it happened
		// (see PLAYER_CONNECTED_CHAIN in pending-events.models.ts) -- which is exactly what the next test asserts on.
		await app.waitFor(() => resyncsFromReconnect() > 0, {
			label: 'the roster resynced after the reconnect',
			timeoutMs: 30_000,
		})
	})

	it('writes a next layer it could not set while rcon was down once rcon is back', async () => {
		const port = app.emu.rconPort
		await app.emu.rcon.goOffline()
		await app.waitForRconConnected(false)
		try {
			await rearrange(app, { layerQueue: queue(LAYERS.skorpoRaas, LAYERS.sumariSeed) })
			await app.waitFor(
				async () => {
					const status = await app.control('ingest-status', { serverId: app.serverId })
					return status.nextLayerSyncState === 'err:rcon' || null
				},
				{ label: 'the set-next failing on the dropped connection', timeoutMs: 30_000 },
			)
		} finally {
			await app.emu.rcon.goOnline(port)
		}

		await app.waitForNextLayerSync({ timeoutMs: 30_000 })
		expect(app.emu.world.nextLayer?.layer).toBe('Skorpo_RAAS_v1')

		// the last test rolls onto the Sumari head
		await rearrange(app, { layerQueue: queue(LAYERS.sumariSeed, LAYERS.skorpoRaas) })
		await app.waitForNextLayerSync()
	})

	it('keeps ingesting the log after the game rotates it', async () => {
		app.emu.rotateLog()

		// The tail detects rotation only by the file shrinking below its held offset. This fixture's log is
		// tiny, so writing immediately can grow the new file past the old offset before the app's next poll
		// and the rotation goes unseen -- a window a real multi-megabyte SquadGame.log does not have. Hold
		// the join until the app has observed the shrink.
		await app.waitFor(() => fs.readFileSync(app.logFile, 'utf8').includes('log file shrank'), {
			label: 'the app noticing the rotation',
		})

		// a player joining after the rotation still reaches the app, which means the tail restarted at
		// the top of the new file rather than waiting for it to grow past its old offset
		const player = makePlayer({ name: ' post_rotation_joiner' })
		app.emu.world.connectPlayer(player)

		await app.waitFor(
			() => {
				const db = app.readDb()
				try {
					// PLAYER_CONNECTED comes only from the log (the roster poll produces PLAYER_RECONCILED), so
					// this can't pass on rcon polling alone
					const row = db
						.prepare(`SELECT count(*) as n FROM serverEvents WHERE type = 'PLAYER_CONNECTED' AND data LIKE ?`)
						.get(`%${player.eos}%`) as { n: number }
					return row.n > 0
				} finally {
					db.close()
				}
			},
			{ label: 'a log-only event from after the rotation', timeoutMs: 30_000 },
		)
	})

	it('still drives the server after all the faults', async () => {
		// the queue survived, and the app can still act on the server it reconnected to: the roll plays the
		// Sumari head and the app promotes the next item
		app.emu.rcon.commandLog.length = 0
		app.emu.world.endMatch()
		app.emu.world.startNewGame()

		const setNext = await app.emu.expectCommand(/^AdminSetNextLayer /, { timeoutMs: 30_000 })
		expect(setNext.body).toContain('Skorpo')
	})
})
