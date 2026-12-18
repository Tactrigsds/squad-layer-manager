import type { Locator, Page } from '@playwright/test'

import { makePlayer } from '@/emulator'
import * as TZ from '@/lib/time-zones'

import type { AppFixture } from '../harness/app-fixture'
import * as Dash from '../harness/dashboard'
import { centerOf, dragFrom } from '../harness/drag'
import { indexedEventsFor, indexedKillsFor, savedGlobalSettings, searchableChatMatches } from '../harness/inspect'
import { saveGlobalSettings } from '../harness/orpc-client'
import { gotoReady } from '../harness/ready'
import { adminClient, rearrange } from '../harness/rearrange'
import { expectStyleBudget } from '../harness/style-budget'
import { expect, SHARED_SERVER_TIME_ZONE, sharedAppTest as test, test as plainTest } from './fixtures'

// Every read-only page one logged-in admin can reach, against a single shared app: the dashboard, the
// teams panel's filter bar, the settings page, and the nav bar. Selectors are role/label-based on
// purpose: a test that can't find an element is telling us the markup isn't semantic yet, which is a
// defect in its own right.

test.describe('server dashboard', () => {
	test('shows the current match and the layer queue', async ({ page, app }) => {
		await expect(page.getByRole('heading', { name: 'Match History' })).toBeVisible()

		// the emulator's current layer, surfaced by the app's own RCON poll
		await expect(page.getByRole('row', { name: /Harju_RAAS_v1/ })).toBeVisible()
		await expect(page.getByRole('row', { name: /In progress/ })).toBeVisible()

		// the app generates queue items on boot and pushes the first one to the server as next layer
		const queuePanel = Dash.queueSection(page)
		await expect(queuePanel).toBeVisible()
		const firstItem = queuePanel.getByText(/^\w+_\w+_v\d+$/).first()
		await expect(firstItem).toBeVisible({ timeout: 20_000 })
		const queuedLayer = (await firstItem.textContent())!.trim()

		// asserted from the UI's current state outwards rather than from the first command the emulator
		// happened to receive: the queue can regenerate, which supersedes an earlier AdminSetNextLayer
		await expect
			.poll(() => app.emu.rcon.commandLog.some((c) => c.body.startsWith(`AdminSetNextLayer ${queuedLayer}`)), {
				timeout: 20_000,
				message: `emulator never received AdminSetNextLayer for the queued layer ${queuedLayer}`,
			})
			.toBe(true)
	})

	test('a player joining in game appears on the teams tab', async ({ page, app }) => {
		const player = makePlayer({ name: ' e2e_joiner', role: 'PLA_Rifleman_01' })
		app.emu.world.connectPlayer(player)

		// the roster reaches the UI through the app's ListPlayers poll, so the section's label counts them
		await expect(Dash.teamsLabel(page, /^Teams \(1\)/)).toBeVisible({ timeout: 20_000 })

		await Dash.showTeams(page)
		await expect(Dash.teamsSection(page).getByText('e2e_joiner')).toBeVisible()
	})

	test('the population chart counts the roster, and pops out at the size it has in the panel', async ({ page }) => {
		const charts = page.getByRole('region', { name: 'Charts' })
		await charts.getByRole('tab', { name: 'Population' }).click()
		const chart = charts.getByRole('img', { name: 'Population' })
		await expect(chart).toBeVisible({ timeout: 20_000 })

		await chart.hover()
		await expect(page.getByText('Players', { exact: true })).toBeVisible()

		// the same range as figures, then back to the chart for the pop-out below
		const split = charts.getByRole('radiogroup', { name: 'Split' })
		await split.getByRole('radio', { name: 'Stats' }).click()
		const peak = charts.getByRole('term').filter({ hasText: /^Peak$/ })
		await expect(peak).toBeVisible()
		await expect(peak.locator('xpath=following-sibling::dd[1]')).toHaveText(/^\d+$/)
		await split.getByRole('radio', { name: 'Activity' }).click()
		await expect(chart).toBeVisible()

		const panel = (await charts.getByRole('tabpanel').boundingBox())!
		await charts.getByRole('button', { name: 'Open in a window' }).click()
		const popped = page.locator('[data-tour="chart-window-population"]')
		await expect(popped.getByRole('img', { name: 'Population' })).toBeVisible()
		const box = (await popped.boundingBox())!
		const dragBar = (await popped.locator('> *').first().boundingBox())!
		expect(box.width).toBeCloseTo(panel.width, 0)
		expect(box.height - dragBar.height).toBeCloseTo(panel.height, 0)

		// the panel stands a note in for the chart while the window holds it, and its button brings the chart back
		await expect(charts.getByRole('img', { name: 'Population' })).toHaveCount(0)
		await charts.getByRole('button', { name: 'Return to panel' }).click()
		await expect(popped).toHaveCount(0)
		await expect(charts.getByRole('img', { name: 'Population' })).toBeVisible()
	})

	test('the activity feed records what the emulated server did', async ({ page }) => {
		const feed = page.getByRole('region', { name: 'Server Activity' })
		await expect(feed).toBeVisible()
		// the app instance is shared across this file's tests, so the feed accumulates: assert an entry
		// exists rather than that it's the only one
		await expect(feed.getByText(/RCON connection established/i).first()).toBeVisible({ timeout: 20_000 })
		// the layer already set when SLM connected is reported as an observation: nobody set it as far as SLM saw
		await expect(feed.getByText(/Server's next layer is/i).first()).toBeVisible()
	})

	// Match History, the breakdown and the queue scroll as one column, and that scroll is the column's own:
	// when it escapes, the dashboard scrolls instead and carries Server Activity along with it. A long day of
	// matches is what overflows the column in practice; this shrinks the window to the same geometry without
	// seeding a day of history.
	test('the layers column scrolls without taking Server Activity with it', async ({ page }) => {
		const history = page.getByRole('heading', { name: 'Match History' })
		const feed = page.getByRole('region', { name: 'Server Activity' })
		await expect(history).toBeVisible()
		// short enough that Match History and the breakdown alone overflow the column, measured rather than
		// fixed so the case stays exercised however tall those two are
		const labelTop = (await Dash.queueLabel(page).boundingBox())!.y
		await page.setViewportSize({ width: 1200, height: Math.round(labelTop) - 20 })
		// and too short to show the queue and the teams at once, so the panel settles on tabs first
		await expect(page.getByRole('tab', { name: /^Queue/ })).toBeVisible()
		const historyTop = (await history.boundingBox())!.y
		const feedTop = (await feed.boundingBox())!.y

		await page.mouse.move(300, 120)
		await page.mouse.wheel(0, 300)

		// the column moved and the feed did not
		await expect.poll(async () => (await history.boundingBox())!.y).toBeLessThan(historyTop - 50)
		expect((await feed.boundingBox())!.y).toBe(feedTop)
	})

	// A match narrower than its eight columns stacks onto two lines rather than dropping any, so what this
	// asserts is that the same fields survive the switch: the column header is what goes away, not the data.
	// What the columns cost is measured from the names on the page, so the width that stops fitting them
	// depends on the history seeded here. The phone panel is under it whatever that history is.
	test('a match keeps every field when the columns stop fitting', async ({ page }) => {
		const restore = page.viewportSize()!
		const row = page.getByRole('row', { name: /Harju_RAAS_v1/ })
		const timeHeader = page.getByRole('columnheader', { name: 'Time' })
		const setByHeader = page.getByRole('columnheader', { name: 'Set By' })

		// wide enough for all eight side by side, including the two the old layout dropped below 900px
		await page.setViewportSize({ width: 1600, height: 900 })
		await expect(timeHeader).toBeVisible()
		await expect(setByHeader).toBeVisible()
		await expect(row).toBeVisible()
		await expect(row.getByRole('cell')).not.toHaveCount(1)
		const wide = (await row.textContent())!

		await page.setViewportSize({ width: 390, height: 800 })
		await page
			.getByRole('button', { name: /matches/i })
			.first()
			.click()
		await expect(row).toBeVisible()
		// one cell carrying both lines, and no column header left to label them
		await expect(row.getByRole('cell')).toHaveCount(1)
		await expect(timeHeader).toBeHidden()
		await expect(setByHeader).toBeHidden()
		const stacked = (await row.textContent())!

		// the layer, the live status and the start time all read the same either way
		for (const field of ['Harju_RAAS_v1', 'In progress']) {
			expect(wide).toContain(field)
			expect(stacked).toContain(field)
		}

		await page.setViewportSize(restore)
	})
})

const ALPHA_LEAD = 'e2e_alpha_lead'
const ALPHA_LOOSE = 'e2e_alpha_loose'
const BRAVO_ONE = 'e2e_bravo_one'
const BRAVO_TWO = 'e2e_bravo_two'

// the app instance is shared across this file, so the roster is seeded once and reused rather than
// reconnecting the same four names per test (which would put duplicate rows in every table)
function seedRoster(app: AppFixture) {
	const connect = (name: string, teamId: 1 | 2) =>
		app.emu.world.playerList().find((p) => p.name === name) ?? app.emu.world.connectPlayer(makePlayer({ name, teamId }))

	const alphaLead = connect(ALPHA_LEAD, 1)
	connect(ALPHA_LOOSE, 1)
	const bravoLead = connect(BRAVO_ONE, 2)
	connect(BRAVO_TWO, 2)
	// both teams get a squad, so filtering one table's squad column would visibly bite the other if the
	// filters were shared
	if (alphaLead.squadId === null) app.emu.world.createSquad(alphaLead, 'Alpha Squad')
	if (bravoLead.squadId === null) app.emu.world.createSquad(bravoLead, 'Bravo Squad')
}

// the name cell, rather than getByText, which also hits the button inside it. Exact, because the squad
// separator row's cell carries the creator's name as part of a longer label.
const playerRow = (table: Locator, name: string) => table.getByRole('cell', { name, exact: true })
// the label qualifies the team with the match's faction ("Team A (current PLA) players"), so it is matched by prefix
const teamTable = (page: Page, team: 'A' | 'B') => page.getByRole('table', { name: new RegExp(`^Team ${team}[( ]`) })
// the name cell stops click propagation on purpose, so selecting a player means its checkbox
const playerCheckbox = (page: Page, table: Locator, name: string) =>
	table
		.locator('tr')
		.filter({ has: page.getByRole('cell', { name, exact: true }) })
		.getByRole('checkbox', { name: 'Select row' })

test.describe('teams panel', () => {
	test.beforeEach(async ({ app, page }) => {
		seedRoster(app)

		await Dash.showTeams(page)
		// the roster reaches the UI through the app's ListPlayers poll
		await expect(playerRow(teamTable(page, 'A'), ALPHA_LEAD)).toBeVisible({ timeout: 20_000 })
		await expect(playerRow(teamTable(page, 'B'), BRAVO_ONE)).toBeVisible({ timeout: 20_000 })
		// the panel's state outlives any one test, so start each from a known one. The button is disabled when the panel
		// is already there.
		const reset = page.getByRole('button', { name: 'Reset selections, filters, sorting and search' })
		if (await reset.isEnabled()) await reset.click()
	})

	test('the search box filters both team tables', async ({ page }) => {
		const teamA = teamTable(page, 'A')
		const teamB = teamTable(page, 'B')

		// the store write is debounced, so every assertion here has to be the retrying kind
		await page.getByPlaceholder('Search Players...').fill(ALPHA_LEAD)

		await expect(playerRow(teamA, ALPHA_LEAD)).toBeVisible()
		await expect(playerRow(teamA, ALPHA_LOOSE)).toBeHidden()
		// one search box, both tables: team B keeps only its own matches, and it has none
		await expect(playerRow(teamB, BRAVO_ONE)).toBeHidden()

		await page.getByPlaceholder('Search Players...').fill('')
		await expect(playerRow(teamA, ALPHA_LOOSE)).toBeVisible()
		await expect(playerRow(teamB, BRAVO_ONE)).toBeVisible()
	})

	// The reset button clears the panel's own state and the selection, which are owned by two different
	// places, and it has to clear the search box as well -- that input is uncontrolled now, so nothing
	// re-renders it back to empty on its own.
	test('reset clears the search box and restores every row', async ({ page }) => {
		const search = page.getByPlaceholder('Search Players...')
		const teamA = teamTable(page, 'A')

		await search.fill(ALPHA_LEAD)
		await expect(playerRow(teamA, ALPHA_LOOSE)).toBeHidden()

		await page.getByRole('button', { name: 'Reset selections, filters, sorting and search' }).click()

		await expect(search).toHaveValue('')
		await expect(playerRow(teamA, ALPHA_LOOSE)).toBeVisible()
	})

	// Show Selected is disabled while nothing is selected, so an emptied selection has to switch it back off:
	// otherwise the tables keep filtering to a selection the user can no longer see or clear. That clamp used
	// to be a useEffect in the component and is now a subscription on the frame.
	test('show selected switches itself off when the selection is cleared', async ({ page }) => {
		const teamA = teamTable(page, 'A')
		const showSelected = page.getByRole('switch', { name: 'Show Selected' })
		await expect(showSelected).toBeDisabled()

		await playerCheckbox(page, teamA, ALPHA_LEAD).click()
		await expect(showSelected).toBeEnabled()
		await showSelected.click()
		await expect(showSelected).toBeChecked()
		await expect(playerRow(teamA, ALPHA_LOOSE)).toBeHidden()

		// unchecking the only selected player empties the selection
		await playerCheckbox(page, teamA, ALPHA_LEAD).click()
		await expect(showSelected).not.toBeChecked()
		await expect(showSelected).toBeDisabled()
		await expect(playerRow(teamA, ALPHA_LOOSE)).toBeVisible()
	})

	// both per-team tables drive the one 'teams' sort state, so a column sorted on either is sorted on both
	test('sorting one team table sorts the other', async ({ page }) => {
		const nameHeader = (team: 'A' | 'B') => teamTable(page, team).getByRole('columnheader', { name: /Name/ })
		await expect(nameHeader('B')).not.toContainText('↑')

		await nameHeader('A').click()

		await expect(nameHeader('A')).toContainText('↑')
		await expect(nameHeader('B')).toContainText('↑')
	})

	// squad ids only mean something within one team's roster, so each table keeps its own squad filter
	test('the squad filter applies to one team table only', async ({ page }) => {
		const teamA = teamTable(page, 'A')
		const teamB = teamTable(page, 'B')

		await teamA.getByRole('columnheader', { name: /Squad/ }).getByRole('combobox').click()
		await page.getByRole('option', { name: 'Unassigned' }).click()

		// the squadded player drops out of team A, and team B is untouched
		await expect(playerRow(teamA, ALPHA_LEAD)).toBeHidden()
		await expect(playerRow(teamA, ALPHA_LOOSE)).toBeVisible()
		await expect(playerRow(teamB, BRAVO_ONE)).toBeVisible()
		await expect(playerRow(teamB, BRAVO_TWO)).toBeVisible()
	})

	// the panel picks its layout from the measured columns, so the spoiler columns in a narrow window push the teams
	// into one table, and a wide window splits them again
	test('the team tables merge into one when they no longer fit side by side', async ({ page }) => {
		const restore = page.viewportSize()!
		const combined = page.getByRole('table', { name: 'All players' })

		await page.setViewportSize({ width: 1100, height: 900 })
		await Dash.clickTeamsHeaderToggle(page, 'Show Spoilers')
		await expect(combined).toBeVisible()
		await expect(teamTable(page, 'A')).toBeHidden()
		await expect(playerRow(combined, ALPHA_LEAD)).toBeVisible()
		await expect(playerRow(combined, BRAVO_ONE)).toBeVisible()

		await page.setViewportSize({ width: 1900, height: 900 })
		await expect(playerRow(teamTable(page, 'A'), ALPHA_LEAD)).toBeVisible()
		await expect(playerRow(teamTable(page, 'B'), BRAVO_ONE)).toBeVisible()
		await expect(combined).toBeHidden()

		await Dash.clickTeamsHeaderToggle(page, 'Show Spoilers')
		await page.setViewportSize(restore)
	})
})

test.describe('nav bar', () => {
	test('offers the Settings link to a user who can reach it', async ({ page }) => {
		await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible({ timeout: 30_000 })
	})

	// The picker offers every locale this build carries a catalogue for, plus following the browser. With only
	// English shipped that is a two-item menu, which is the honest rendering of what is available.
	test('offers a language, following the browser until one is picked', async ({ page }) => {
		await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible({ timeout: 30_000 })
		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: 'Language' }).click()

		const automatic = page.getByRole('menuitemradio', { name: 'Automatic' })
		await expect(automatic).toBeVisible()
		await expect(automatic).toHaveAttribute('aria-checked', 'true')
		// named in its own language, which is what a reader who cannot read the current one needs
		await expect(page.getByRole('menuitemradio', { name: 'English' })).toBeVisible()
	})

	// A fresh app stamps every entry it ships as already seen, so the unseen dot never shows here. What this covers is
	// the way in, and the preferences the page saves.
	test("opens What's new, which keeps the notification preferences", async ({ page }) => {
		await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible({ timeout: 30_000 })
		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: "What's new" }).click()
		await expect(page.getByRole('heading', { name: "What's new", level: 1 })).toBeVisible()
		await expect(page.getByRole('main').getByRole('region').first()).toBeVisible()

		const level = () => page.getByRole('combobox', { name: 'Notify me of' })
		const operatorNotes = () => page.getByRole('switch', { name: 'Operator notes' })
		const pickLevel = async (name: string) => {
			await level().click()
			await page.getByRole('option', { name }).click()
			await expect(level()).toHaveText(name)
		}
		await expect(level()).toBeEnabled()
		await expect(level()).toHaveText('Headline changes')
		await expect(operatorNotes()).not.toBeChecked()

		await pickLevel('Nothing')
		await operatorNotes().click()
		await expect(operatorNotes()).toBeChecked()
		// the controls update before the server has written them, so only a reload that reads them back shows they held
		await expect
			.poll(async () => {
				await page.reload()
				await expect(level()).toBeEnabled()
				return [await level().textContent(), await operatorNotes().isChecked()]
			})
			.toEqual(['Nothing', true])

		// the app is shared with the rest of this file, so leave the preferences as they were found
		await pickLevel('Headline changes')
		await operatorNotes().click()
		await expect(operatorNotes()).not.toBeChecked()
	})

	test('opens About, which lists the servers and links to this version in the changelog', async ({ page }) => {
		await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible({ timeout: 30_000 })
		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: 'About' }).click()

		await expect(page.getByRole('heading', { name: 'Squad Layer Manager', level: 1 })).toBeVisible()
		for (const name of ['Managed Servers', 'Support SLM', 'Debug & Help Info', 'Acknowledgements']) {
			await expect(page.getByRole('heading', { name, level: 3 })).toBeVisible()
		}
		await expect(page.getByRole('link', { name: 'Donate on Ko-fi' })).toBeVisible()
		await expect(page.getByRole('link', { name: 'Emulated Server', exact: true })).toBeVisible()

		await page.getByRole('link', { name: "What's new in this version" }).click()
		await expect(page.getByRole('heading', { name: "What's new", level: 1 })).toBeVisible()
	})
})

