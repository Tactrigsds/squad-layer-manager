import { type AppFixture, createAppFixture, type TestUser } from '../harness/app-fixture'
import { role } from '../harness/arrange'
import { createOrpcClient, type TestOrpcClient } from '../harness/orpc-client'
import { gotoReady } from '../harness/ready'
import { expect, test } from './fixtures'

// What a restricted user is shown, against one app holding both sides of the console line. The Settings
// link is shown when the user can reach anything on that page at all, so a user who can see the dashboard
// and nothing else must not be offered it. squad-server:view-console is deliberately separate from
// squad-server:view, because the console discloses player ids, IPs and admin chat -- these tests are how
// the separation stays real rather than nominal.

const VIEWER: TestUser = { discordId: 900000000000000051n, username: 'test-nav-viewer' }
const READER: TestUser = { discordId: 900000000000000052n, username: 'test-console-reader' }
const HISTORIAN: TestUser = { discordId: 900000000000000053n, username: 'test-historian' }

let app: AppFixture

test.beforeAll(async () => {
	app = await createAppFixture({
		users: [VIEWER, READER, HISTORIAN],
		globalSettings: (settings) => {
			// site:authorized is what lets the session exist at all; squad-server:view gets them the dashboard.
			// nothing here grants any settings access, the server registry, or the console.
			settings.rbac.roles['dashboard-only'] = role(['site:authorized', 'squad-server:view'], { users: [VIEWER] })
			settings.rbac.roles['console-reader'] = role(['site:authorized', 'squad-server:view', 'squad-server:view-console'], {
				users: [READER],
			})
			settings.rbac.roles['historian'] = role(['site:authorized', 'squad-server:view', 'history:query'], { users: [HISTORIAN] })
		},
	})
})

test.afterAll(async () => {
	await app?.dispose()
})

test.describe('a dashboard-only user', () => {
	test('is withheld the Settings link, and shown what they do and do not hold', async ({ page }) => {
		await gotoReady(page, app.loginUrl(VIEWER))
		// they really are on the dashboard, so the missing link below is about permissions and not a dead session
		await expect(page.getByRole('heading', { name: 'Match History' })).toBeVisible()
		await expect(page.getByRole('link', { name: 'Settings' })).toHaveCount(0)

		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: 'Permissions' }).click()
		const dialog = page.getByRole('dialog', { name: 'User Permissions' })

		// the role they hold, with the permissions attributed to it
		await expect(dialog.getByText('dashboard-only')).toBeVisible()
		await expect(dialog.getByText('squad-server:view')).toBeVisible()

		// the roles they don't hold are listed too, which is what makes the dialog a complete picture
		await expect(dialog.getByText('You have every role.')).toHaveCount(0)

		await dialog.getByRole('tab', { name: 'All Permissions' }).click()
		// the flat permission list, built from the base perms rather than the simulated ones
		await expect(dialog.getByRole('cell', { name: 'squad-server:view', exact: true })).toBeVisible()
		await expect(dialog.getByRole('heading', { name: "Permissions you don't have" })).toBeVisible()
		await expect(dialog.getByText('You have every permission.')).toHaveCount(0)
	})

	// history:query is its own grant: site access alone no longer reaches the history, in any of its forms
	test('is withheld the history page, and its text form', async ({ page }) => {
		await gotoReady(page, app.loginUrl(VIEWER))
		await expect(page.getByRole('heading', { name: 'Match History' })).toBeVisible()
		await expect(page.getByRole('link', { name: 'History', exact: true })).toHaveCount(0)

		await page.goto(app.loginUrl(VIEWER, '/history'))
		const alert = page.getByRole('alert')
		await expect(alert).toContainText('Permission denied', { timeout: 30_000 })
		await expect(alert).toContainText('history:query')

		const text = await page.request.get(new URL('/history?type=events&contentType=text%2Fplain', page.url()).href)
		expect(text.status()).toBe(403)
		expect(text.headers()['content-type']).toMatch(/^text\/plain/)
	})

	test('is withheld the server console', { tag: ['@firefox', '@webkit'] }, async ({ page }) => {
		await gotoReady(page, app.loginUrl(VIEWER))
		// they really are on the dashboard: the denial below is about the console, not a broken session
		await expect(page.getByRole('heading', { name: 'Match History' })).toBeVisible()

		await page.getByRole('button', { name: 'Server Actions' }).click()
		const item = page.getByRole('menuitem', { name: 'Server Console' })
		await expect(item).toBeVisible()
		await expect(item).toBeDisabled()

		// and the gate is not merely the disabled attribute: clicking it opens nothing
		await item.click({ force: true })
		await expect(page.getByRole('tabpanel', { name: /console output$/ })).toHaveCount(0)
	})
})

