import fs from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { makePlayer } from '@/emulator'
import * as RRS from '@/models/repeat-rulesets.models'

import { ADMIN_USER, type AppFixture, createAppFixture } from '../harness/app-fixture'
import { cmd, LAYERS, queue, voteQueueItem } from '../harness/arrange'
import { appEventTypes, latestMatch, latestTickets, savedBmToken, savedQueue, warnsTo } from '../harness/inspect'
import { createOrpcClient, type TestOrpcClient } from '../harness/orpc-client'
import { rearrange } from '../harness/rearrange'

// In-game admin commands: the emulator sends chat as a player, the app parses it, authorizes the
// sender, and acts back over RCON. This is the path the fixture's arrangement API exists for
// (seeded queue, admin list, steam link), so it doubles as that API's test. One admin drives the
// whole file: queue commands, argument disambiguation, and the teamswap commands, whose deferred
// variant has to survive a map roll.

const ADMIN_STEAM_ID = '76561198000000001'
// a second in-game admin who runs nothing: he is only here to be a recipient warnAllAdmins would reach
const OTHER_ADMIN_STEAM_ID = '76561198000000002'
// linked by an admin to a discord account that has never signed into SLM
const ASSIGNED_STEAM_ID = '76561198000000078'

let app: AppFixture
const admin = makePlayer({ name: ' test_admin_player', steam: ADMIN_STEAM_ID, teamId: 1 })
const otherAdmin = makePlayer({ name: ' other_admin_player', steam: OTHER_ADMIN_STEAM_ID, teamId: 1 })

beforeAll(async () => {
	app = await createAppFixture({
		// a seeded queue is a known queue: nothing generates on top of it
		layerQueue: [voteQueueItem([LAYERS.gorodokRaas, LAYERS.harjuRaas]), ...queue(LAYERS.sumariSeed)],
		// in game this player is an admin (Admins.cfg); out of game he is the seeded superuser
		// (linkedSteamAccounts). Commands need both: the first to be an admin, the second to be allowed.
		admins: [ADMIN_STEAM_ID, OTHER_ADMIN_STEAM_ID],
		adminSteamIds: [ADMIN_STEAM_ID],
		users: [{ discordId: 900000000000000078n, username: 'never-signed-in', steamIds: [ASSIGNED_STEAM_ID], signedIn: false }],
		serverSettings: (s) => {
			// so a roll leaves the queue "low" and the app warns every admin about it -- see the roll test
			s.queue.lowQueueWarningThreshold = 5
		},
		globalSettings: (s) => {
			// a configured reason, so a mistyped keyword has something to be a near miss of
			s.adminMessageShorthands = [
				{ label: 'Teamkilling', keywords: ['tk'], actionTexts: { warn: 'Do not teamkill' } },
				{ label: 'Seeding Rules', keywords: ['seedrules'], actionTexts: { broadcast: 'Middle flag only' } },
			]
		},
	})
	app.emu.world.connectPlayer(admin)
	// commands resolve their sender against the app's roster, which comes from a polled ListPlayers
	await app.waitForRosterSync()
}, 120_000)

afterAll(async () => {
	await app?.dispose()
})

// every warn the app sent to our admin player, in order
function warnsToAdmin(): string[] {
	return warnsTo(app, admin)
}

describe('in-game admin commands', () => {
	it('starts with exactly the seeded queue', () => {
		const queued = savedQueue(app)
		expect(queued.map((i) => i.type)).toEqual(['vote-list-item', 'single-list-item'])
		expect(queued[1].layerId).toBe(LAYERS.sumariSeed)
	})

	it('answers shownext in admin chat, over rcon, to the sender', async () => {
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('shownext'))

		// the queue head is the seeded vote, so the preview names its choices. They follow the reply's first line in an
		// AdminWarn of their own.
		await app.waitFor(() => warnsToAdmin().some((w) => /Gorodok/i.test(w)), {
			label: 'the vote choices in the reply to shownext',
			timeoutMs: 20_000,
		})
	})

	it("answers tickets with each team's tickets and K/D", async () => {
		// a suicide: team 1 loses a ticket and gains a death, but no team gains a kill
		app.emu.world.killPlayer(admin, admin)
		const matchId = latestMatch(app).id
		await app.waitFor(() => latestTickets(app, matchId)?.[0] === 299 || undefined, { label: 'the lost ticket recorded' })
		app.emu.world.chat(admin, 'ChatAdmin', cmd('tickets'))

		const reply = await app.waitFor(() => warnsToAdmin().find((w) => w.includes('tickets,')), {
			label: 'the reply to tickets',
			timeoutMs: 20_000,
		})
		expect(reply).toMatch(/Team 1 \(.+\): 299 tickets, K\/D 0\.00 \(0\/1\)/)
		expect(reply).toMatch(/Team 2 \(.+\): 300 tickets, K\/D - \(0\/0\)/)
	})

	it('turns fog of war off from admin chat', async () => {
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('fogoff'))

		await app.waitFor(() => warnsToAdmin().some((w) => /Fog of War disabled/i.test(w)), {
			label: 'the reply to fogoff',
			timeoutMs: 20_000,
		})
		expect(app.emu.world.fogOfWar).toBe('off')
		expect(app.emu.rcon.commandLog.some((c) => c.body.startsWith('AdminBroadcast ') && /Fog of War is disabled/i.test(c.body))).toBe(true)
		expect(appEventTypes(app, latestMatch(app).id)).toContain('SLM_FOG_OF_WAR_TOGGLED')
	})

	it('starts a vote from admin chat, broadcasting the choices in game', async () => {
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('startvote'))

		const broadcast = await app.emu.expectCommand(/^AdminBroadcast /, { timeoutMs: 20_000 })
		expect(broadcast.body).toMatch(/Gorodok/i)
		expect(broadcast.body).toMatch(/Harju/i)

		// and the app records the vote against the queued item
		await app.waitFor(() => JSON.stringify(savedQueue(app)).includes('votes'), {
			label: 'vote recorded on the queue item',
			timeoutMs: 20_000,
		})
	})

	it('warns admins (and only admins) about a low queue after a roll', async () => {
		const bystander = makePlayer({ name: ' not_an_admin' })
		app.emu.world.connectPlayer(bystander)
		await app.waitForRosterSync()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.endMatch()
		app.emu.world.startNewGame()

		// warnAllAdmins picks its targets by matching the roster against the Admins.cfg, so this only
		// arrives if the local admin list source was read and matched to this player's steam id
		await app.waitFor(() => warnsToAdmin().some((w) => /queue/i.test(w)), {
			label: 'low-queue warning to the admin',
			timeoutMs: 25_000,
		})
		const warnsToBystander = app.emu.rcon.commandLog.filter(
			(c) => c.body.startsWith('AdminWarn') && c.body.includes(bystander.eos) && /queue/i.test(c.body),
		)
		expect(warnsToBystander).toHaveLength(0)
	})

	// the delay only has to outlast the roll reaching the queue: a start time already past falls back to five minutes
	it('starts the next vote by itself once the new match reaches the autostart delay', async () => {
		await rearrange(app, {
			serverSettings: (s) => {
				s.vote.autoStartVoteDelay = 3_000
			},
			layerQueue: [...queue(LAYERS.skorpoRaas), voteQueueItem([LAYERS.narvaRaas, LAYERS.sumariRaas])],
		})
		await app.waitFor(() => app.emu.world.nextLayer?.layer === 'Skorpo_RAAS_v1' || undefined, {
			label: 'the queue head set as next',
		})
		const oldMatchId = latestMatch(app).id

		app.emu.world.endMatch()
		app.emu.world.startNewGame()

		const newMatchId = await app.waitFor(() => (latestMatch(app).id !== oldMatchId ? latestMatch(app).id : undefined), {
			label: 'the new match',
		})
		await app.waitFor(() => appEventTypes(app, newMatchId).includes('SLM_VOTE_STARTED') || undefined, {
			label: 'the vote autostarted',
		})

		// removing the vote ends it, so its reminders do not reach the broadcasts later tests read
		await rearrange(app, {
			serverSettings: (s) => {
				s.vote.autoStartVoteDelay = null
			},
			layerQueue: queue(LAYERS.sumariSeed),
		})
	})

	it('does not start a vote whose autostart was cancelled', async () => {
		const orpc = await createOrpcClient(app)
		const autoStartVoteDelay = 8_000
		await rearrange(app, {
			serverSettings: (s) => {
				s.vote.autoStartVoteDelay = autoStartVoteDelay
			},
			layerQueue: [...queue(LAYERS.harjuRaas), voteQueueItem([LAYERS.gorodokRaas, LAYERS.narvaRaas])],
		})
		await app.waitFor(() => app.emu.world.nextLayer?.layer === 'Harju_RAAS_v1' || undefined, {
			label: 'the queue head set as next',
		})
		const oldMatchId = latestMatch(app).id

		app.emu.world.endMatch()
		app.emu.world.startNewGame()

		const newMatchId = await app.waitFor(() => (latestMatch(app).id !== oldMatchId ? latestMatch(app).id : undefined), {
			label: 'the new match',
		})
		await app.waitFor(async () => (await orpc.vote.cancelVoteAutostart({ serverId: app.serverId })).code === 'ok' || undefined, {
			label: 'the autostart cancelled',
		})
		// the match started before the cancel landed, so the autostart was due no later than this
		const autostartDueBy = Date.now() + autoStartVoteDelay
		await app.waitFor(() => Date.now() > autostartDueBy || undefined, {
			label: 'the cancelled autostart due',
			timeoutMs: autoStartVoteDelay + 5_000,
		})

		const startRes = await orpc.vote.startVote({ serverId: app.serverId, kind: 'layer', itemId: savedQueue(app)[0].itemId })
		expect(startRes.code).toBe('ok')
		expect(appEventTypes(app, newMatchId).filter((t) => t === 'SLM_VOTE_STARTED')).toHaveLength(1)

		await rearrange(app, {
			serverSettings: (s) => {
				s.vote.autoStartVoteDelay = null
			},
			layerQueue: queue(LAYERS.sumariSeed),
		})
	})
})

