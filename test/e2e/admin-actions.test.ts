import { type EmuPlayer, makePlayer } from '@/emulator'
import type * as AppEvents from '@/models/app-events.models'
import * as CHAT from '@/models/chat.models'
import * as HQ from '@/models/history.models'

import { type AppFixture, createAppFixture } from '../harness/app-fixture'
import { LAYERS, queue } from '../harness/arrange'
import * as Dash from '../harness/dashboard'
import { appEventData, appEventTypes, incidentsOf, latestMatch, matchOrdinal } from '../harness/inspect'
import { createOrpcClient, type TestOrpcClient } from '../harness/orpc-client'
import { expect, test } from './fixtures'

// Admin actions taken from the teams panel: on one player, on a selection of several, on a whole
// squad, and the team swap. Each has to reach the game over RCON carrying the reason the admin
// picked -- the UI saying it happened is not the same as it having happened. One roster carries the
// whole file; the destructive actions (kick, disband) run last.

const REASONS = [
	{
		label: 'Toxicity',
		keywords: ['tox'],
		actionTexts: { warn: 'Cut out the toxicity', kick: 'Kicked for toxicity', kill: 'Killed for toxicity' },
	},
]

let app: AppFixture
let leader: EmuPlayer
let member: EmuPlayer
let loner: EmuPlayer
let swapee: EmuPlayer
let rpc: TestOrpcClient | undefined

test.beforeAll(async () => {
	app = await createAppFixture({
		layerQueue: queue(LAYERS.gorodokRaas),
		globalSettings: (s) => {
			s.adminMessageShorthands = REASONS as typeof s.adminMessageShorthands
			// only the kick insists on a reason, so the other dialogs keep their immediate confirm
			s.requireReasonFor = ['kick'] as typeof s.requireReasonFor
			// a configured grouping is the mode in effect, so the group column shows parties only once Party is picked
			s.playerGroupings = { Admins: { rules: [{ type: 'server-admin', group: 'Admin' }], groups: {} } } as typeof s.playerGroupings
		},
		serverSettings: (s) => {
			s.teamswapCounterbalance.enabled = true
			s.teamswapCounterbalance.rosterChangeDelay = 8_000
		},
	})
	leader = app.emu.world.connectPlayer(makePlayer({ name: ' sq_leader', teamId: 1 }))
	member = app.emu.world.connectPlayer(makePlayer({ name: ' sq_member', teamId: 1 }))
	loner = app.emu.world.connectPlayer(makePlayer({ name: ' loner', teamId: 2 }))
	swapee = app.emu.world.connectPlayer(makePlayer({ name: ' e2e_swapee', teamId: 2 }))
	const squad = app.emu.world.createSquad(leader, 'ALPHA')
	app.emu.world.joinSquad(member, squad)
	await app.waitForRosterSync()
})

test.afterAll(async () => {
	await app?.dispose()
})

function warnsTo(eosId: string): string[] {
	return app.emu.rcon.commandLog.filter((c) => c.body.startsWith(`AdminWarn "${eosId}"`)).map((c) => c.body)
}