test.describe('announcement banner', () => {
	test('counts down a countdown token, and goes away when cleared', async ({ page, app }) => {
		await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible({ timeout: 30_000 })
		const res = await app.control('announce', { message: 'SLM restarts in {countdown:2m} to update', expires: '5m' })
		expect(res.code).toBe('ok')

		const banner = page.getByRole('alert', { name: 'Announcement' })
		try {
			await expect(banner).toHaveText(/^SLM restarts in (2m|1m \d+s) to update$/)
			const first = await banner.textContent()
			await expect(banner).not.toHaveText(first!, { timeout: 5_000 })
		} finally {
			await app.control('clear-announcement')
		}
		await expect(banner).toBeHidden()
	})
})

plainTest.describe('settings page', () => {
	plainTest('the new managed server form renders', async ({ app, page }) => {
		await page.goto(app.loginUrl(app.adminUser, '/settings'))

		const addServer = page.getByRole('button', { name: 'Add Managed Server' })
		await expect(addServer).toBeVisible({ timeout: 20_000 })
		await addServer.click()

		await expect(page.getByRole('heading', { name: 'New Managed Server' })).toBeVisible()
		await expect(page.getByLabel('Server ID')).toBeVisible()

		// adminLists is a record in global settings and an array per server. The array-typed control spreads its
		// value, so seeding a record here throws instead of rendering an empty selection.
		const adminLists = page.locator('[id="setting:server:__new__:adminLists"]')
		await expect(adminLists.getByRole('combobox')).toHaveText(/Select admin lists/)
	})

	// The new-server form has no saved baseline to fall back to, so the save panel's Reset has to close it outright
	// rather than blanking its fields and leaving a half-filled form behind.
	plainTest('resetting discards the new managed server form', async ({ app, page }) => {
		await page.goto(app.loginUrl(app.adminUser, '/settings'))

		const addServer = page.getByRole('button', { name: 'Add Managed Server' })
		await expect(addServer).toBeVisible({ timeout: 20_000 })
		await addServer.click()

		const heading = page.getByRole('heading', { name: 'New Managed Server' })
		await expect(heading).toBeVisible()
		await page.getByLabel('Server ID').fill('reset-me')

		await page.getByRole('button', { name: 'Reset', exact: true }).click()

		await expect(heading).toBeHidden()
		await expect(addServer).toBeVisible()
	})

	// A YAML-mode section renders no per-field anchors, so its TOC node has to collapse to a leaf. The TOC reads that
	// mode straight off the section frames now rather than being handed it down, and nothing else exercises the path.
	plainTest('the table of contents follows a section between GUI and YAML mode', async ({ app, page }) => {
		await page.goto(app.loginUrl(app.adminUser, '/settings'))

		// scoped to the section's own toggle: the settings card also carries per-subtree YAML toggles reading the same
		const mode = page.getByRole('group', { name: 'Server settings editor mode' })
		// a node with children carries the expand/collapse control; a leaf renders a spacer instead
		const expander = page.locator(`li[data-toc-id="section:server:${app.serverId}"] > div > button`)
		await expect(expander).toHaveCount(1, { timeout: 20_000 })

		await mode.getByRole('button', { name: 'YAML', exact: true }).click()
		await expect(expander).toHaveCount(0)

		await mode.getByRole('button', { name: 'GUI', exact: true }).click()
		await expect(expander).toHaveCount(1)
	})

	// The first edit mounts the save panel and undoing it unmounts the panel. Mounting it beside <main> used to restyle
	// every button on the page.
	plainTest('a settings edit restyles only the controls it changes', async ({ app, page }) => {
		await gotoReady(page, app.loginUrl(app.adminUser, '/settings'))
		const toggle = page.locator(`[id="setting:server:${app.serverId}:overrideAdminSetNextLayer"]`).getByRole('switch')
		const reset = page.getByRole('button', { name: 'Reset', exact: true })
		await expect(toggle).toBeEnabled({ timeout: 20_000 })

		await expectStyleBudget(page, async () => {
			await toggle.click()
			await expect(reset).toBeVisible()
		})
		await expectStyleBudget(page, async () => {
			await toggle.click()
			await expect(reset).toBeHidden()
		})
	})

	// A Select is modal: a click outside closes it and reaches nothing beneath. Opening and closing one used to restyle
	// every element on the page (#643).
	plainTest('a select opens and closes without restyling the page, and swallows the outside click', async ({ app, page }) => {
		await gotoReady(page, app.loginUrl(app.adminUser, '/settings'))
		const select = page.locator(`[id="setting:server:${app.serverId}:connections"]`).getByRole('combobox').first()
		const toggle = page.locator(`[id="setting:server:${app.serverId}:overrideAdminSetNextLayer"]`).getByRole('switch')
		await expect(select).toBeVisible({ timeout: 20_000 })
		await toggle.scrollIntoViewIfNeeded()
		const checked = await toggle.getAttribute('aria-checked')
		const box = (await toggle.boundingBox())!

		await expectStyleBudget(page, async () => {
			await select.click()
			await expect(page.getByRole('listbox')).toBeVisible()
		})
		// by coordinates: the click is meant to land on whatever covers the switch
		await expectStyleBudget(page, async () => {
			await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
			await expect(page.getByRole('listbox')).toBeHidden()
		})
		await expect(toggle).toHaveAttribute('aria-checked', checked!)
	})

	// Another admin's save reaches an open page with unsaved edits. The page takes it in wherever it has no edit of its
	// own, so saving the page's edit keeps it; an edit to a setting the other admin saved since is refused.
	plainTest("another admin's save survives an open page's save, and an overlapping edit is refused", async ({ app, page }) => {
		const other = await adminClient(app)
		const before = savedGlobalSettings(app)
		await gotoReady(page, app.loginUrl(app.adminUser, '/settings'))
		const sandboxToggle = page.locator('[id="setting:seedSandboxServer"]').getByRole('switch')
		await expect(sandboxToggle).toBeEnabled({ timeout: 20_000 })
		await sandboxToggle.click()

		const contactAdmins = {
			label: 'Contact Admins',
			keywords: ['getadmin'],
			actionTexts: { broadcast: 'Type !admin to reach an admin.' },
		}
		expect(await saveGlobalSettings(other, { adminMessageShorthands: [contactAdmins] })).toMatchObject({ code: 'ok' })
		const labelInput = page.locator('[id="setting:adminMessageShorthands.0"]').getByPlaceholder('Label')
		await expect(labelInput).toHaveValue('Contact Admins')

		await page.getByRole('button', { name: 'Save', exact: true }).click()
		await page.getByRole('alertdialog').getByRole('button', { name: 'Save', exact: true }).click()
		await expect(page.getByText('Settings saved')).toBeVisible()
		expect(savedGlobalSettings(app).seedSandboxServer).toBe(!before.seedSandboxServer)
		expect(savedGlobalSettings(app).adminMessageShorthands.map((s: { label: string }) => s.label)).toEqual(['Contact Admins'])

		await labelInput.fill('Contact the Admins')
		await expect(page.getByRole('button', { name: 'Reset', exact: true })).toBeVisible()
		expect(await saveGlobalSettings(other, { adminMessageShorthands: [{ ...contactAdmins, label: 'Admins' }] })).toMatchObject({
			code: 'ok',
		})
		await page.getByRole('button', { name: 'Save', exact: true }).click()
		await page.getByRole('alertdialog').getByRole('button', { name: 'Save', exact: true }).click()
		await expect(page.getByText('Settings not saved')).toBeVisible()
		expect(savedGlobalSettings(app).adminMessageShorthands.map((s: { label: string }) => s.label)).toEqual(['Admins'])

		await page.getByRole('button', { name: 'Reset', exact: true }).click()
		await expect(labelInput).toHaveValue('Admins')
		expect(
			await saveGlobalSettings(other, {
				adminMessageShorthands: before.adminMessageShorthands,
				seedSandboxServer: before.seedSandboxServer,
			}),
		).toMatchObject({ code: 'ok' })
	})

	// A comment is part of the settings document: written under a field in the GUI, it rides through the YAML editor
	// as a `#` line and is saved with the rest of the changes. Last in the group, since it leaves a saved comment behind.
	plainTest('a comment written under a setting survives the YAML editor and a save', async ({ app, page }) => {
		await page.goto(app.loginUrl(app.adminUser, '/settings'))

		const field = page.locator('[id="setting:requireReasonFor"]')
		await expect(field).toBeVisible({ timeout: 20_000 })
		// either label: a repeat of this test against the same app finds the comment it saved last time
		await field.getByRole('button', { name: /Add comment|Edit comment/ }).click()
		const box = page.getByRole('textbox', { name: 'Setting comment' })
		await box.fill('agreed with the head admins, see https://example.com/notes')
		await box.blur()
		await expect(field.getByRole('link', { name: 'https://example.com/notes' })).toBeVisible()

		// clicking into the comment reopens the editor with the caret where the click landed, not at the start
		await field.getByText('agreed with the head admins').click({ position: { x: 40, y: 8 } })
		const reopened = page.getByRole('textbox', { name: 'Setting comment' })
		await expect(reopened).toBeVisible()
		const caret = await reopened.evaluate((el: HTMLTextAreaElement) => el.selectionStart)
		expect(caret).toBeGreaterThan(0)
		expect(caret).toBeLessThan(20)
		await reopened.press('Escape')
		await expect(reopened).toBeHidden()

		// Format re-serializes the buffer, so the comment has to be read back out of its `#` line for the save to carry it
		const mode = page.getByRole('group', { name: 'Global settings editor mode' })
		await mode.getByRole('button', { name: 'YAML', exact: true }).click()
		await page.getByRole('button', { name: 'Format' }).click()
		await page.getByRole('button', { name: 'Save', exact: true }).click()
		await page.getByRole('alertdialog').getByRole('button', { name: 'Save', exact: true }).click()
		await expect(page.getByText('Settings saved')).toBeVisible()

		await gotoReady(page, app.loginUrl(app.adminUser, '/settings'))
		await expect(page.locator('[id="setting:requireReasonFor"]')).toContainText('agreed with the head admins')
	})
})