// the id a layer vote's start result names the vote by
function runningVoteId(started: unknown): string {
	return (started as { voteStateUpdate: { state: { voteId: string } } }).voteStateUpdate.state.voteId
}

// /vote draws its choices from the main pool, and /simplevote runs a vote that never touches the queue. Both start
// from the queue the block above leaves: a single seed layer, no vote running, and autostart off.
describe('votes from chat', () => {
	let orpc: TestOrpcClient
	beforeAll(async () => {
		orpc = await createOrpcClient(app)
	})

	it('puts a vote with one layer per typed map first in the queue, with the text typed for a choice', async () => {
		// earlier tests played some of these maps, and a repeat rule would rightly leave them out
		await rearrange(app, { layerQueue: queue(LAYERS.sumariSeed), repeatRules: [] })
		app.emu.world.chat(admin, 'ChatAdmin', cmd('vote narva:Night_ops skorpo'))

		const reply = await app.waitFor(() => warnsToAdmin().find((w) => /Vote added first in the queue/.test(w)), {
			label: 'the reply to vote',
			timeoutMs: 20_000,
		})
		expect(reply).toMatch(/1\. Night ops/)
		const [head, ...rest] = savedQueue(app)
		expect(head.type).toBe('vote-list-item')
		expect(head.choices!.map((c) => c.layerId.split('_')[0]).sort()).toEqual(['Narva', 'Skorpo'])
		const narva = head.choices!.find((c) => c.layerId.startsWith('Narva'))!
		expect(head.voteConfig?.choiceTexts).toEqual([{ layerId: narva.layerId, text: 'Night ops' }])
		expect(rest.map((i) => i.layerId)).toEqual([LAYERS.sumariSeed])
	})

	it('refuses choices of different kinds', async () => {
		const before = savedQueue(app)
		app.emu.world.chat(admin, 'ChatAdmin', cmd('vote narva raas'))

		await app.waitFor(() => warnsToAdmin().some((w) => /Every choice must be the same kind/.test(w)), {
			label: 'the mixed-field refusal',
			timeoutMs: 20_000,
		})
		expect(savedQueue(app)).toEqual(before)
	})

	// TODO(#750): SuperMod is out of the v10.7.0 layer data until it is updated
	it.skip('reports a choice the pool cannot meet and queues nothing', async () => {
		const before = savedQueue(app)
		// the mod layer is outside the pool: the test server does not have SuperMod installed
		app.emu.world.chat(admin, 'ChatAdmin', cmd('vote Narva_RAAS_v1 SU_Sanxian_Invasion_v2'))

		await app.waitFor(() => warnsToAdmin().some((w) => /No layer in the pool matches "SU_Sanxian_Invasion_v2"/.test(w)), {
			label: 'the unfilled-choice refusal',
			timeoutMs: 20_000,
		})
		expect(savedQueue(app)).toEqual(before)
	})

	// Restarting an aborted vote clears its result first, and that queue change stages a "ready" state the start then
	// replaces. Watchers must end on the running vote rather than on the staged state.
	it('restarts an aborted vote, and watchers end on the running vote', async () => {
		const itemId = savedQueue(app)[0].itemId
		const received: { code: string; state?: { code: string } | null; update?: { state?: { code: string } | null } }[] = []
		const ac = new AbortController()
		const watching = (async () => {
			const stream = await orpc.vote.watchUpdates({ serverId: app.serverId }, { signal: ac.signal })
			for await (const update of stream) received.push(update as (typeof received)[number])
		})().catch(() => {})
		try {
			await app.waitFor(() => received.some((u) => u.code === 'initial-state') || undefined, { label: 'the initial vote state' })

			const first = await orpc.vote.startVote({ serverId: app.serverId, kind: 'layer', itemId })
			expect(first.code).toBe('ok')
			const firstId = runningVoteId(first)
			expect((await orpc.vote.abortVote({ serverId: app.serverId, voteId: firstId })).code).toBe('ok')

			const second = await orpc.vote.startVote({ serverId: app.serverId, kind: 'layer', itemId })
			expect(second.code).toBe('ok')
			// anything staged behind the start is sent once its locks are released, and this call queues behind them
			await orpc.vote.cancelVoteAutostart({ serverId: app.serverId })

			const states = received.filter((u) => u.code === 'update' && u.update && 'state' in u.update)
			expect(states.at(-1)?.update?.state?.code).toBe('in-progress')

			const secondId = runningVoteId(second)
			expect((await orpc.vote.abortVote({ serverId: app.serverId, voteId: secondId })).code).toBe('ok')
		} finally {
			ac.abort()
			await watching
		}
	})

	it('starts the queued vote among the admins with /startvote --internal', async () => {
		app.emu.world.chat(admin, 'ChatAdmin', cmd('startvote -i -d 1m'))
		await app.waitFor(() => warnsToAdmin().some((w) => /Vote for the next layer \(internal\):/.test(w)), {
			label: 'the internal vote warned to the admins',
			timeoutMs: 20_000,
		})
		expect(await orpc.history.query({ query: { voteKind: 'layer', voteVoters: 'internal' } })).toMatchObject({ code: 'ok', total: 1 })

		// an earlier test's abort warned the same words, so only what follows this one counts
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('abortvote'))
		await app.waitFor(() => warnsToAdmin().some((w) => /The vote has been aborted/.test(w)), {
			label: 'the abort warned to the admins',
			timeoutMs: 20_000,
		})
	})

	it('runs a simple vote: broadcasts the choices, counts a vote, and ends it early', async () => {
		const queueBefore = savedQueue(app)
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('simplevote yes, not sure'))

		const started = await app.emu.expectCommand(/^AdminBroadcast /, { timeoutMs: 20_000 })
		expect(started.body).toMatch(/1\. yes/)
		expect(started.body).toMatch(/2\. not sure/)

		app.emu.world.chat(admin, 'ChatAll', '2')
		await app.waitFor(() => warnsToAdmin().some((w) => /Vote cast for not sure/.test(w)), {
			label: 'the vote cast receipt',
			timeoutMs: 20_000,
		})

		// an end aimed at another vote leaves this one running
		const stale = await orpc.vote.endVoteEarly({ serverId: app.serverId, voteId: 'not-this-vote' })
		expect(stale.code).toBe('err:vote-changed')

		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('endvote'))
		const ended = await app.emu.expectCommand(/^AdminBroadcast /, { timeoutMs: 20_000 })
		expect(ended.body).toMatch(/\[WINNER\] not sure/)

		const types = appEventTypes(app)
		expect(types).toContain('SLM_VOTE_STARTED')
		expect(types).toContain('SLM_VOTE_ENDED')
		expect(savedQueue(app)).toEqual(queueBefore)
	})

	it('refuses a mistyped option, naming the one it meant', async () => {
		app.emu.world.chat(admin, 'ChatAdmin', cmd('simplevote --intrnal Push, Hold'))
		await app.waitFor(() => warnsToAdmin().some((w) => /Unknown option "--intrnal"\. Did you mean --internal\?/.test(w)), {
			label: 'the unknown-option refusal',
			timeoutMs: 20_000,
		})
	})

	it('runs an internal simple vote among the admins, cast in admin chat', async () => {
		app.emu.world.chat(admin, 'ChatAdmin', cmd('simplevote -i --duration=1m Push, Hold'))
		await app.waitFor(() => warnsToAdmin().some((w) => /Vote \(internal\):/.test(w)), {
			label: 'the internal vote warned to the admins',
			timeoutMs: 20_000,
		})

		app.emu.world.chat(admin, 'ChatAll', '1')
		await app.waitFor(() => warnsToAdmin().some((w) => /Vote must be cast in AdminChat/.test(w)), {
			label: 'the wrong-chat refusal',
			timeoutMs: 20_000,
		})
		app.emu.world.chat(admin, 'ChatAdmin', '1')
		await app.waitFor(() => warnsToAdmin().some((w) => /Vote cast for Push/.test(w)), {
			label: 'the vote cast receipt',
			timeoutMs: 20_000,
		})

		// an earlier test's abort warned the same words, so only what follows this one counts
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('abortvote'))
		await app.waitFor(() => warnsToAdmin().some((w) => /The vote has been aborted/.test(w)), {
			label: 'the abort warned to the admins',
			timeoutMs: 20_000,
		})
	})

	// The simple votes above: a public one that "not sure" won, and an internal one between Push and Hold that was
	// aborted. Every vote event names its choices, and only the event that ended a vote has an outcome or a winner.
	it('finds vote events by kind, outcome, voters, choice and winner', async () => {
		const total = async (query: Record<string, unknown>) => {
			const res = await orpc.history.query({ query: query as never })
			if (res.code !== 'ok' || (res.type !== 'events' && res.type !== 'matches')) throw new Error(`query failed: ${res.code}`)
			return res.total
		}
		expect(await total({ voteKind: 'simple' })).toBe(4)
		expect(await total({ voteKind: 'simple', voteWinner: 'not sure' })).toBe(1)
		expect(await total({ voteKind: 'simple', voteOutcome: 'aborted', voteVoters: 'internal' })).toBe(1)
		// matched as a case-insensitive substring
		expect(await total({ voteChoice: 'pus' })).toBe(2)
		expect(await total({ type: 'matches', voteWinner: 'not sure' })).toBe(1)
	})

	it('reads words as choices without commas, and refuses a repeated choice', async () => {
		app.emu.world.chat(admin, 'ChatAdmin', cmd('simplevote yes not_sure Yes'))
		await app.waitFor(() => warnsToAdmin().some((w) => /"Yes" is listed twice/.test(w)), {
			label: 'the duplicate-choice refusal',
			timeoutMs: 20_000,
		})
		// the blocks below read the seeded queue's maps back from shownext
		await rearrange(app, { layerQueue: queue(LAYERS.sumariSeed), repeatRules: [...RRS.DEFAULT_RULES] })
	})
})