test.describe('admin actions from the teams panel', () => {
	test.beforeEach(async ({ page }) => {
		app.emu.rcon.commandLog.length = 0
		await page.goto(app.loginUrl())
		await Dash.showTeams(page)
	})

	test('warning one player, with a configured reason', async ({ page }) => {
		const panel = Dash.teamsSection(page)

		const row = panel.getByRole('row', { name: /sq_member/ })
		await expect(row).toBeVisible({ timeout: 20_000 })
		await row.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Warn' }).click()
		const dialog = page.getByRole('alertdialog', { name: 'Warn Player' })
		// the reason list opens with the dialog, and warning is held until one is picked
		const confirm = dialog.getByRole('button', { name: 'Warn', exact: true })
		await expect(confirm).toBeDisabled()
		// the submit chord in the open reason list picks the highlighted reason and leaves the dialog open, and a
		// second one warns
		await page.keyboard.type('Toxicity')
		await expect(page.getByRole('option', { name: 'Toxicity', exact: true })).toHaveAttribute('aria-selected', 'true')
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect(page.getByRole('option', { name: 'Toxicity', exact: true })).toBeHidden()
		await expect(confirm).toBeEnabled()
		await page.keyboard.press('ControlOrMeta+Enter')
		await expect(confirm).toBeHidden()

		await app.waitFor(() => warnsTo(member.eos).length > 0, { label: 'the warn reaching the game', timeoutMs: 20_000 })
		expect(warnsTo(member.eos)[0]).toContain('Cut out the toxicity')
		expect(warnsTo(leader.eos)).toHaveLength(0)
	})

	// the warn above, read back from the player's details window
	test("the details window's incidents tab counts the player's incidents, and shows one in the player's activity", async ({ page }) => {
		const panel = Dash.teamsSection(page)
		const row = panel.getByRole('row', { name: /sq_member/ })
		await expect(row).toBeVisible({ timeout: 20_000 })
		await row.getByRole('button', { name: 'sq_member' }).click()
		// the incident window's title also names the player, after a colon
		const window = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /sq_member(?!:)/ }) })

		const activityTab = window.getByRole('tab', { name: 'Server Activity' })
		await expect(activityTab).toHaveAttribute('aria-selected', 'true')
		const incidentsTab = window.getByRole('tab', { name: /Admin Incidents/ })
		await expect(incidentsTab).toHaveText(/Admin Incidents\s*1/, { timeout: 20_000 })
		await incidentsTab.click()

		const summary = window.getByRole('region', { name: 'Incident totals' })
		await expect(summary.getByRole('listitem').filter({ hasText: 'warn 1' })).toBeVisible()
		await expect(summary.getByRole('link', { name: 'Toxicity 1' })).toBeVisible()

		const timeline = window.getByRole('region', { name: 'Timeline' })
		const incident = timeline.getByRole('listitem').filter({ hasText: 'warn Toxicity' })
		await expect(incident).toBeVisible()
		await incident.getByRole('button', { name: /warn Toxicity/ }).click()

		const incidentWindow = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /sq_member: warn Toxicity/ }) })
		const activity = incidentWindow.getByRole('region', { name: 'Activity' })
		await expect(activity.locator('[data-selected]').filter({ hasText: 'Cut out the toxicity' })).toBeVisible({ timeout: 20_000 })
		await expect(timeline).toBeVisible()
		await expect(activity.getByRole('link', { name: 'Open in History' })).toHaveAttribute('href', /[?&]sel=/)
		await activity.getByRole('button', { name: 'This player' }).click()
		await expect(activity.getByRole('button', { name: 'This player' })).toHaveAttribute('aria-pressed', 'true')
		await expect(activity.locator('[data-selected]').filter({ hasText: 'Cut out the toxicity' })).toBeVisible()
		await incidentWindow.getByRole('button', { name: 'Pin window' }).click()
		await expect(incidentWindow.getByRole('button', { name: 'Unpin window' })).toBeVisible()
		// opening it again raises the window it already has
		await incident.getByRole('button', { name: /warn Toxicity/ }).click()
		await expect(incidentWindow).toHaveCount(1)
		// a window behind another takes a click on its first press, not only on the second
		await activityTab.click()
		await expect(activityTab).toHaveAttribute('aria-selected', 'true')
		await incidentWindow.getByRole('button', { name: 'Close window' }).click()
		await window.getByRole('button', { name: 'Close window' }).click()

		// the history page's players result, narrowed to the incidents with that reason
		rpc ??= await createOrpcClient(app)
		const res = await rpc.history.query({
			query: { ...HQ.DEFAULT_QUERY, type: 'players', reasons: ['Toxicity'], minIncidents: 1 },
			format: 'wire',
		})
		expect(res.code === 'ok' && res.type === 'players' ? res.total : res).toBe(1)
	})

	test('killing a selection of players', async ({ page }) => {
		const panel = Dash.teamsSection(page)

		// select two players across both teams
		for (const name of [/sq_member/, /loner/]) {
			const row = panel.getByRole('row', { name })
			await expect(row).toBeVisible({ timeout: 20_000 })
			await row.getByRole('checkbox').first().check()
		}

		await panel.getByRole('row', { name: /loner/ }).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Kill' }).click()
		await page.getByRole('button', { name: 'Kill', exact: true }).click()

		// a kill is two force-switches ~1s apart (there is no kill command), so each selected player
		// gets the pair -- and both of them do
		for (const player of [member, loner]) {
			await app.waitFor(() => app.emu.rcon.commandLog.filter((c) => c.body === `AdminForceTeamChange ${player.eos}`).length >= 2, {
				label: `both force-switches for ${player.name.trim()}`,
				timeoutMs: 25_000,
			})
		}
	})

	test('swapping a player now', async ({ page }) => {
		const teamsPanel = Dash.teamsSection(page)
		const row = teamsPanel.getByRole('row', { name: /e2e_swapee/ })
		await expect(row).toBeVisible({ timeout: 20_000 })
		const startingTeam = swapee.teamId

		await row.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Swap Now' }).click()
		// destructive actions ask first
		await page.getByRole('button', { name: 'Swap Now' }).click()

		// the game server actually moved them
		await app.waitFor(() => app.emu.rcon.commandLog.some((c) => c.body === `AdminForceTeamChange ${swapee.eos}`), {
			label: 'AdminForceTeamChange for the player',
			timeoutMs: 20_000,
		})
		expect(swapee.teamId).not.toBe(startingTeam)
	})

	// the name is a delegated window opener (see components/feed/interactions.ts): its click is only handled
	// once it reaches the document, so any row handler that swallowed it would leave the name inert
	test("clicking a name opens that player's details window", async ({ page }) => {
		const panel = Dash.teamsSection(page)

		const row = panel.getByRole('row', { name: /sq_member/ })
		await expect(row).toBeVisible({ timeout: 20_000 })
		await row.getByRole('button', { name: 'sq_member' }).click()

		const window = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /sq_member/ }) })
		await expect(window).toBeVisible({ timeout: 20_000 })
		// the row's own click handler toggles selection, and it has to stay out of this one
		await expect(row.getByRole('checkbox').first()).not.toBeChecked()
		await expect(window.getByRole('button', { name: 'Show previous usernames' })).toHaveCount(0)
		await window.getByRole('button', { name: 'Close window' }).click()
	})

	test("the details window lists a renamed player's previous usernames", async ({ page }) => {
		const panel = Dash.teamsSection(page)
		member.name = ' sq_member_renamed'
		try {
			const button = panel.getByRole('button', { name: 'sq_member_renamed' })
			await expect(button).toBeVisible({ timeout: 20_000 })
			await button.click()

			const window = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /sq_member_renamed/ }) })
			await window.getByRole('button', { name: 'Show previous usernames' }).click()
			const list = page.getByRole('list').filter({ hasText: 'Current since' })
			await expect(list.getByRole('listitem')).toHaveCount(2)
			await expect(list.getByRole('listitem').nth(0).getByRole('button', { name: 'sq_member_renamed', exact: true })).toBeVisible()
			await expect(list.getByRole('listitem').nth(1).getByRole('button', { name: 'sq_member', exact: true })).toBeVisible()
			await page.keyboard.press('Escape')
			await window.getByRole('button', { name: 'Close window' }).click()
		} finally {
			// the later tests find this player by the original name
			member.name = ' sq_member'
			await expect(panel.getByRole('button', { name: 'sq_member', exact: true })).toBeVisible({ timeout: 20_000 })
		}
	})

	// a party can span both teams, so a party filter or selection is not limited to one table
	test('the party grouping mode filters, sorts and selects by party, and the vehicle and kit show behind spoilers', async ({ page }) => {
		leader.partyId = '#3'
		loner.partyId = '#3'
		member.partyId = '#1'
		member.vehicle = 'minsk400 (Driver)'
		const panel = Dash.teamsSection(page)
		// the squad's own row names its creator too ("created by sq_leader"), so exclude it
		const leaderRow = panel.getByRole('row', { name: /sq_leader/ }).filter({ hasNotText: 'created by' })
		const memberRow = panel.getByRole('row', { name: /sq_member/ })
		await expect(leaderRow).toBeVisible({ timeout: 20_000 })
		await panel.locator('[data-tour=teams-grouping]').getByRole('combobox').click()
		await page.getByRole('option', { name: 'Party', exact: true }).click()
		await expect(leaderRow.getByRole('cell', { name: '#3', exact: true })).toBeVisible({ timeout: 20_000 })
		await expect(memberRow.getByRole('cell', { name: '#1', exact: true })).toBeVisible()

		const groupHeader = panel.getByRole('columnheader', { name: /^Group/ }).first()
		await groupHeader.getByRole('combobox').click()
		await page.getByRole('option', { name: '#3', exact: true }).click()
		await expect(memberRow).toBeHidden()
		await expect(panel.getByRole('row', { name: /loner/ })).toBeVisible()
		await groupHeader.getByRole('combobox').click()
		await page.getByRole('option', { name: 'All', exact: true }).click()
		await expect(memberRow).toBeVisible()

		// ascending puts #1 ahead of #3 within team 1
		await groupHeader.getByText('Group', { exact: true }).click()
		const team1Names = panel.getByRole('row').filter({ hasText: /sq_leader|sq_member/ })
		await expect(team1Names).toHaveText([/sq_member/, /sq_leader/])

		await leaderRow.getByRole('cell', { name: '#3', exact: true }).click({ modifiers: ['Shift', 'Control'] })
		await expect(leaderRow.getByRole('checkbox').first()).toBeChecked()
		await expect(panel.getByRole('row', { name: /loner/ }).getByRole('checkbox').first()).toBeChecked()
		await expect(memberRow.getByRole('checkbox').first()).not.toBeChecked()

		await expect(memberRow.getByText('minsk400 (Driver)')).toBeHidden()
		await expect(memberRow.getByRole('img', { name: 'Rifleman' })).toBeHidden()
		await Dash.clickTeamsHeaderToggle(page, 'Show Spoilers')
		await expect(memberRow.getByText('minsk400 (Driver)')).toBeVisible()
		// the roster keeps the full role name, and the panel shows it without its faction and variant
		await expect(memberRow.getByRole('img', { name: 'Rifleman' })).toBeVisible()
		await expect(memberRow.getByText('Rifleman', { exact: true })).toBeVisible()
	})

	// Runs on the roster the earlier tests leave: sq_leader, sq_member and e2e_swapee on team 1, loner on team 2, and
	// party #3 spanning sq_leader and loner. Queuing loner leaves team 1 four ahead.
	test('counterbalance offsets a queued swap, keeps a party together and leaves unsaved edits alone on a roster change', async ({
		page,
	}) => {
		const panel = Dash.teamsSection(page)
		const lonerRow = panel.getByRole('row', { name: /loner/ })
		await expect(lonerRow).toBeVisible({ timeout: 20_000 })
		await lonerRow.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Swap Next' }).click()

		// sq_leader stays: party #3 includes loner, who is already moving the other way
		const counterbalanced = page.locator('[data-tour="swap-badge"][data-counterbalance="true"]')
		await expect(counterbalanced).toHaveCount(2, { timeout: 20_000 })
		await expect(counterbalanced.filter({ hasText: 'sq_member' })).toHaveCount(1)
		await expect(counterbalanced.filter({ hasText: 'e2e_swapee' })).toHaveCount(1)

		const joiner = app.emu.world.connectPlayer(makePlayer({ name: ' cb_joiner', teamId: 2 }))
		await expect(panel.getByRole('row', { name: /cb_joiner/ })).toBeVisible({ timeout: 20_000 })
		await expect(counterbalanced).toHaveCount(2)

		// sq_member is not picked again, and nobody else on team 1 is free to take their place
		await counterbalanced.filter({ hasText: 'sq_member' }).getByRole('button', { name: 'Delete swap' }).click()
		await expect(counterbalanced).toHaveCount(1)
		await expect(counterbalanced.filter({ hasText: 'e2e_swapee' })).toHaveCount(1)

		// with no admin swap left there is nothing to counterbalance
		await page.locator('[data-tour="swap-badge"]', { hasText: 'loner' }).getByRole('button', { name: 'Delete swap' }).click()
		await expect(page.locator('[data-tour="swap-badge"]')).toHaveCount(0)

		app.emu.world.disconnectPlayer(joiner)
		await expect(panel.getByRole('row', { name: /cb_joiner/ })).toBeHidden({ timeout: 20_000 })
	})

	// Saved swaps are re-picked once roster changes leave them more than one player from even for rosterChangeDelay
	// (8s here), and the timer is dropped if the teams even out before then.
	test('counterbalance re-picks saved swaps after the roster leaves them uneven', async ({ page }) => {
		const panel = Dash.teamsSection(page)
		const feed = page.getByRole('region', { name: 'Server Activity' })
		const lonerRow = panel.getByRole('row', { name: /loner/ })
		await expect(lonerRow).toBeVisible({ timeout: 20_000 })
		await lonerRow.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Swap Next' }).click()
		const counterbalanced = page.locator('[data-tour="swap-badge"][data-counterbalance="true"]')
		await expect(counterbalanced).toHaveCount(2, { timeout: 20_000 })
		await page.locator('[data-tour="swaps-save"]').click()
		await expect(page.locator('[data-tour="swaps-save"]')).toBeHidden()

		const countdown = page.getByRole('timer')
		const join = async (name: string) => {
			const player = app.emu.world.connectPlayer(makePlayer({ name: ` ${name}`, teamId: 2 }))
			await expect(panel.getByRole('row', { name: new RegExp(name) })).toBeVisible({ timeout: 20_000 })
			return player
		}

		// 2v2 after the swaps. Two joiners make it 2v4, and one leaving again before the delay makes it 2v3
		const joiners = [await join('cb_first'), await join('cb_brief')]
		await expect(countdown).toBeVisible({ timeout: 20_000 })
		app.emu.world.disconnectPlayer(joiners.pop()!)
		// the countdown is the server's published deadline, cleared only once its timer is dropped, so a hidden one
		// means no re-pick is coming (setupInstance in teamswaps.server.ts)
		await expect(countdown).toBeHidden({ timeout: 20_000 })
		await expect(counterbalanced).toHaveCount(2)

		// 2v4 again, and this time it stays that way until the countdown ends: one counterbalance swap is dropped
		joiners.push(await join('cb_second'))
		await expect(countdown).toBeVisible({ timeout: 20_000 })
		await expect(counterbalanced).toHaveCount(1, { timeout: 30_000 })
		await expect(countdown).toBeHidden()
		await expect(
			feed.getByText(/^Counterbalance re-picked the queued teamswaps \(−1\) after players joined, left or switched teams/),
		).toBeVisible({ timeout: 20_000 })

		// 3v5: re-picking now evens the teams without counterbalance, so the last counterbalance swap goes
		joiners.push(await join('cb_third'), await join('cb_fourth'))
		await countdown.getByText(/Re-picking in/).waitFor({ timeout: 20_000 })
		await page.getByRole('button', { name: 'Re-pick now' }).click()
		await expect(counterbalanced).toHaveCount(0, { timeout: 20_000 })
		await expect(countdown).toBeHidden()
		await expect(feed.getByText(/had counterbalance re-pick the queued teamswaps \(−1\)/)).toBeVisible({ timeout: 20_000 })

		// 4v6: skipping keeps the queue as it is past the delay
		joiners.push(await join('cb_fifth'), await join('cb_sixth'))
		await expect(countdown).toBeVisible({ timeout: 20_000 })
		await page.getByRole('button', { name: 'Skip' }).click()
		await expect(countdown).toBeHidden({ timeout: 20_000 })
		await expect(page.locator('[data-tour="swap-badge"]')).toHaveCount(1)

		await page.locator('[data-tour="swap-badge"]', { hasText: 'loner' }).getByRole('button', { name: 'Delete swap' }).click()
		await page.locator('[data-tour="swaps-save"]').click()
		await expect(page.locator('[data-tour="swap-badge"]')).toHaveCount(0)
		for (const player of joiners) app.emu.world.disconnectPlayer(player)
		await expect(panel.getByRole('row', { name: /cb_sixth/ })).toBeHidden({ timeout: 20_000 })
	})

	test("adding a BattleMetrics note, then reading it in the player's details window", async ({ page }) => {
		const panel = Dash.teamsSection(page)
		const row = panel.getByRole('row', { name: /sq_member/ })
		await expect(row).toBeVisible({ timeout: 20_000 })
		await row.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Add Note...' }).click()

		const dialog = page.getByRole('alertdialog', { name: /Add a BattleMetrics note for/ })
		await expect(dialog.getByRole('button', { name: 'Add Note', exact: true })).toBeDisabled()
		await dialog.getByRole('textbox', { name: 'Note' }).fill('Mic spam in local.')
		await dialog.getByRole('textbox', { name: 'Note' }).press('Control+Enter')
		await expect(dialog).toBeHidden()
		await app.waitFor(
			() => app.bm.notes.some((n) => n.bmPlayerId === app.bm.findByEos(member.eos)?.bmPlayerId && n.note.endsWith('Mic spam in local.')),
			{ label: 'the note reaching BattleMetrics', timeoutMs: 20_000 },
		)

		await row.getByRole('button', { name: 'sq_member' }).click()
		const window = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /sq_member/ }) })
		await window.getByRole('button', { name: 'Load notes' }).click()
		const notes = window.getByRole('region', { name: 'BM notes' })
		await expect(notes.getByRole('listitem').filter({ hasText: 'Mic spam in local.' })).toContainText('SLM')
		await window.getByRole('button', { name: 'Close window' }).click()
	})

	test('a simple vote started from the chat box, tallied in its box, collapsed and ended early', async ({ page }) => {
		await page.locator('[data-tour="activity-warn-channel"]').click()
		await page.getByRole('option', { name: 'Simple Vote' }).click()
		await page.getByRole('combobox', { name: 'How long the vote runs' }).click()
		await page.getByRole('option', { name: '1m', exact: true }).click()
		const input = page.getByPlaceholder(/separated by commas/)
		await input.fill('Push, Hold the line')
		await input.press('Enter')

		const started = await app.emu.expectCommand(/^AdminBroadcast /, { timeoutMs: 20_000 })
		expect(started.body).toMatch(/1\. Push/)
		expect(started.body).toMatch(/2\. Hold the line/)
		await expect(input).toHaveValue('')

		const box = page.getByRole('region', { name: 'Vote', exact: true })
		await expect(box).toBeVisible()
		// the minute picked, rather than the server's default of several minutes
		await expect(box.getByText(/^[01]:\d\d$/)).toBeVisible()
		app.emu.world.chat(loner, 'ChatAll', '2')
		await expect(box).toContainText('Received: 1 of')

		const collapse = box.getByRole('button', { name: 'Collapse the vote' })
		await collapse.click()
		await expect(box.getByText('2. Hold the line')).toBeHidden()
		await box.getByRole('button', { name: 'Expand the vote' }).click()
		await expect(box.getByText('2. Hold the line')).toBeVisible()

		app.emu.rcon.commandLog.length = 0
		await box.getByRole('button', { name: 'End Vote Early' }).click()
		const ended = await app.emu.expectCommand(/^AdminBroadcast /, { timeoutMs: 20_000 })
		expect(ended.body).toMatch(/\[WINNER\] Hold the line/)
		await expect(box).toContainText('Ended')

		// an ended vote stays for a while, collapsed out of the way
		await box.getByRole('button', { name: 'Collapse the vote' }).click()
		await expect(box.getByText('2. Hold the line')).toBeHidden()
		expect(appEventTypes(app)).toEqual(expect.arrayContaining(['SLM_VOTE_STARTED', 'SLM_VOTE_ENDED']))

		// the broadcasts read back from the database with the app event that sent them
		rpc ??= await createOrpcClient(app)
		const ordinal = matchOrdinal(app, latestMatch(app).id)
		await expect
			.poll(async () => {
				const res = await rpc!.matchHistory.getMatchEvents({ serverId: app.serverId, ordinal, types: ['ADMIN_BROADCAST'] })
				if (res.code !== 'ok') return res
				return CHAT.Wire.decode(res.events)
					.flatMap((e) => (e.type === 'APP_EVENT' ? e.collapsed : [e]))
					.flatMap((e) => (e.type === 'ADMIN_BROADCAST' && e.message.includes('[WINNER] Hold the line') ? [e.source?.type] : []))
			})
			.toEqual(['event'])
	})

	test('a required reason holds the kick dialog shut until one is picked, and a kick can be left uncounted', async ({ page }) => {
		const panel = Dash.teamsSection(page)

		const row = panel.getByRole('row', { name: /loner/ })
		await expect(row).toBeVisible({ timeout: 20_000 })
		await row.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Kick' }).click()

		const dialog = page.getByRole('alertdialog', { name: 'Kick Player' })
		const confirm = dialog.getByRole('button', { name: 'Kick', exact: true })
		await expect(confirm).toBeDisabled()
		await page.getByRole('option', { name: 'Toxicity', exact: true }).click()
		await expect(confirm).toBeEnabled()
		await dialog.getByRole('checkbox', { name: 'Counts as an incident' }).click()
		await confirm.click()

		const kick = await app.emu.expectCommand(new RegExp(`^AdminKick "${loner.eos}"`), { timeoutMs: 20_000 })
		expect(kick.body).toContain('Kicked for toxicity')
		// the app event is written once the roster confirms the kick
		// the loner was killed earlier in this file
		const kickIncident = await app.waitFor(() => incidentsOf(app, loner.eos).find((i) => i.kind === 'kick'), {
			label: "the kick's incident",
		})
		expect(kickIncident.counted).toBe(false)
	})

	test('a duration in the kick dialog times the player out, with the timeout reasons in place of the kick reasons', async ({ page }) => {
		const panel = Dash.teamsSection(page)

		const row = panel.getByRole('row', { name: /e2e_swapee/ })
		await expect(row).toBeVisible({ timeout: 20_000 })
		await row.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Kick' }).click()

		const dialog = page.getByRole('alertdialog', { name: 'Kick Player' })
		const confirm = dialog.getByRole('button', { name: 'Kick', exact: true })
		// Toxicity has no timeout text, so the duration drops it, and a timeout needs no reason in this file
		await page.getByRole('option', { name: 'Toxicity', exact: true }).click()
		await dialog.getByRole('textbox', { name: /^Timeout/ }).fill('15m')
		await expect(confirm).toBeEnabled()
		await confirm.click()

		await app.emu.expectCommand(new RegExp(`^AdminKick "${swapee.eos}"`), { timeoutMs: 20_000 })
		const [timeout] = await app.waitFor(
			() => {
				const kicks = appEventData<AppEvents.PlayerKicked>(app, 'SLM_PLAYER_KICKED').filter((e) => e.targets.includes(swapee.eos))
				return kicks.length > 0 ? kicks : undefined
			},
			{ label: "the timeout's app event" },
		)
		expect(timeout.timeout?.durationMs).toBe(15 * 60_000)
		// superjson writes a missing reason as null in the raw json
		expect(timeout.reason ?? null).toBeNull()
		await app.waitFor(() => incidentsOf(app, swapee.eos).find((i) => i.kind === 'timeout'), { label: "the timeout's incident" })
	})

	test('disbanding a squad', async ({ page }) => {
		const panel = Dash.teamsSection(page)

		// the squad's own row names its creator too ("created by sq_leader"), so exclude it
		const row = panel.getByRole('row', { name: /sq_leader/ }).filter({ hasNotText: 'created by' })
		await expect(row).toBeVisible({ timeout: 20_000 })
		await row.click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Disband Squad' }).click()
		// disbanding asks first, and offers a reason to attach
		await page.getByRole('button', { name: 'Disband', exact: true }).click()

		await app.emu.expectCommand(/^AdminDisbandSquad /, { timeoutMs: 20_000 })
		// the squad is gone from the game, and its members with it
		expect(app.emu.world.squads).toHaveLength(0)
		expect(leader.squadId).toBeNull()
		expect(member.squadId).toBeNull()
	})
})