// How far the commands page would still have to scroll to land on `id` the way a jump does: a command centered, a
// section at the top. Waits two frames first, so a scroll the router makes after the jump has already happened.
async function commandsJumpDrift(page: Page, id: string) {
	return page.evaluate(async (id) => {
		await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
		const el = document.getElementById(id)!
		const scroller = el.closest<HTMLElement>('.overflow-y-auto')!
		const before = scroller.scrollTop
		if (id.includes('/')) el.scrollIntoView({ block: 'center', behavior: 'instant' })
		else el.closest('section')!.scrollIntoView({ block: 'start', behavior: 'instant' })
		const drift = Math.abs(scroller.scrollTop - before)
		scroller.scrollTop = before
		return drift
	}, id)
}

plainTest.describe('commands page', () => {
	// Two ways a jump can miss: the router's scroll restoration putting the page back once it has scrolled at all, and a
	// section's sticky header landing somewhere different depending on where the scroll started.
	plainTest('every table of contents jump lands on its target', async ({ app, page }) => {
		await page.goto(app.loginUrl(app.adminUser, '/commands'))
		const toc = page.locator('aside [data-toc-id]')
		const scroller = page.locator('.overflow-y-auto').first()
		await expect(toc.first()).toBeVisible({ timeout: 20_000 })
		const ids = await toc.evaluateAll((els) => els.map((el) => el.getAttribute('data-toc-id')!))
		const anchor = () => page.evaluate(() => decodeURIComponent(location.hash.slice(1)))
		const jump = async (id: string) => {
			await page.locator(`aside [data-toc-id="${id}"]`).click()
			await expect.poll(anchor).toBe(id)
			await expect.poll(() => commandsJumpDrift(page, id)).toBeLessThan(2)
		}

		await jump(ids.at(-6)!)
		await jump(ids[4])
		await page.mouse.move(1000, 500)
		await page.mouse.wheel(0, 700)
		await jump(ids.at(-12)!)

		const sectionButton = page.locator('aside nav li > button:not([data-toc-id])').nth(2)
		const sectionTops: number[] = []
		for (const start of [0, 100_000]) {
			await scroller.evaluate((el, start) => (el.scrollTop = start), start)
			await sectionButton.click()
			// a section's anchor has no `/`, unlike the command jumped to before it
			await expect.poll(anchor).not.toContain('/')
			const id = await anchor()
			await expect.poll(() => commandsJumpDrift(page, id)).toBeLessThan(2)
			sectionTops.push(await scroller.evaluate((el) => el.scrollTop))
		}
		expect(sectionTops[0]).toBe(sectionTops[1])
	})
})