// A note reaches BattleMetrics from in game or from the web, and the web reads them back on demand. The stub stands
// in for BM, so what it holds is what a real profile would show. Kept ahead of the files' player churn: every player
// who joins costs BM requests at 60 a minute, and a note waits its turn behind them.
describe('battlemetrics notes', () => {
	const target = makePlayer({ name: 'note_target', steam: '76561198000000088', teamId: 2 })
	let orpc: TestOrpcClient
	const noteListRequests = () => app.bm.requestLog.filter((r) => r.method === 'GET' && r.path.includes('/relationships/notes')).length

	beforeAll(async () => {
		orpc = await createOrpcClient(app)
		app.emu.world.connectPlayer(target)
		await app.waitForRosterSync()
	}, 60_000)

	it('posts an in-game note signed by the admin who wrote it', async () => {
		app.emu.world.chat(admin, 'ChatAdmin', cmd('note note_target mic spam in local, twice'))

		await app.waitFor(() => warnsToAdmin().some((w) => /Added a note to note_target/.test(w)), {
			label: 'the note confirmation',
			timeoutMs: 20_000,
		})
		const [posted] = app.bm.notes.filter((n) => n.bmPlayerId === app.bm.findByEos(target.eos)?.bmPlayerId)
		expect(posted.note).toMatch(
			new RegExp(`^Note by .*test_admin_player \\(Steam ${ADMIN_STEAM_ID}\\) via SLM:\nmic spam in local, twice$`),
		)
		expect(posted.shared).toBe(true)
		expect(appEventTypes(app)).toContain('SLM_PLAYER_NOTE_ADDED')
	})

	it('lists only the notes every admin may read, newest first, crediting whoever wrote them', async () => {
		const bmPlayerId = app.bm.findByEos(target.eos)!.bmPlayerId
		app.bm.addNote({ bmPlayerId, note: 'Ban appeal accepted.', userName: 'Hyrax', createdAt: '2026-01-01T00:00:00.000Z' })
		app.bm.addNote({ bmPlayerId, note: 'my own reminder', userName: 'Hyrax', shared: false })

		const res = await orpc.battlemetrics.listPlayerNotes({ playerId: target.eos })
		if (res.code !== 'ok') throw new Error(`expected notes, got ${res.code}`)
		expect(res.notes.map((n) => [n.author, n.text])).toEqual([
			[{ kind: 'slm', name: expect.stringContaining('test_admin_player') }, 'mic spam in local, twice'],
			[{ kind: 'bm', name: 'Hyrax' }, 'Ban appeal accepted.'],
		])
	})

	it('adds a web note to the held list without asking BattleMetrics again, until asked to reload', async () => {
		const before = noteListRequests()
		const added = await orpc.battlemetrics.addNote({ playerIds: [target.eos], note: '  left mid-match again  ' })
		expect(added).toEqual({ code: 'ok', notedCount: 1, playerCount: 1 })

		const held = await orpc.battlemetrics.listPlayerNotes({ playerId: target.eos })
		if (held.code !== 'ok') throw new Error(`expected notes, got ${held.code}`)
		expect(held.notes[0]).toMatchObject({ author: { kind: 'slm' }, text: 'left mid-match again' })
		expect(noteListRequests()).toBe(before)

		const fresh = await orpc.battlemetrics.listPlayerNotes({ playerId: target.eos, fresh: true })
		if (fresh.code !== 'ok') throw new Error(`expected notes, got ${fresh.code}`)
		expect(fresh.notes).toHaveLength(3)
		expect(noteListRequests()).toBe(before + 1)
	})

	it('refuses a player BattleMetrics does not know', async () => {
		const stranger = makePlayer({ name: 'no_bm_profile', teamId: 2 })
		app.bm.unknownEosIds.add(stranger.eos)
		app.emu.world.connectPlayer(stranger)
		await app.waitForRosterSync()
		app.emu.world.chat(admin, 'ChatAdmin', cmd('note no_bm_profile hello'))
		await app.waitFor(() => warnsToAdmin().some((w) => /Unable to resolve player "no_bm_profile"/.test(w)), {
			label: 'the not-in-battlemetrics reply',
			timeoutMs: 20_000,
		})
		expect(await orpc.battlemetrics.addNote({ playerIds: [stranger.eos], note: 'hello' })).toEqual({
			code: 'err:none-added',
			playerCount: 1,
		})
	})

	// The admin's web account is linked to their in-game steam account, so a token saved on the web also signs what
	// they send from in game. Last in the block: it leaves notes on the target and ends with the token removed.
	describe('with a personal token', () => {
		const PERSONAL_TOKEN = 'personal-token-of-test-admin'
		const REVOKED_TOKEN = 'revoked-personal-token'
		const BM_USER = 'Test Admin on BM'
		const notesOnTarget = () => app.bm.notes.filter((n) => n.bmPlayerId === app.bm.findByEos(target.eos)?.bmPlayerId)

		beforeAll(() => {
			app.bm.personalTokens.set(PERSONAL_TOKEN, BM_USER)
			app.bm.revokedTokens.add(REVOKED_TOKEN)
		})

		it('refuses a token BattleMetrics rejects, and saves nothing', async () => {
			expect(await orpc.battlemetrics.setMyToken({ token: REVOKED_TOKEN })).toEqual({ code: 'err:token-rejected' })
			expect(savedBmToken(app, ADMIN_USER.discordId)).toBeUndefined()
		})

		it('saves an accepted token sealed', async () => {
			const res = await orpc.battlemetrics.setMyToken({ token: `  ${PERSONAL_TOKEN}  ` })
			expect(res.code).toBe('ok')
			const stored = savedBmToken(app, ADMIN_USER.discordId)
			expect(stored).toMatch(/^enc:v2:/)
			expect(stored).not.toContain(PERSONAL_TOKEN)
			expect((await orpc.battlemetrics.getMyToken()).updatedAt).not.toBeNull()
		})

		it('writes web notes and flags as the token owner, and reads with the org token', async () => {
			const readsBefore = app.bm.requestLog.length
			expect(await orpc.battlemetrics.addNote({ playerIds: [target.eos], note: 'written on the web' })).toMatchObject({ code: 'ok' })
			expect(notesOnTarget().at(-1)).toMatchObject({ userName: BM_USER, note: expect.stringMatching(/written on the web$/) })

			const seeder = app.bm.orgFlags[0]
			expect(await orpc.battlemetrics.addFlags({ playerIds: [target.eos], add: [{ id: seeder.id }] })).toMatchObject({
				code: 'ok',
				flaggedCount: 1,
			})
			const requests = app.bm.requestLog.slice(readsBefore)
			const writes = requests.filter((r) => r.method !== 'GET' && !r.path.startsWith('/players/quick-match'))
			expect(writes.length).toBeGreaterThan(0)
			expect(writes.every((r) => r.token === PERSONAL_TOKEN)).toBe(true)
			expect(requests.filter((r) => r.method === 'GET').every((r) => r.token !== PERSONAL_TOKEN)).toBe(true)
		})

		it('writes an in-game note as the owner of the linked account', async () => {
			app.emu.world.chat(admin, 'ChatAdmin', cmd('note note_target sent from in game'))
			await app.waitFor(() => notesOnTarget().some((n) => n.note.endsWith('sent from in game')), {
				label: 'the in-game note',
				timeoutMs: 20_000,
			})
			expect(notesOnTarget().at(-1)?.userName).toBe(BM_USER)
		})

		it('reports a token revoked after it was saved, rather than writing as the org', async () => {
			app.bm.revokedTokens.add(PERSONAL_TOKEN)
			const before = notesOnTarget().length
			expect(await orpc.battlemetrics.addNote({ playerIds: [target.eos], note: 'should not land' })).toEqual({
				code: 'err:personal-token-rejected',
			})
			app.emu.world.chat(admin, 'ChatAdmin', cmd('note note_target should not land either'))
			await app.waitFor(() => warnsToAdmin().some((w) => /rejected your personal token/.test(w)), {
				label: 'the rejected-token reply',
				timeoutMs: 20_000,
			})
			expect(notesOnTarget()).toHaveLength(before)
			app.bm.revokedTokens.delete(PERSONAL_TOKEN)
		})

		it('writes as the org again once the token is removed', async () => {
			expect(await orpc.battlemetrics.removeMyToken()).toEqual({ code: 'ok' })
			expect(savedBmToken(app, ADMIN_USER.discordId)).toBeUndefined()
			expect(await orpc.battlemetrics.addNote({ playerIds: [target.eos], note: 'back to the org' })).toMatchObject({ code: 'ok' })
			expect(notesOnTarget().at(-1)?.userName).not.toBe(BM_USER)
			const events = appEventTypes(app)
			expect(events).toContain('SLM_USER_ACCOUNT_CHANGED')
		})
	})
})