test.describe('a console-reader user', { tag: ['@firefox', '@webkit'] }, () => {
	test('is granted the console by the permission alone', async ({ page }) => {
		await gotoReady(page, app.loginUrl(READER))
		await expect(page.getByRole('heading', { name: 'Match History' })).toBeVisible()

		await page.getByRole('button', { name: 'Server Actions' }).click()
		await page.getByRole('menuitem', { name: 'Server Console' }).click()
		const output = page.getByRole('tabpanel', { name: /console output$/ })
		await expect(output).toBeVisible({ timeout: 20_000 })
		// reading the console does not extend to running commands on the server
		await expect(page.getByRole('textbox', { name: 'RCON command' })).toHaveCount(0)
		await page.getByRole('checkbox', { name: 'Show SLM requests' }).click()
		await expect(output.getByText('rcon <-').first()).toBeVisible({ timeout: 30_000 })
	})
})

// An RCON command shows only to a viewer who may read the console, since its text can carry what the console
// discloses. Anyone else is told that a feed or query may be missing events, but not which.
test.describe('a historian without the console', () => {
	const REDACTED = 'Some events may have been hidden because you lack the permissions to view them.'
	const query = { type: 'events' as const, types: ['SLM_RCON_COMMAND_RUN' as const] }
	let admin: TestOrpcClient
	let historian: TestOrpcClient

	test.beforeAll(async () => {
		admin = await createOrpcClient(app)
		historian = await createOrpcClient(app, HISTORIAN)
		expect(await admin.serverConsole.execute({ serverId: app.serverId, command: 'ListSquads' })).toMatchObject({ code: 'ok' })
		await expect
			.poll(async () => {
				const res = await admin.history.query({ query })
				return res.code === 'ok' && res.type === 'events' ? res.total : undefined
			})
			.toBeGreaterThan(0)
	})

	test('is shown no RCON commands in history, and warned that some were hidden', async ({ page }) => {
		const own = await historian.history.query({ query })
		expect(own).toMatchObject({ code: 'ok', total: 0, mayBeRedacted: true })
		expect(await admin.history.query({ query })).toMatchObject({ code: 'ok', mayBeRedacted: false })
		// a query that cannot reach a hidden type warns of nothing
		expect(await historian.history.query({ query: { type: 'events', types: ['PLAYER_CONNECTED' as const] } })).toMatchObject({
			code: 'ok',
			mayBeRedacted: false,
		})

		await gotoReady(page, `${app.loginUrl(HISTORIAN, '/history')}&types=${encodeURIComponent(JSON.stringify(query.types))}`)
		await expect(page.getByText('No results')).toBeVisible()
		await expect(page.getByRole('img', { name: REDACTED })).toBeVisible()
	})

	test('an admin sees the command on the activity feed, with no warning', async ({ page }) => {
		await gotoReady(page, app.loginUrl())
		const feed = page.getByRole('region', { name: 'Server Activity' })
		await expect(feed.getByText('ListSquads')).toBeVisible()
		await expect(feed.getByRole('img', { name: REDACTED })).toHaveCount(0)
	})

	test('is warned on the activity feed that some events were hidden', async ({ page }) => {
		await gotoReady(page, app.loginUrl(HISTORIAN))
		const feed = page.getByRole('region', { name: 'Server Activity' })
		await expect(feed.getByRole('img', { name: REDACTED })).toBeVisible()
		await expect(feed.locator('[data-tour="activity-feed"][data-synced]')).toBeVisible()
		await expect(feed.getByText('ListSquads')).toHaveCount(0)
	})
})

test('log out in the user menu ends the session', async ({ page }) => {
	await gotoReady(page, app.loginUrl(VIEWER))
	await page.getByLabel('User menu').click()
	const loggedOut = page.waitForResponse((res) => res.url().endsWith('/logout') && res.request().method() === 'POST')
	await page.getByRole('menuitem', { name: 'Log Out' }).click()
	expect((await loggedOut).status()).toBe(302)
	expect((await page.request.get(`${app.appUrl}/check-auth`)).status()).toBe(401)
})