// The history page, against the events this app has recorded for itself. Its whole query lives in the url,
// so a test can arrange one by navigating to it, and the results below the tabs always answer the type the
// tabs name -- which is the invariant these mostly guard.

const HISTORY_TALKER = 'e2e_history_talker'
const HISTORY_NEEDLE = 'zqhistoryneedle'

// Seeded once for the file, and waited for in the index rather than on screen: the page runs its query on
// load and holds the result, so arriving before the event is indexed shows an empty page that never fills.
async function seedHistory(app: AppFixture) {
	if (searchableChatMatches(app, HISTORY_NEEDLE) > 0) return
	const talker =
		app.emu.world.playerList().find((p) => p.name === HISTORY_TALKER) ??
		app.emu.world.connectPlayer(makePlayer({ name: ` ${HISTORY_TALKER}`, teamId: 1 }))
	// the join first, on its own: an event whose player the app has not persisted yet is dropped from the
	// event index rather than queued, and the drop is permanent
	await app.waitFor(() => indexedEventsFor(app, talker.eos) > 0 || undefined, {
		label: 'the seeded player to reach the history index',
		timeoutMs: 30_000,
	})
	app.emu.world.chat(talker, 'ChatAll', `${HISTORY_NEEDLE} said something`)
	await app.waitFor(() => searchableChatMatches(app, HISTORY_NEEDLE) > 0 || undefined, {
		label: 'the seeded chat message to become searchable',
		timeoutMs: 30_000,
	})
}

const HISTORY_SHOOTER = 'e2e_history_shooter'
// the BM stub's own Watchlist flag (see bm-server.ts)
const WATCHLIST_FLAG = '00000000-0000-4000-8000-000000000002'
const SEEDER_FLAG = '00000000-0000-4000-8000-000000000001'
// a flag the test creates on the BM stub, and deletes again
const E2E_CREATED_FLAG = '00000000-0000-4000-8000-0000000000e2'
const E2E_GROUPING = 'E2E Flags'

// One kill, so a query can ask which end of it a player was on. Seeded separately from the chat because it
// needs a second player, and waited for on the attacker's own index rows: the shooter's connect is indexed
// before the kill is, so counting all their events would pass too early.
async function seedKill(app: AppFixture): Promise<{ attacker: string; victim: string }> {
	const victim =
		app.emu.world.playerList().find((p) => p.name === HISTORY_TALKER) ??
		app.emu.world.connectPlayer(makePlayer({ name: ` ${HISTORY_TALKER}`, teamId: 1 }))
	const attacker =
		app.emu.world.playerList().find((p) => p.name === HISTORY_SHOOTER) ??
		app.emu.world.connectPlayer(makePlayer({ name: ` ${HISTORY_SHOOTER}`, teamId: 2 }))
	if (indexedKillsFor(app, attacker.eos, 'attacker') === 0) {
		await app.waitFor(() => indexedEventsFor(app, attacker.eos) > 0 || undefined, {
			label: 'the shooter to reach the history index',
			timeoutMs: 30_000,
		})
		app.emu.world.killPlayer(victim, attacker)
		await app.waitFor(() => indexedKillsFor(app, attacker.eos, 'attacker') > 0 || undefined, {
			label: 'the seeded kill to reach the history index',
			timeoutMs: 30_000,
		})
	}
	return { attacker: attacker.eos, victim: victim.eos }
}

// appended, not passed as part of the path: loginUrl adds its own `?login=`, so a path that already carries
// a query string ends up with the second one folded into the last value
const historyUrl = (app: AppFixture, search: string) => `${app.loginUrl(app.adminUser, '/history')}&${search}`
const resultTab = (page: Page, name: 'Events' | 'Players' | 'Matches') => page.getByRole('button', { name, exact: true })

const readClipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Three consecutive chat lines to select, each waited for in the index. Unique per call, since the app and its
// feed outlive a repeated test.
// The talker, connected and indexed. Named with a leading space, the way the game reports a name with no clan tag,
// so it is found by its trimmed name.
async function historyTalker(app: AppFixture) {
	const talker =
		app.emu.world.playerList().find((p) => p.name.trim() === HISTORY_TALKER) ??
		app.emu.world.connectPlayer(makePlayer({ name: ` ${HISTORY_TALKER}`, teamId: 1 }))
	await app.waitFor(() => indexedEventsFor(app, talker.eos) > 0 || undefined, {
		label: 'the talker to reach the history index',
		timeoutMs: 30_000,
	})
	return talker
}

async function seedSelectionChat(app: AppFixture): Promise<string[]> {
	const talker = await historyTalker(app)
	const run = Date.now()
	const lines = [1, 2, 3].map((n) => `zqselection${run}x${n}`)
	for (const line of lines) {
		app.emu.world.chat(talker, 'ChatAll', line)
		await app.waitFor(() => searchableChatMatches(app, line) > 0 || undefined, {
			label: `${line} to become searchable`,
			timeoutMs: 30_000,
		})
	}
	return lines
}

// Drags across the seeded lines in the window that just opened (the last feed on the page to hold them), checks the
// text it copies, and hands back the link it copies.
async function dragAndCopyLink(page: Page, lines: string[]) {
	const host = page.locator('[data-dom-selectable]').filter({ hasText: lines[0] }).last()
	const rowWith = (text: string) => host.locator(':scope > [data-dom-row]').filter({ hasText: text })
	const timeOf = (text: string) => rowWith(text).locator('[data-dom-tip-time]').first()
	await expect(rowWith(lines[2])).toBeVisible({ timeout: 20_000 })

	await dragFrom(page, timeOf(lines[0]), () => centerOf(timeOf(lines[2])))
	await expect(host.locator(':scope > [data-selected]')).toHaveCount(3)

	await timeOf(lines[1]).click({ button: 'right' })
	await page.getByRole('menuitem', { name: 'Copy selection as text' }).click()
	await expect.poll(async () => (await readClipboard(page)).split('\n')).toEqual(lines.map((line) => expect.stringContaining(line)))

	await timeOf(lines[1]).click({ button: 'right' })
	await page.getByRole('menuitem', { name: /Copy link to selection/ }).click()
	await expect.poll(() => readClipboard(page)).toContain('sel=')
	return readClipboard(page)
}

async function expectLinkSelects(page: Page, link: string, lines: string[]) {
	await page.goto(link)
	const selected = page.getByRole('region', { name: 'Event results' }).locator(':scope > [data-selected]')
	await expect(selected).toHaveCount(3, { timeout: 30_000 })
	for (const line of lines) await expect(selected.filter({ hasText: line })).toHaveCount(1)
}