// An argument that doesn't resolve but is close to something that does becomes a question rather than a dead end.
// The pick is spliced back over the words the caller typed and the whole command runs again, so what these assert
// is that the second run reaches the handler with the chosen thing.
describe('choosing between near misses', () => {
	const alice = makePlayer({ name: 'Alice_The_Great' })
	const alicia = makePlayer({ name: 'Alicia' })

	beforeAll(async () => {
		app.emu.world.connectPlayer(alice)
		app.emu.world.connectPlayer(alicia)
		await app.waitForRosterSync()
	}, 60_000)

	// the choice list, which is the only warn that numbers its lines
	async function awaitPrompt(): Promise<string> {
		await app.waitFor(() => warnsToAdmin().some((w) => w.includes('1)')), { label: 'a choice list', timeoutMs: 20_000 })
		return warnsToAdmin().findLast((w) => w.includes('1)'))!
	}

	it('offers the closest players, and runs the command against the one picked', async () => {
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', `${cmd('warn')} alise stop that`)

		const prompt = await awaitPrompt()
		expect(prompt).toContain('Alice_The_Great')
		expect(prompt).toMatch(/Reply 1-\d, or 0 to cancel/)

		app.emu.world.chat(admin, 'ChatAdmin', '1')
		await app.waitFor(() => warnsTo(app, alice).some((w) => w.includes('stop that')), {
			label: 'the warn to Alice',
			timeoutMs: 20_000,
		})
		expect(warnsTo(app, alicia)).toHaveLength(0)
	})

	// a broadcast names a preset the same way an admin action names a reason, so it reaches the same machinery
	it('offers the closest broadcast preset, and sends the one picked', async () => {
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', `${cmd('broadcast')} seedrulez`)

		const prompt = await awaitPrompt()
		expect(prompt).toContain('Seeding Rules')

		app.emu.world.chat(admin, 'ChatAdmin', '1')
		const broadcast = await app.emu.expectCommand(/^AdminBroadcast .*Middle flag only/, { timeoutMs: 20_000 })
		expect(broadcast.body).toContain('Middle flag only')
	})

	it('asks once per mistyped argument and answers both from one message', async () => {
		app.emu.rcon.commandLog.length = 0
		// "alise" is nearly Alice_The_Great and "tq" is nearly the configured "tk" reason
		app.emu.world.chat(admin, 'ChatAdmin', `${cmd('warn')} alise tq`)

		const first = await awaitPrompt()
		expect(first).toContain('(1/2)')

		app.emu.world.chat(admin, 'ChatAdmin', '1 1')
		await app.waitFor(() => warnsTo(app, alice).some((w) => /teamkill/i.test(w)), {
			label: 'the teamkilling warn',
			timeoutMs: 20_000,
		})
	})

	it('keeps the question open when the number is out of range', async () => {
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', `${cmd('warn')} alise stop that`)
		await awaitPrompt()

		app.emu.world.chat(admin, 'ChatAdmin', '9')
		await app.waitFor(() => warnsToAdmin().some((w) => /Pick 1-/.test(w)), { label: 'the out-of-range reply', timeoutMs: 20_000 })

		app.emu.world.chat(admin, 'ChatAdmin', '1')
		await app.waitFor(() => warnsTo(app, alice).some((w) => w.includes('stop that')), {
			label: 'the warn to Alice',
			timeoutMs: 20_000,
		})
	})

	it('discards the question when the caller runs another command', async () => {
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', `${cmd('warn')} alise stop that`)
		await awaitPrompt()

		app.emu.world.chat(admin, 'ChatAdmin', cmd('shownext'))
		await app.waitFor(() => warnsToAdmin().some((w) => /Discarded the pending choice/.test(w)), {
			label: 'the discard notice',
			timeoutMs: 20_000,
		})

		// the number now means nothing to the prompt. A later command's reply is the marker that it was read and
		// dropped, rather than a sleep long enough to hope nothing was coming.
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', '1')
		app.emu.world.chat(admin, 'ChatAdmin', cmd('shownext'))
		await app.waitFor(() => warnsToAdmin().some((w) => /Gorodok|Sumari|Harju/i.test(w)), {
			label: 'the reply to the command sent after the number',
			timeoutMs: 20_000,
		})
		expect(warnsTo(app, alice)).toHaveLength(0)
	})
})

// Teamswaps, driven from the same admin chat. `swapnow` acts immediately over RCON; `swapnext` is held
// until the map rolls, which is the interesting one: the swap has to survive a roll and then be applied
// against the new match's roster.
describe('teamswaps', () => {
	const target = makePlayer({ name: ' swap_target', teamId: 2 })

	beforeAll(async () => {
		app.emu.world.connectPlayer(target)
		app.emu.world.connectPlayer(otherAdmin)
		await app.waitForRosterSync()
	}, 60_000)

	function forceChangesFor(eosId: string) {
		return app.emu.rcon.commandLog.filter((c) => c.body === `AdminForceTeamChange ${eosId}`)
	}

	// the app event a player's team change in the current match was attributed to, if it landed and carried one
	function teamChangeAppEventType(eos: string) {
		const db = app.readDb()
		try {
			const row = db
				.prepare(
					`SELECT ae.type as type FROM serverEvents se
					 JOIN playerEventIndex pei ON pei.serverEventId = se.id
					 LEFT JOIN appEvents ae ON ae.id = se.appEventId
					 WHERE se.type = 'PLAYER_CHANGED_TEAM' AND se.matchId = ? AND pei.playerId = ?
					 ORDER BY se.id DESC LIMIT 1`,
				)
				.get(latestMatch(app).id, eos) as { type: string | null } | undefined
			return row?.type ?? null
		} finally {
			db.close()
		}
	}

	it(cmd('swapnow moves the player to the other team immediately'), async () => {
		const startingTeam = target.teamId
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(admin, 'ChatAdmin', cmd('swapnow swap_target'))

		await app.waitFor(() => forceChangesFor(target.eos).length > 0, {
			label: 'AdminForceTeamChange for the target',
			timeoutMs: 20_000,
		})
		// the emulated server acted on it, so the roster the app polls now disagrees with the old teams
		expect(target.teamId).not.toBe(startingTeam)

		// the command was typed in admin chat, where the other admin already read it, so the swap does not
		// also reach him as a warn. A roster sync is two polls, long enough for a notification to have landed
		await app.waitForRosterSync()
		expect(warnsTo(app, otherAdmin)).toHaveLength(0)
	})

	// The optional destination team is what makes the swap commands safe to run twice: without it they always mean
	// "the other team", so a repeat undoes the first run.
	it(cmd('swapnow with a destination leaves a player already on it alone'), async () => {
		const settled = makePlayer({ name: ' swap_settled', teamId: 1 })
		app.emu.world.connectPlayer(settled)
		await app.waitForRosterSync()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(admin, 'ChatAdmin', cmd('swapnow swap_settled 1'))

		await app.waitFor(() => warnsToAdmin().some((w) => /is already on/i.test(w)), {
			label: 'the no-op reply to the admin',
			timeoutMs: 20_000,
		})
		expect(forceChangesFor(settled.eos)).toHaveLength(0)
		expect(settled.teamId).toBe(1)

		// naming the other team still moves him, so the destination is being read rather than ignored
		app.emu.world.chat(admin, 'ChatAdmin', cmd('swapnow swap_settled 2'))
		await app.waitFor(() => forceChangesFor(settled.eos).length > 0, {
			label: 'AdminForceTeamChange for the target',
			timeoutMs: 20_000,
		})
		expect(settled.teamId).toBe(2)
	})

	it(cmd('swapnext with a destination reports a repeat instead of failing on it'), async () => {
		const twice = makePlayer({ name: ' swap_twice', teamId: 1 })
		app.emu.world.connectPlayer(twice)
		await app.waitForRosterSync()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(admin, 'ChatAdmin', cmd('swapnext swap_twice 2'))
		await app.waitFor(() => warnsToAdmin().some((w) => /^AdminWarn \S+ Queued /.test(w)), {
			label: 'the swap queued',
			timeoutMs: 20_000,
		})

		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('swapnext swap_twice 2'))
		await app.waitFor(() => warnsToAdmin().some((w) => /is already queued to swap/i.test(w)), {
			label: 'the repeat reported as already queued',
			timeoutMs: 20_000,
		})
		expect(warnsToAdmin().join('\n')).not.toMatch(/already marked/i)
		expect(forceChangesFor(twice.eos)).toHaveLength(0)

		// the roll test below queues its own swap and reads what the roll executed, so this one is not left standing
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(admin, 'ChatAdmin', cmd('clearswaps'))
		await app.waitFor(() => warnsToAdmin().some((w) => /Cleared/i.test(w)), { label: 'the queue cleared', timeoutMs: 20_000 })
	})

	it(cmd('swapnext holds the swap until the map rolls, then applies it'), async () => {
		const held = makePlayer({ name: ' swap_later', teamId: 2 })
		app.emu.world.connectPlayer(held)
		await app.waitForRosterSync()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(admin, 'ChatAdmin', cmd('swapnext swap_later'))

		// the app acknowledges the request to the admin, but leaves the player where they are
		await app.waitFor(() => warnsToAdmin().length > 0, {
			label: 'acknowledgement to the admin',
			timeoutMs: 20_000,
		})
		expect(forceChangesFor(held.eos)).toHaveLength(0)
		expect(held.teamId).toBe(2)

		// and it survives to the other side of the roll, where it is finally applied. The roll itself
		// moves every player to the other team index (see World.swapTeamsOnRoll), which is what keeps a
		// player's *side* stable across matches -- so honouring the swap means moving them back. It also
		// leaves them unsorted for a poll (World.sortTeamsLateOnRoll): the queue has to live through a
		// roster that lists neither their old team nor their new one.
		app.emu.world.endMatch()
		app.emu.world.startNewGame()
		await app.waitForRosterSync()

		await app.waitFor(() => forceChangesFor(held.eos).length > 0, {
			label: 'the held swap applied after the roll',
			timeoutMs: 30_000,
		})
		expect(held.teamId).toBe(2)

		// draining the queue and forcing the switch are one action, and log one event. A SLM_TEAM_CHANGE_FORCED
		// beside the execution's SLM_TEAMSWAPS_UPDATED says the same thing twice in the activity feed.
		const eventTypes = appEventTypes(app, latestMatch(app).id)
		expect(eventTypes).toContain('SLM_TEAMSWAPS_UPDATED')
		expect(eventTypes).not.toContain('SLM_TEAM_CHANGE_FORCED')

		// and the one event still claims the team changes it caused, so they fold into it rather than reading
		// as a player switching sides on their own
		await app.waitForRosterSync()
		await app.waitFor(() => teamChangeAppEventType(held.eos) !== null, {
			label: 'the applied swap attributed to the execution',
			timeoutMs: 20_000,
		})
		expect(teamChangeAppEventType(held.eos)).toBe('SLM_TEAMSWAPS_UPDATED')
	})

	// A squad leader crossing teams leaves their old squad behind. The app validates the ListPlayers/ListSquads pair
	// and refetches when they disagree, and a squad with members but no leader never resolves: the retries run out
	// and the server instance is torn down. This is the swap the sandbox panel makes, so it is the one that killed it.
	it('survives the squad leader of a squad with other members changing team', async () => {
		const leader = makePlayer({ name: ' squad_leader_swap', teamId: 1 })
		const member = makePlayer({ name: ' squad_member_stays', teamId: 1 })
		app.emu.world.connectPlayer(leader)
		app.emu.world.connectPlayer(member)
		const squad = app.emu.world.createSquad(leader, 'BRAVO')
		app.emu.world.joinSquad(member, squad)
		await app.waitForRosterSync()

		app.emu.world.setTeam(leader, leader.teamId === 1 ? 2 : 1)

		// the squad outlives them, led by whoever is left
		expect(app.emu.world.squadMembers(squad).map((p) => p.name)).toEqual([member.name])
		expect(member.isLeader).toBe(true)

		// and the app polls straight through it rather than giving up on the server
		await app.waitForRosterSync()
		expect(fs.readFileSync(app.logFile, 'utf8')).not.toContain('tearing the server down')
	})
})