test.describe('history page', () => {
	test.beforeEach(async ({ app }) => {
		await seedHistory(app)
	})

	test('answers the query the url carries', async ({ app, page }) => {
		await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}`))

		const results = page.getByRole('region', { name: 'Event results' })
		await expect(results.getByText(HISTORY_NEEDLE).first()).toBeVisible({ timeout: 30_000 })
		// the needle is the whole filter, so every row that came back is the seeded message
		await expect(page.getByText(/^\d+ results?$/)).toBeVisible()
		await expect(page.getByText('No results')).toBeHidden()
	})

	// The tabs name what the results answer. They used to follow the draft instead, so a switch that could
	// not re-run moved the tab and left the page on the previous type.
	test('switching result type re-runs and takes the url with it', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, 'type=events'))
		await expect(page.getByText(/^\d+ results?$/)).toBeVisible()

		await resultTab(page, 'Players').click()
		await expect(page).toHaveURL(/type=players/)
		await expect(page.getByRole('table', { name: 'Player results' })).toBeVisible({ timeout: 20_000 })

		await resultTab(page, 'Matches').click()
		await expect(page).toHaveURL(/type=matches/)
		await expect(page.getByRole('table', { name: 'Match results' })).toBeVisible({ timeout: 20_000 })
	})

	// An unfinished node cannot be run and must not be silently dropped, so the results say so rather than
	// answering a query nobody asked for. Switching type stays available: it is still a switch of what is
	// being built, and Run catches the page up once the tree is finishable again.
	test('an unfinished filter replaces the results, and the type still switches', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, 'type=events'))
		await expect(page.getByText(/^\d+ results?$/)).toBeVisible()

		await page.getByRole('button', { name: 'Advanced' }).click()
		await page.getByRole('button', { name: 'Add to this group' }).first().click()
		await page.getByRole('option', { name: 'Event type' }).click()

		await expect(page.getByText('Unfinished filter')).toBeVisible()
		await expect(page.getByRole('region', { name: 'Event results' })).toBeHidden()

		await resultTab(page, 'Players').click()
		await expect(resultTab(page, 'Players')).toHaveAttribute('data-state', 'active')
		// the switch is pending, not applied: nothing below the tabs claims to be player results yet
		await expect(page.getByText('Unfinished filter')).toBeVisible()
		await expect(page.getByRole('table', { name: 'Player results' })).toBeHidden()

		// back in basic mode the tree no longer applies, so the query is runnable -- but not yet run
		await page.getByRole('button', { name: 'Basic' }).click()
		await expect(page.getByText('Run to see these results')).toBeVisible()

		await page.getByRole('button', { name: 'Run', exact: true }).click()
		await expect(page).toHaveURL(/type=players/)
		await expect(page.getByRole('table', { name: 'Player results' })).toBeVisible({ timeout: 20_000 })
	})

	// Reordering the results navigates, and the draft follows the url without being replaced by it: a mode switched
	// but not yet run survives.
	test('reordering the results keeps an unrun switch to advanced mode', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, 'type=events'))
		await expect(page.getByText(/^\d+ results?$/)).toBeVisible()
		await page.getByRole('button', { name: 'Advanced' }).click()
		await expect(page.getByRole('button', { name: 'Builder', exact: true })).toBeVisible()

		await page.getByRole('button', { name: 'Newest first' }).click()
		await expect(page).toHaveURL(/order=oldest/)
		await expect(page.getByRole('button', { name: 'Oldest first' })).toBeVisible()
		await expect(page.getByRole('button', { name: 'Builder', exact: true })).toBeVisible()
		await expect(page.getByRole('button', { name: 'Basic' })).toBeVisible()
	})

	// The text mode and the builder edit one tree, and a drag moves a node across blocks by its path, which shifts
	// under it as the node leaves its old block.
	test('the advanced text mode and builder edit one tree, and a dragged node moves into another block', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, 'type=events'))
		await page.getByRole('button', { name: 'Advanced' }).click()

		await page.getByRole('button', { name: 'Text', exact: true }).click()
		const editor = page.locator('.cm-content')
		await expect(editor).toBeEditable({ timeout: 20_000 })
		await editor.fill(
			[
				'type: and',
				'children:',
				'  - { type: eq, neg: false, args: [ { type: column, column: event.type }, { type: value, value: PLAYER_DIED } ] }',
				'  - { type: or, children: [] }',
			].join('\n'),
		)
		await page.getByRole('button', { name: 'Builder', exact: true }).click()

		const comparison = page.locator('[data-history-node="0"]')
		await expect(comparison).toContainText('Event type = PLAYER_DIED')
		const orBlock = page.locator('[data-history-node="1"]')
		await dragFrom(page, comparison.locator('> button'), () => centerOf(orBlock.getByRole('button', { name: 'Insert condition here' })))

		await expect(page.locator('[data-history-node="0/0"]')).toContainText('Event type = PLAYER_DIED')
		await page.getByRole('button', { name: 'Text', exact: true }).click()
		await expect(editor).toContainText(/type: and\s*children:\s*- type: or\s*children:\s*- type: eq/)
	})

	// Inside an open picker the chord picks the highlighted option and closes, and must not also run the page behind
	// it. Outside one it clicks Run from wherever focus is.
	test('the submit chord picks in an open picker, then runs the page', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, 'type=events'))
		await expect(page.getByText(/^\d+ results?$/)).toBeVisible()

		const picker = page.getByRole('combobox', { name: 'Server' })
		const pickedBefore = await picker.innerText()
		const executedUrl = page.url()
		await picker.click()
		await expect(page.locator('[cmdk-item][data-selected="true"]')).toHaveCount(1)
		await page.keyboard.press('ControlOrMeta+Enter')

		await expect(picker).toHaveAttribute('aria-expanded', 'false')
		await expect(picker).not.toHaveText(pickedBefore)
		expect(page.url()).toBe(executedUrl)

		await page.keyboard.press('ControlOrMeta+Enter')
		await expect(page).not.toHaveURL(executedUrl)
	})

	// A results row expands into the events behind its own count, fetched as rendered html and filled into a
	// panel row by the delegated handlers rather than by react.
	test('a player row opens the events behind its count', async ({ app, page }) => {
		await page.goto(historyUrl(app, `type=players&name=${HISTORY_TALKER}`))

		const table = page.getByRole('table', { name: 'Player results' })
		const row = table.getByRole('row').filter({ hasText: HISTORY_TALKER })
		await expect(row).toBeVisible({ timeout: 30_000 })

		// the count cell, not the row: the player's name is its own target and opens their details instead
		await row.getByRole('cell').last().click()
		// the panel is the row's sibling, revealed and filled once the events come back
		const panel = table.locator('tr[data-dom-row-events-panel]:not([hidden])')
		await expect(panel).toBeVisible({ timeout: 20_000 })
		await expect(panel.getByText(HISTORY_NEEDLE).first()).toBeVisible({ timeout: 20_000 })
	})

	// A results row carries the disclosure on the whole <tr>, so anything interactive inside one was reached
	// second and never at all: a layer name only ever expanded the row it sat in.
	test('a layer name in a match row opens the layer rather than the row', async ({ app, page }) => {
		await page.goto(historyUrl(app, 'type=matches'))
		const table = page.getByRole('table', { name: 'Match results' })
		await expect(table).toBeVisible({ timeout: 30_000 })

		const opener = table.locator('button[data-dom-window="layer-info"]').first()
		await expect(opener).toBeVisible({ timeout: 30_000 })
		await opener.click()

		// the layer window is the only thing on this page that draws one
		await expect(page.getByRole('button', { name: 'Close window' })).toBeVisible({ timeout: 20_000 })
		await expect(table.locator('tr[data-dom-row-events-panel]:not([hidden])')).toHaveCount(0)
	})

	// Length is a derived column, not a stored one, so it is worth checking the bound reaches the sql at all.
	test('filters matches by how long they ran', async ({ app, page }) => {
		await page.goto(historyUrl(app, 'type=matches'))
		const total = page.getByText(/^\d+ results?$/)
		await expect(total).toBeVisible({ timeout: 30_000 })
		expect(Number.parseInt(await total.innerText(), 10)).toBeGreaterThan(0)

		// longer than anything this app has played, so the filter has to empty the results
		await gotoReady(page, historyUrl(app, 'type=matches&durationMin=100000'))
		await expect(page.getByText('0 results')).toBeVisible()
	})

	// A field the result type lists by default keeps its row once cleared, and its text and number inputs are
	// uncontrolled, so a clear that only reached the draft left the old value showing.
	test('a row clear empties the input beside it', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&matchId=1`))

		const matchId = page.getByRole('group', { name: 'Match id', exact: true })
		await expect(matchId.getByRole('spinbutton')).toHaveValue('1')
		await matchId.getByRole('button', { name: 'Clear' }).click()
		await expect(matchId.getByRole('spinbutton')).toHaveValue('')

		// an edit still inside its debounce is committed before the clear, not after it
		const chat = page.getByRole('group', { name: 'Chat contains' })
		await chat.getByRole('textbox').fill('typed')
		await chat.getByRole('button', { name: 'Clear' }).click()
		await expect(chat.getByRole('textbox')).toHaveValue('')

		await page.getByRole('button', { name: 'Run', exact: true }).click()
		await expect(page).not.toHaveURL(/matchId=|chat=/)

		await gotoReady(page, historyUrl(app, 'type=matches&killsMin=3&killsMax=9'))
		const kills = page.getByRole('group', { name: 'Match kills', exact: true })
		await expect(kills.getByRole('spinbutton', { name: 'Min' })).toHaveValue('3')
		await kills.getByRole('button', { name: 'Clear' }).click()
		await expect(kills.getByRole('spinbutton', { name: 'Min' })).toHaveValue('')
		await expect(kills.getByRole('spinbutton', { name: 'Max' })).toHaveValue('')
	})

	test('clear all empties every field the rail is holding', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&matchId=1&servers=%5B%22${app.serverId}%22%5D`))
		await expect(page.getByText(/^\d+ results?$/)).toBeVisible()

		const clear = page.getByRole('button', { name: 'Clear All', exact: true })
		await expect(clear).toBeEnabled()
		await clear.click()
		await expect(clear).toBeDisabled()
		await expect(page.getByRole('group', { name: 'Chat contains' }).getByRole('textbox')).toHaveValue('')
		await expect(page.getByRole('group', { name: 'Match id', exact: true }).getByRole('spinbutton')).toHaveValue('')

		// the draft is cleared, not the executed query: running is what takes it to the url
		await page.getByRole('button', { name: 'Run', exact: true }).click()
		await expect(page).not.toHaveURL(new RegExp(HISTORY_NEEDLE))
	})

	// The activity feed's secondary filter, compiled to sql here rather than applied to an already-rendered
	// feed, so the two can disagree with nothing failing.
	test('the quick filter narrows the events by kind', async ({ app, page }) => {
		await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&feed=CHAT`))
		const results = page.getByRole('region', { name: 'Event results' })
		await expect(results.getByText(HISTORY_NEEDLE).first()).toBeVisible({ timeout: 30_000 })

		// a chat message is not part of the audit trail, so the same query under SLM Events matches nothing
		await gotoReady(page, historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&feed=SLM_EVENTS`))
		await expect(page.getByText('0 results')).toBeVisible()
	})

	// The channel is written into the index as the message is recorded, so this covers the whole path: the
	// event's channel reaching the column, and the column reaching the sql.
	test('filters chat by the channel it was sent to', async ({ app, page }) => {
		await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&channel=ChatAll`))
		const results = page.getByRole('region', { name: 'Event results' })
		await expect(results.getByText(HISTORY_NEEDLE).first()).toBeVisible({ timeout: 30_000 })

		// the seeded message went to all chat, so asking for the admin channel has to miss it
		await gotoReady(page, historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&channel=ChatAdmin`))
		await expect(page.getByText('0 results')).toBeVisible()
	})

	// Groups and flags are read from the group index and the flag mirror, which hold players as they are now. The
	// shooter's flag is set on the BM stub behind the app's back, so only the flag scan can bring it in. The shooter
	// matches both rules and takes the first: a player in "Named" who also holds the flag would mean the index
	// ignored rule priority.
	test('the players tab filters by group and by battlemetrics flag', async ({ app, page }) => {
		const talker = await historyTalker(app)
		const { attacker } = await seedKill(app)
		const shooter = app.bm.findByEos(attacker) ?? app.bm.addPlayer({ eosId: attacker })
		shooter.flagIds = [WATCHLIST_FLAG]
		await rearrange(app, {
			globalSettings: (settings) => {
				settings.playerGroupings[E2E_GROUPING] = {
					rules: [
						{ type: 'battlemetrics', flag: WATCHLIST_FLAG, group: 'Watched' },
						{ type: 'name-regex', pattern: '^\\s*e2e_history_', group: 'Named' },
					],
					groups: { Watched: { color: { type: 'custom', color: '#ff0000' } } },
				}
			},
		})
		expect(await app.control('index-player-groups')).toMatchObject({ code: 'ok', flagSync: 'full' })

		const table = page.getByRole('table', { name: 'Player results' })
		const rowOf = (name: string) => table.getByRole('row').filter({ hasText: name })
		const groupsParam = (groups: string[]) =>
			`type=players&grouping=${encodeURIComponent(E2E_GROUPING)}&groups=${encodeURIComponent(JSON.stringify(groups))}`

		await gotoReady(page, historyUrl(app, groupsParam(['Watched'])))
		await expect(rowOf(HISTORY_SHOOTER)).toBeVisible()
		await expect(rowOf(HISTORY_SHOOTER).getByRole('cell', { name: 'Watched', exact: true })).toBeVisible()
		await expect(page.getByText('1 result', { exact: true })).toBeVisible()

		await gotoReady(page, historyUrl(app, groupsParam(['Named'])))
		await expect(rowOf(HISTORY_TALKER)).toBeVisible()
		await expect(page.getByText('1 result', { exact: true })).toBeVisible()

		await gotoReady(page, historyUrl(app, `type=players&bmFlags=${encodeURIComponent(JSON.stringify([WATCHLIST_FLAG]))}`))
		await expect(rowOf(HISTORY_SHOOTER)).toBeVisible()
		await expect(page.getByText('1 result', { exact: true })).toBeVisible()

		// shown on the players tab before anything is asked for
		await gotoReady(page, historyUrl(app, 'type=players'))
		await expect(page.getByRole('group', { name: 'Group', exact: true })).toBeVisible()
		await expect(page.getByRole('group', { name: 'BM flag', exact: true })).toBeVisible()

		// elsewhere the same fields filter the events a member is named in: the kill names the flagged shooter, and the
		// talker's chat names nobody flagged
		const client = await adminClient(app)
		const total = (res: Awaited<ReturnType<typeof client.history.query>>) =>
			res.code === 'ok' && res.type === 'events' ? res.total : undefined
		const kills = await client.history.query({
			query: { type: 'events', feed: 'KILLFEED', players: [talker.eos], bmFlags: [WATCHLIST_FLAG] },
		})
		expect(total(kills)).toBeGreaterThan(0)
		const chat = await client.history.query({ query: { type: 'events', chat: HISTORY_NEEDLE, bmFlags: [WATCHLIST_FLAG] } })
		expect(total(chat)).toBe(0)
		const named = await client.history.query({
			query: { type: 'events', chat: HISTORY_NEEDLE, grouping: E2E_GROUPING, groups: ['Named'], players: [talker.eos] },
		})
		expect(total(named)).toBeGreaterThan(0)

		// A recent sync reads only the players BM has seen since the last sync, which a flag added to an active player
		// reaches without waiting for the next full one
		const talkerOnBm = app.bm.findByEos(talker.eos) ?? app.bm.addPlayer({ eosId: talker.eos })
		talkerOnBm.flagIds = [SEEDER_FLAG]
		talkerOnBm.lastSeen = Date.now()
		expect(await app.control('index-player-groups', { sync: 'recent' })).toMatchObject({ code: 'ok', flagSync: 'recent' })
		const seeders = await client.history.query({ query: { type: 'players', bmFlags: [SEEDER_FLAG] } })
		const playersTotal = (res: typeof seeders) => (res.code === 'ok' && res.type === 'players' ? res.total : undefined)
		expect(playersTotal(seeders)).toBe(1)

		// A flag created on BM has its holders read whenever they were last seen, and a deleted one is dropped from
		// every player without a read, once a sync fetches the org's flag list again. The syncs below fetch it as one does
		// once the cached list has aged out. Asserted on the outcome: the app's own sync timer may be the one to notice either.
		// the stream's first yield is the flags it already knows, which says it is subscribed
		const watch = new AbortController()
		const flagLists = (await client.battlemetrics.watchOrgFlags(undefined, { signal: watch.signal }))[Symbol.asyncIterator]()
		await flagLists.next()
		const created = { ...app.bm.orgFlags[0], id: E2E_CREATED_FLAG, name: 'E2E Created' }
		app.bm.orgFlags.push(created)
		shooter.flagIds = [WATCHLIST_FLAG, E2E_CREATED_FLAG]
		shooter.lastSeen = 0
		await app.control('index-player-groups', { sync: 'recent', orgFlagsMaxAgeMs: 0 })
		expect(playersTotal(await client.history.query({ query: { type: 'players', bmFlags: [E2E_CREATED_FLAG] } }))).toBe(1)
		// clients are told of the new flag
		const pushed = await flagLists.next()
		watch.abort()
		expect(pushed.done ? [] : pushed.value.map((flag) => flag.id)).toContain(E2E_CREATED_FLAG)

		app.bm.orgFlags.splice(app.bm.orgFlags.indexOf(created), 1)
		shooter.flagIds = [WATCHLIST_FLAG]
		await app.control('index-player-groups', { sync: 'recent', orgFlagsMaxAgeMs: 0 })
		expect(playersTotal(await client.history.query({ query: { type: 'players', bmFlags: [E2E_CREATED_FLAG] } }))).toBe(0)
	})

	// `player` matches an event the player is named in at all, which for a kill is both ends of it. The role
	// qualifier is the only thing that tells the two apart, and getting it wrong reads as working: a row-scoped
	// assocType would match the attacker's row of the victim's own death.
	test('tells a kill apart by which end of it a player was on', async ({ app, page }) => {
		const { attacker, victim } = await seedKill(app)
		const kills = (eos: string, role: 'attacker' | 'victim') =>
			historyUrl(app, `type=events&feed=ALL&types=%5B%22PLAYER_DIED%22%5D&players=%5B%22${eos}%22%5D&playerRole=${role}`)
		const total = page.getByText(/^\d+ results?$/)

		await gotoReady(page, kills(attacker, 'attacker'))
		await expect(total).toBeVisible()
		expect(Number.parseInt(await total.innerText(), 10)).toBeGreaterThan(0)

		// the same player, the other end: they did the killing, so they were nobody's victim
		await gotoReady(page, kills(attacker, 'victim'))
		await expect(page.getByText('0 results')).toBeVisible()

		await gotoReady(page, kills(victim, 'victim'))
		await expect(total).toBeVisible()
		expect(Number.parseInt(await total.innerText(), 10)).toBeGreaterThan(0)
	})

	// The id is on every row, which is what makes the filter usable: you read one off a row and ask for it.
	test('shows the match id on every event row, and filters by it', async ({ app, page }) => {
		await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}`))
		const results = page.getByRole('region', { name: 'Event results' })
		await expect(results.getByText(HISTORY_NEEDLE).first()).toBeVisible({ timeout: 30_000 })

		const tag = results.getByText(/^#\d+$/).first()
		await expect(tag).toBeVisible()
		const matchId = Number.parseInt((await tag.innerText()).slice(1), 10)
		expect(matchId).toBeGreaterThan(0)

		// the same events, asked for by the id their rows carry
		await gotoReady(page, historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&matchId=${matchId}`))
		await expect(results.getByText(HISTORY_NEEDLE).first()).toBeVisible()

		// no match has this id, so nothing can be from it
		await gotoReady(page, historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&matchId=999999`))
		await expect(page.getByText('0 results')).toBeVisible()
	})

	// A match row's menu acts on the layer that was played, which needs no server frame -- the delegated
	// handler used to refuse to open any menu without one.
	test('right-clicking a match row offers the layer actions', async ({ app, page }) => {
		await page.goto(historyUrl(app, 'type=matches'))
		const table = page.getByRole('table', { name: 'Match results' })
		await expect(table).toBeVisible({ timeout: 30_000 })

		const row = table.locator('tbody tr[data-dom-menu]').first()
		await expect(row).toBeVisible({ timeout: 30_000 })
		await row.click({ button: 'right' })
		await expect(page.getByRole('menuitem', { name: 'Show details' })).toBeVisible({ timeout: 20_000 })
	})

	// An entry the menu cannot serve is left out rather than greyed, so what it offers depends on whether
	// there is a live player behind it. A players result that names no one server has no frame at all.
	test('a player row menu drops what it cannot serve, and keeps what it can', async ({ app, page }) => {
		await page.goto(historyUrl(app, `type=players&name=${HISTORY_TALKER}`))
		const table = page.getByRole('table', { name: 'Player results' })
		const row = table.getByRole('row').filter({ hasText: HISTORY_TALKER })
		await expect(row).toBeVisible({ timeout: 30_000 })
		await row.click({ button: 'right' })

		await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible({ timeout: 20_000 })
		await expect(page.getByRole('menuitem', { name: 'Kick' })).toHaveCount(0)
		await page.keyboard.press('Escape')

		// the same row scoped to the one server the seeded player is still connected to: now there is a live
		// player behind the menu, so the actions that need one come back
		await page.goto(historyUrl(app, `type=players&name=${HISTORY_TALKER}&servers=%5B%22${app.serverId}%22%5D`))
		const scopedRow = page.getByRole('table', { name: 'Player results' }).getByRole('row').filter({ hasText: HISTORY_TALKER })
		await expect(scopedRow).toBeVisible({ timeout: 30_000 })
		await scopedRow.click({ button: 'right' })
		await expect(page.getByRole('menuitem', { name: 'Kick' })).toBeVisible({ timeout: 20_000 })
	})

	// The badge is only worth drawing if it says what the match was. Its details come from the page's own
	// result rather than a fetch, and the tooltip has to be pinnable for the link inside it to be reachable.
	test('the match id badge says what the match was, and opens its layer', async ({ app, page }) => {
		await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}`))
		const results = page.getByRole('region', { name: 'Event results' })
		const badge = results
			.getByRole('button')
			.filter({ hasText: /^#\d+$/ })
			.first()
		await expect(badge).toBeVisible({ timeout: 30_000 })

		await badge.hover()
		const tip = page.getByRole('tooltip')
		await expect(tip).toContainText(app.serverId, { timeout: 20_000 })

		// clicking copies the id and pins the tip, which is the only state where the pointer can reach its link
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
		await badge.click()
		const matchId = (await badge.innerText()).trim().slice(1)
		await expect.poll(() => readClipboard(page)).toBe(matchId)
		await tip.getByRole('button', { name: 'Show details' }).click()
		await expect(page.getByRole('button', { name: 'Close window' })).toBeVisible({ timeout: 20_000 })
	})

	// The field is a list now. A union rather than a single value is the whole point, and the old spelling has
	// to keep answering, since every saved query and shared link written before this carries it.
	test('filters matches by several outcomes at once', async ({ app, page }) => {
		const total = page.getByText(/^\d+ results?$/)
		const count = async (search: string) => {
			await gotoReady(page, historyUrl(app, search))
			await expect(total).toBeVisible()
			return Number.parseInt(await total.innerText(), 10)
		}

		expect(await count('type=matches')).toBeGreaterThan(0)
		const all = await count('type=matches&outcomes=%5B%22team1%22%2C%22team2%22%2C%22draw%22%5D')
		const parts =
			(await count('type=matches&outcomes=%5B%22team1%22%5D')) +
			(await count('type=matches&outcomes=%5B%22team2%22%5D')) +
			(await count('type=matches&outcomes=%5B%22draw%22%5D'))
		expect(parts).toBe(all)

		expect(await count('type=matches&outcome=team1')).toBe(await count('type=matches&outcomes=%5B%22team1%22%5D'))
	})

	// Ordered in sql, so what is asserted is the page the server picked rather than a reorder in the browser.
	// Length is the derived one of the three; ticket difference compiles the same way.
	test('sorts matches by length', async ({ app, page }) => {
		await page.goto(historyUrl(app, 'type=matches'))
		const table = page.getByRole('table', { name: 'Match results' })
		await expect(table).toBeVisible({ timeout: 30_000 })

		const header = table.getByRole('columnheader', { name: /Length/ })
		const nth = (await table.locator('thead th').allInnerTexts()).findIndex((text) => text.startsWith('Length')) + 1
		expect(nth).toBeGreaterThan(0)
		const column = () => table.locator(`tbody tr[data-dom-menu] td:nth-child(${nth})`).allInnerTexts()
		// a match with no recorded end has no length, and sql puts those last whichever way the rest runs
		const check = (cells: string[], dir: 'asc' | 'desc') => {
			const lengths = cells.filter((cell) => cell.trim() !== '').map(Number)
			expect(cells.slice(0, lengths.length).every((cell) => cell.trim() !== '')).toBe(true)
			expect(lengths).toEqual([...lengths].sort((a, b) => (dir === 'asc' ? a - b : b - a)))
		}

		await header.click()
		await expect(header).toHaveAttribute('aria-sort', 'descending', { timeout: 20_000 })
		check(await column(), 'desc')

		await header.click()
		await expect(header).toHaveAttribute('aria-sort', 'ascending', { timeout: 20_000 })
		check(await column(), 'asc')
	})

	// The selection rides in the url beside the query, so a copied link reopens the same rows.
	test('a dragged selection rides in the url, and its link reopens it', async ({ app, page }) => {
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
		const lines = await seedSelectionChat(app)
		// newest first, so the seeded lines are on the first page however much the file has recorded before them
		await page.goto(historyUrl(app, `type=events&servers=%5B%22${app.serverId}%22%5D`))
		const results = page.getByRole('region', { name: 'Event results' })
		const rowWith = (text: string) => results.locator(':scope > [data-dom-row]').filter({ hasText: text })
		const timeOf = (text: string) => rowWith(text).locator('[data-dom-tip-time]').first()
		await expect(rowWith(lines[2])).toBeVisible({ timeout: 30_000 })

		// the raw menu's text form, read off its link: events have no other
		const rawHref = async () => {
			await page.getByRole('button', { name: 'Raw' }).click()
			const item = page.getByRole('menuitem')
			await expect(item).toHaveCount(1)
			const href = await item.getAttribute('href')
			await page.keyboard.press('Escape')
			return href!
		}
		expect(await rawHref()).not.toMatch(/sel=/)

		await dragFrom(page, timeOf(lines[0]), () => centerOf(timeOf(lines[2])))
		await expect(page).toHaveURL(/sel=/)
		const selected = results.locator(':scope > [data-selected]')
		await expect(selected).toHaveCount(3)

		// the raw link follows the selection, and answers with just its events
		const href = await rawHref()
		expect(href).toMatch(/sel=/)
		expect(href).toMatch(/contentType=text%2Fplain/)
		const rawRes = await page.request.get(new URL(href, page.url()).href)
		expect(rawRes.headers()['content-type']).toMatch(/^text\/plain/)
		const rawLines = (await rawRes.text()).split('\n').filter((line) => line !== '')
		expect(rawLines).toEqual([...lines].reverse().map((line) => expect.stringContaining(line)))

		await timeOf(lines[1]).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy timestamp (ISO 8601)' }).click()
		await expect.poll(() => readClipboard(page)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)

		await timeOf(lines[1]).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy selection as text' }).click()
		// one line per row in the order they are shown, newest first, each leading with its full timestamp
		await expect
			.poll(async () => (await readClipboard(page)).split('\n'))
			.toEqual(
				[...lines].reverse().map((line) => expect.stringMatching(new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d .*${line}`))),
			)

		await timeOf(lines[1]).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy link to selection' }).click()
		await expect.poll(() => readClipboard(page)).toContain('sel=')
		const link = await readClipboard(page)
		// bounded at the newest selected event, so events matching after the copy leave the selection on top
		expect(new URL(link).searchParams.get('to')).toBe(await timeOf(lines[2]).getAttribute('data-dom-tip-time'))
		const later = `zqselectionlater${Date.now()}`
		app.emu.world.chat(await historyTalker(app), 'ChatAll', later)
		await app.waitFor(() => searchableChatMatches(app, later) > 0 || undefined, {
			label: `${later} to become searchable`,
			timeoutMs: 30_000,
		})

		await gotoReady(page, link)
		await expect(selected).toHaveCount(3)
		await expect(selected.first()).toBeInViewport()
		await expect(rowWith(later)).toHaveCount(0)
		await expect(page.getByLabel('To', { exact: true })).toHaveValue(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/)

		// a click on a time selects its row alone, and a second click on the only selected row clears it,
		// and the url with it
		await timeOf(lines[2]).click()
		await expect(selected).toHaveCount(1)
		await timeOf(lines[2]).click()
		await expect(selected).toHaveCount(0)
		await expect(page).not.toHaveURL(/sel=/)
	})

	// The activity log's link is a history query of the same match and filter, so its ends have to be events
	// the query returns. Chat is what both sides agree on under every filter the log offers.
	test('a selection in the activity log links to the same rows on the history page', async ({ app, page }) => {
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
		const lines = await seedSelectionChat(app)

		await page.goto(app.loginUrl())
		const feed = page.getByRole('region', { name: 'Server Activity' })
		const rowWith = (text: string) => feed.locator('[data-dom-row]').filter({ hasText: text })
		await expect(rowWith(lines[2])).toBeVisible({ timeout: 20_000 })
		const timeOf = (text: string) => rowWith(text).locator('[data-dom-tip-time]').first()

		await dragFrom(page, timeOf(lines[0]), () => centerOf(timeOf(lines[2])))
		const ids = await Promise.all(lines.map((line) => rowWith(line).getAttribute('data-dom-row')))
		await expect(feed.locator('[data-dom-row][data-selected]')).toHaveCount(3)

		// the log has its own events, so its text is built here in the browser
		await timeOf(lines[1]).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy selection as text' }).click()
		await expect.poll(async () => (await readClipboard(page)).split('\n')).toHaveLength(3)
		const logText = (await readClipboard(page)).split('\n')

		await timeOf(lines[1]).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy link to selection' }).click()
		await expect.poll(() => readClipboard(page)).toContain('sel=')
		const link = await readClipboard(page)
		expect(decodeURIComponent(link)).toContain(`"${ids[0]}","${ids[2]}"`)

		await page.goto(link)
		const results = page.getByRole('region', { name: 'Event results' })
		const selected = results.locator(':scope > [data-selected]')
		await expect(selected.first()).toHaveAttribute('data-dom-row', ids[0]!, { timeout: 30_000 })
		await expect(selected.last()).toHaveAttribute('data-dom-row', ids[2]!)
		await expect(selected.first()).toBeInViewport()

		// the history page's comes from the server, through the same text builder: line for line the same, with
		// each line naming its match after its time, as the page draws it, since results can span several
		await results.locator(':scope > [data-selected] [data-dom-tip-time]').first().click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy selection as text' }).click()
		const TIME_LENGTH = 'yyyy-mm-dd hh:mm:ss'.length
		await expect
			.poll(async () => (await readClipboard(page)).split('\n'))
			.toEqual(
				logText.map((line) =>
					expect.stringMatching(
						new RegExp(`^${escapeRegExp(line.slice(0, TIME_LENGTH))} #\\d+ ${escapeRegExp(line.slice(TIME_LENGTH + 1))}$`),
					),
				),
			)
	})

	// The events under a results row select like a feed's own, and name the events of that row's narrowed query.
	test("a selection in a player row's events links to that player's events", async ({ app, page }) => {
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
		const lines = await seedSelectionChat(app)
		await page.goto(historyUrl(app, `type=players&name=${HISTORY_TALKER}`))
		const table = page.getByRole('table', { name: 'Player results' })
		// the chevron cell, since the name opens the player's window rather than the row
		await table.getByRole('row').filter({ hasText: HISTORY_TALKER }).locator('td').first().click({ timeout: 30_000 })

		const slot = table.locator('[data-dom-row-events-slot]')
		const rowWith = (text: string) => slot.locator(':scope > [data-dom-row]').filter({ hasText: text })
		const timeOf = (text: string) => rowWith(text).locator('[data-dom-tip-time]').first()
		await expect(rowWith(lines[0])).toBeVisible({ timeout: 30_000 })

		// newest first, so the last line seeded is the top row
		await dragFrom(page, timeOf(lines[2]), () => centerOf(timeOf(lines[0])))
		await expect(slot.locator(':scope > [data-selected]')).toHaveCount(3)

		await timeOf(lines[1]).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy selection as text' }).click()
		await expect
			.poll(async () => (await readClipboard(page)).split('\n'))
			.toEqual([...lines].reverse().map((line) => expect.stringContaining(line)))

		await timeOf(lines[1]).click({ button: 'right' })
		await page.getByRole('menuitem', { name: 'Copy link to selection' }).click()
		await expect.poll(() => readClipboard(page)).toContain('sel=')
		const link = await readClipboard(page)
		// an events query, the url's default type, of the row's player alone
		expect(link).not.toContain('type=')
		expect(link).toMatch(/[?&]player=/)

		await page.goto(link)
		const selected = page.getByRole('region', { name: 'Event results' }).locator(':scope > [data-selected]')
		await expect(selected).toHaveCount(3, { timeout: 30_000 })
		await expect(selected.first()).toContainText(lines[2])
	})

	// The player and squad windows draw their events row by row in react, as against the feeds built as dom, and
	// sit outside the router's context. A selection there still links, to the history page's events for them.
	test("a selection in a player's window links to their events", async ({ app, page }) => {
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
		const lines = await seedSelectionChat(app)
		await page.goto(app.loginUrl())
		const logRow = page.getByRole('region', { name: 'Server Activity' }).locator('[data-dom-row]').filter({ hasText: lines[2] })
		await logRow.getByText(HISTORY_TALKER).click({ timeout: 20_000 })

		const link = await dragAndCopyLink(page, lines)
		expect(link).toMatch(/[?&]player=/)
		await expectLinkSelects(page, link, lines)
	})

	test("a selection in a squad's window links to its match", async ({ app, page }) => {
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
		const squadName = `zqsquad${Date.now()}`
		app.emu.world.createSquad(await historyTalker(app), squadName)
		const lines = await seedSelectionChat(app)
		await page.goto(app.loginUrl())
		const created = page.getByRole('region', { name: 'Server Activity' }).locator('[data-dom-row]').filter({ hasText: squadName })
		await created.getByText(/^Squad \d+/).click({ timeout: 20_000 })

		const link = await dragAndCopyLink(page, lines)
		// history has no squad filter, so the link is to the squad's match
		expect(link).toMatch(/matchId=\d+/)
		await expectLinkSelects(page, link, lines)
	})

	// Last: it leaves a saved query behind. Saving names the query the page is working on, so the next save
	// updates that one rather than duplicating it under a second name.
	test('saves a query, then updates it in place', async ({ app, page }) => {
		await gotoReady(page, historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}`))
		await expect(page.getByText(/^\d+ results?$/)).toBeVisible()

		const name = `e2e saved ${Date.now()}`
		await page.getByRole('button', { name: 'Save', exact: true }).click()
		await page.getByPlaceholder('Query name').fill(name)
		await page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true }).click()

		// the page now holds a saved query of the user's own, so Save becomes update-or-save-as-new
		const update = page.getByRole('button', { name: 'Update', exact: true })
		await expect(update).toBeVisible()

		await resultTab(page, 'Matches').click()
		await expect(page).toHaveURL(/type=matches/)
		await update.click()
		await expect(page.getByText(`Updated "${name}"`)).toBeVisible({ timeout: 20_000 })

		// what was saved is what the page was showing when it was updated
		await page.goto(historyUrl(app, 'type=events'))
		await page.getByRole('button', { name: 'Saved' }).click()
		await page.getByRole('link', { name }).click()
		await expect(page).toHaveURL(/type=matches/)
	})

	// Event rows are drawn on the app server, which knows the viewer's zone only because the page sends it. The
	// browser runs in a zone neither the app process nor the shared server has.
	test.describe('in a time zone of its own', () => {
		const VIEWER_ZONE = 'Australia/Adelaide'
		test.use({ timezoneId: VIEWER_ZONE })

		test("shows times in the viewer's zone, a server's, or one the query names", async ({ app, page }) => {
			await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
			const results = page.getByRole('region', { name: 'Event results' })
			const time = results.locator('[data-dom-tip-time]').first()
			const expectTimesIn = async (zone: string) => {
				await expect(time).toBeVisible({ timeout: 30_000 })
				const epoch = Number(await time.getAttribute('data-dom-tip-time'))
				await expect(time).toHaveText(TZ.formatDateTime(epoch, zone))
				await time.hover()
				// the zone's names differ between node's and chromium's time zone data, so only the time is compared
				const tooltip = page.getByRole('tooltip')
				await expect(tooltip).toHaveText(new RegExp(`^${escapeRegExp(TZ.formatDateTime(epoch, zone))} \\S`), { timeout: 20_000 })
				if (zone === VIEWER_ZONE) await expect(tooltip).not.toContainText(VIEWER_ZONE)
				else await expect(tooltip).toContainText(`(${zone})`)
				await time.click({ button: 'right' })
				await page.getByRole('menuitem', { name: 'Copy event as text' }).click()
				await expect.poll(() => readClipboard(page)).toMatch(new RegExp(`^${escapeRegExp(TZ.formatDateTime(epoch, zone))} `))
				await page.keyboard.press('Escape')
			}

			await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}`))
			await expectTimesIn(VIEWER_ZONE)

			// the Raw menu's text is answered by the server, which only knows the viewer's zone from the link
			await page.getByRole('button', { name: 'Raw' }).click()
			const rawHref = await page.getByRole('menuitem').first().getAttribute('href')
			await page.keyboard.press('Escape')
			expect(new URL(rawHref!, page.url()).searchParams.get('tz')).toBe(VIEWER_ZONE)

			await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&tz=${app.serverId}`))
			await expectTimesIn(SHARED_SERVER_TIME_ZONE)

			await page.getByRole('combobox', { name: 'Time zone', exact: true }).click()
			const localOption = page.getByRole('option', { name: /^Local \(/ })
			await expect(localOption).toBeVisible()
			await expect(localOption).not.toContainText(VIEWER_ZONE)
			await page.getByPlaceholder('Search...').fill('Kiritimati')
			await page.getByRole('option', { name: 'Pacific/Kiritimati' }).click()
			await page.getByRole('button', { name: 'Run', exact: true }).click()
			await expect(page).toHaveURL(/tz=Pacific%2FKiritimati/)
			await expectTimesIn('Pacific/Kiritimati')

			// a custom range is shown, and entered, in the query's zone
			const fromTime = Date.UTC(2026, 0, 2, 3, 4)
			await page.goto(historyUrl(app, `type=events&chat=${HISTORY_NEEDLE}&tz=Pacific%2FKiritimati&from=${fromTime}`))
			await expect(page.getByLabel('From', { exact: true })).toHaveValue(TZ.toWallInput(fromTime, 'Pacific/Kiritimati'))
		})
	})
})