// The player-initiated switch queue. /switch swaps the sender immediately when their team can spare them, and
// queues them otherwise; the queue drains by mutual swaps, by the population rule, or by moving a fresh connect
// aside. One journey drives it: each test leaves the queue empty for the next, and the roll test runs last.
describe('switch requests', () => {
	let fillerCounter = 0

	function teamCount(teamId: 1 | 2) {
		return app.emu.world.playerList().filter((p) => p.teamId === teamId).length
	}

	// tops up the smaller team with filler players. Only safe while the queue is empty: a fresh connect while
	// someone is waiting is a connector, which is its own test below.
	async function evenTeams() {
		while (teamCount(1) !== teamCount(2)) {
			const smaller = teamCount(1) < teamCount(2) ? 1 : 2
			app.emu.world.connectPlayer(makePlayer({ name: `srq_filler_${fillerCounter++}`, teamId: smaller }))
		}
		await app.waitForRosterSync()
	}

	function forceChangesFor(eosId: string) {
		return app.emu.rcon.commandLog.filter((c) => c.body === `AdminForceTeamChange ${eosId}`)
	}

	function savedSwitchRequests(): string | null {
		const db = app.readDb()
		try {
			const row = db.prepare(`SELECT switchRequests FROM servers`).get() as { switchRequests: string | null } | undefined
			return row?.switchRequests ?? null
		} finally {
			db.close()
		}
	}

	it(cmd('switch swaps immediately when the sender team is larger'), async () => {
		await evenTeams()
		const switcher = app.emu.world.connectPlayer(makePlayer({ name: 'srq_now', teamId: 1 }))
		await app.waitForRosterSync()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(switcher, 'ChatAll', cmd('switch'))

		await app.waitFor(() => forceChangesFor(switcher.eos).length > 0, {
			label: 'the immediate switch',
			timeoutMs: 20_000,
		})
		expect(switcher.teamId).toBe(2)
		await app.waitFor(() => appEventTypes(app, latestMatch(app).id).includes('SLM_SWITCH_REQUESTS_FULFILLED'), {
			label: 'the fulfillment recorded',
			timeoutMs: 20_000,
		})
	})

	it(cmd('switch queues on even teams, telling the player their spot and how to cancel'), async () => {
		await evenTeams()
		const waiter = app.emu.world.connectPlayer(makePlayer({ name: 'srq_waiter', teamId: 1 }))
		await evenTeams()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(waiter, 'ChatAll', cmd('switch'))

		await app.waitFor(() => warnsTo(app, waiter).some((w) => w.includes('#1 in line')), {
			label: 'the queue confirmation',
			timeoutMs: 20_000,
		})
		const confirmation = warnsTo(app, waiter).find((w) => w.includes('#1 in line'))!
		expect(confirmation).toContain(cmd('cancelswitch'))
		expect(forceChangesFor(waiter.eos)).toHaveLength(0)

		// the queue survives an SLM restart, so it is persisted as it changes
		await app.waitFor(() => (savedSwitchRequests() ?? '').includes(waiter.eos), {
			label: 'the request persisted',
			timeoutMs: 20_000,
		})
	})

	it('pairs a waiter from each side into a mutual swap', async () => {
		// srq_waiter is still queued from the previous test. The opposite-side player must not be a fresh
		// connect (that is the connector rule); a filler from evenTeams has been on team 2 long enough.
		const waiter = app.emu.world.findPlayer('srq_waiter')!
		const opposite = app.emu.world.playerList().find((p) => p.teamId === 2 && p.name.startsWith('srq_filler'))!
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(opposite, 'ChatAll', cmd('switch'))

		await app.waitFor(() => forceChangesFor(waiter.eos).length > 0 && forceChangesFor(opposite.eos).length > 0, {
			label: 'both sides of the mutual swap',
			timeoutMs: 20_000,
		})
		expect(waiter.teamId).toBe(2)
		expect(opposite.teamId).toBe(1)
	})

	it(cmd('cancelswitch drops the request, moving everyone behind up a spot'), async () => {
		await evenTeams()
		const first = app.emu.world.connectPlayer(makePlayer({ name: 'srq_cancel_a', teamId: 1 }))
		const second = app.emu.world.connectPlayer(makePlayer({ name: 'srq_cancel_b', teamId: 1 }))
		await evenTeams()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(first, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, first).some((w) => w.includes('#1 in line')), { label: 'first queued', timeoutMs: 20_000 })
		app.emu.world.chat(second, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, second).some((w) => w.includes('#2 in line')), { label: 'second queued', timeoutMs: 20_000 })

		app.emu.world.chat(first, 'ChatAll', cmd('cancelswitch'))
		await app.waitFor(() => warnsTo(app, first).some((w) => /has been cancelled/.test(w)), {
			label: 'the cancellation confirmed',
			timeoutMs: 20_000,
		})
		await app.waitFor(() => warnsTo(app, second).some((w) => /moved up: now #1/.test(w)), {
			label: 'the second waiter promoted',
			timeoutMs: 20_000,
		})
		expect(forceChangesFor(first.eos)).toHaveLength(0)
		expect(forceChangesFor(second.eos)).toHaveLength(0)

		// leave the queue empty for the next test
		app.emu.world.chat(second, 'ChatAll', cmd('cancelswitch'))
		await app.waitFor(() => warnsTo(app, second).some((w) => /has been cancelled/.test(w)), {
			label: 'the cleanup cancellation',
			timeoutMs: 20_000,
		})
	})

	it('drops a waiter who disconnects, promoting the one behind them', async () => {
		await evenTeams()
		const leaver = app.emu.world.connectPlayer(makePlayer({ name: 'srq_leaver', teamId: 1 }))
		const stays = app.emu.world.connectPlayer(makePlayer({ name: 'srq_stays', teamId: 1 }))
		await evenTeams()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(leaver, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, leaver).some((w) => w.includes('#1 in line')), { label: 'leaver queued', timeoutMs: 20_000 })
		app.emu.world.chat(stays, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, stays).some((w) => w.includes('#2 in line')), { label: 'stays queued', timeoutMs: 20_000 })

		app.emu.world.disconnectPlayer(leaver)

		await app.waitFor(() => warnsTo(app, stays).some((w) => /moved up: now #1/.test(w)), {
			label: 'the remaining waiter promoted',
			timeoutMs: 20_000,
		})

		// the leaver was on the waiter's own team, so the disconnect made that team the smaller one: the
		// promotion changes nothing about whether the waiter may switch
		await app.waitForRosterSync()
		expect(forceChangesFor(stays.eos)).toHaveLength(0)
		expect(stays.teamId).toBe(1)

		app.emu.world.chat(stays, 'ChatAll', cmd('cancelswitch'))
		await app.waitFor(() => warnsTo(app, stays).some((w) => /has been cancelled/.test(w)), {
			label: 'the cleanup cancellation',
			timeoutMs: 20_000,
		})
	})

	it('moves a fresh connect aside to make room for a waiter', async () => {
		await evenTeams()
		const waiter = app.emu.world.connectPlayer(makePlayer({ name: 'srq_conn_waiter', teamId: 1 }))
		await evenTeams()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(waiter, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, waiter).some((w) => w.includes('#1 in line')), { label: 'the waiter queued', timeoutMs: 20_000 })

		// a fresh player lands on the waiter's target team, which would otherwise block the queue forever
		const fresh = app.emu.world.connectPlayer(makePlayer({ name: 'srq_fresh', teamId: 2 }))

		await app.waitFor(() => forceChangesFor(fresh.eos).length > 0 && forceChangesFor(waiter.eos).length > 0, {
			label: 'the connector moved and the waiter fulfilled',
			timeoutMs: 25_000,
		})
		expect(fresh.teamId).toBe(1)
		expect(waiter.teamId).toBe(2)
	})

	it('never yanks a rejoining player to make room', async () => {
		// the disconnect happens before anyone queues, so it can't hand its slot to the queue
		const rejoiner = app.emu.world.connectPlayer(makePlayer({ name: 'srq_rejoiner', teamId: 2 }))
		await app.waitForRosterSync()
		app.emu.world.disconnectPlayer(rejoiner)
		await evenTeams()

		const waiter = app.emu.world.connectPlayer(makePlayer({ name: 'srq_rejoin_waiter', teamId: 1 }))
		await evenTeams()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(waiter, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, waiter).some((w) => w.includes('#1 in line')), { label: 'the waiter queued', timeoutMs: 20_000 })

		// he disconnected this match, so his rejoin onto the waiter's target team is not a free slot
		rejoiner.teamId = 2
		app.emu.world.connectPlayer(rejoiner)
		await app.waitForRosterSync()
		await app.waitForRosterSync()

		expect(forceChangesFor(rejoiner.eos)).toHaveLength(0)
		expect(forceChangesFor(waiter.eos)).toHaveLength(0)

		app.emu.world.chat(waiter, 'ChatAll', cmd('cancelswitch'))
		await app.waitFor(() => warnsTo(app, waiter).some((w) => /has been cancelled/.test(w)), {
			label: 'the cleanup cancellation',
			timeoutMs: 20_000,
		})
	})

	it('resets the queue when the map rolls', async () => {
		await evenTeams()
		const waiter = app.emu.world.connectPlayer(makePlayer({ name: 'srq_roll_waiter', teamId: 1 }))
		await evenTeams()
		app.emu.rcon.commandLog.length = 0

		app.emu.world.chat(waiter, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, waiter).some((w) => w.includes('#1 in line')), { label: 'the waiter queued', timeoutMs: 20_000 })

		app.emu.world.endMatch()
		app.emu.world.startNewGame()
		await app.waitForRosterSync()

		await app.waitFor(() => savedSwitchRequests() === null || !savedSwitchRequests()!.includes(waiter.eos), {
			label: 'the persisted queue cleared',
			timeoutMs: 25_000,
		})

		// a fresh request starts at the front, so nothing of the old queue survived
		await evenTeams()
		app.emu.rcon.commandLog.length = 0
		app.emu.world.chat(waiter, 'ChatAll', cmd('switch'))
		await app.waitFor(() => warnsTo(app, waiter).some((w) => w.includes('#1 in line')), {
			label: 'a fresh #1 after the roll',
			timeoutMs: 20_000,
		})
	})
})

// Linking is the one command a player runs before they are anybody: it turns the account they are playing on into
// the account SLM knows. The test never tells the app which steam id to link, which is the point -- it reads it off
// the chat sender.
describe('linking a steam account', () => {
	const LINK_STEAM_ID = '76561198000000077'
	const linker = makePlayer({ name: 'link_test_player', steam: LINK_STEAM_ID, teamId: 1 })
	let orpc: TestOrpcClient

	beforeAll(async () => {
		orpc = await createOrpcClient(app)
		app.emu.world.connectPlayer(linker)
		await app.waitForRosterSync()
	}, 60_000)

	async function myLinkedSteamIds(): Promise<string[]> {
		const res = await orpc.users.getMyLinkedSteamAccounts()
		return res.code === 'ok' ? res.links.map((link) => link.steamId) : []
	}

	it('refuses a code nobody minted', async () => {
		app.emu.world.chat(linker, 'ChatAll', cmd('link ZZZZZZ'))
		await app.waitFor(() => warnsTo(app, linker).some((w) => w.includes('not valid')), {
			label: 'a rejection of the made-up code',
			timeoutMs: 20_000,
		})
		expect(await myLinkedSteamIds()).not.toContain(LINK_STEAM_ID)
	})

	it('answers a player whose link names somebody who has never signed in', async () => {
		const assigned = makePlayer({ name: 'assigned_link_player', steam: ASSIGNED_STEAM_ID, teamId: 2 })
		app.emu.world.connectPlayer(assigned)
		await app.waitForRosterSync()
		app.emu.world.chat(assigned, 'ChatAll', cmd('link ZZZZZZ'))
		await app.waitFor(() => warnsTo(app, assigned).some((w) => w.includes('not valid')), {
			label: 'a rejection of the made-up code',
			timeoutMs: 20_000,
		})
	})

	it('links the sender of a minted code, and spends it', async () => {
		const minted = await orpc.users.beginSteamLinkVerification()
		expect(minted.code).toBe('ok')

		app.emu.world.chat(linker, 'ChatAll', cmd(`link ${minted.verificationCode}`))
		await app.waitFor(async () => (await myLinkedSteamIds()).includes(LINK_STEAM_ID), {
			label: 'the sender steam id linked to the caller',
			timeoutMs: 20_000,
		})

		const before = warnsTo(app, linker).length
		app.emu.world.chat(linker, 'ChatAll', cmd(`link ${minted.verificationCode}`))
		await app.waitFor(
			() => {
				const warns = warnsTo(app, linker)
				return warns.length > before && warns.at(-1)!.includes('not valid')
			},
			{ label: 'the second use of the same code refused', timeoutMs: 20_000 },
		)
	})
})
