import type { Page } from '@playwright/test'
import * as Crypto from 'node:crypto'

import * as FB from '@/models/filter-builders.models'

import { mcpCall, mcpListTools, restCall, restTextStream } from '../harness/api-clients'
import { ADMIN_USER, type AppFixture, createAppFixture, type TestUser } from '../harness/app-fixture'
import { role } from '../harness/arrange'
import { savedQueue } from '../harness/inspect'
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

// An access token acts over MCP and REST as the user who created it, with that user's permissions and no more.
test.describe('an access token', () => {
	let viewerToken: string
	let adminToken: string

	test('is created in the user menu, shown once, and listed by its prefix', async ({ page }) => {
		await gotoReady(page, app.loginUrl(VIEWER))
		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: 'MCP/API Access' }).click()
		const dialog = page.getByRole('dialog', { name: 'MCP/API Access' })
		await dialog.getByRole('button', { name: 'Create an access token' }).click()
		const creator = page.getByRole('dialog', { name: 'New access token' })
		await creator.getByLabel('Token name').fill('e2e client')
		await creator.getByRole('button', { name: 'Create Token' }).click()
		viewerToken = (await page.getByTestId('created-api-token').textContent())!.trim()
		expect(viewerToken).toMatch(/^slm_pat_[0-9A-Za-z]{8}_[0-9A-Za-z]{38}$/)
		const mcpUrl = `${new URL(page.url()).origin}/mcp`
		const created = page.getByRole('dialog', { name: 'Token created' })
		await expect(created).toContainText(`claude mcp add --transport http slm ${mcpUrl} --header "Authorization: Bearer ${viewerToken}"`)

		await created.getByRole('button', { name: 'Done' }).click()
		const toolsHref = await dialog.getByRole('link', { name: 'MCP tools (JSON)' }).getAttribute('href')
		const tools = await (await fetch(toolsHref!)).json()
		expect(tools.tools.map((t: { name: string }) => t.name)).toContain('layer_queue__get_queue')
		const openApiHref = await dialog.getByRole('link', { name: 'OpenAPI description (JSON)' }).getAttribute('href')
		expect((await fetch(openApiHref!)).status).toBe(200)

		const listed = dialog.getByRole('list', { name: 'Clients' }).getByRole('listitem')
		await expect(listed).toHaveCount(1)
		await expect(listed).toContainText('e2e client')
		await expect(listed).toContainText(viewerToken.slice(0, 'slm_pat_'.length + 8))
		await expect(listed).not.toContainText(viewerToken.slice(-12))
	})

	test('reads what its user can see, and is refused what its user cannot do', async () => {
		const queue = await mcpCall(app, viewerToken, 'layer_queue__get_queue', { serverId: app.serverId })
		expect(queue).toMatchObject({ isError: false, body: { code: 'ok' } })

		const layer = queue.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const added = await mcpCall(app, viewerToken, 'layer_queue__add_items', { serverId: app.serverId, layerIds: [layer] })
		expect(added).toMatchObject({ isError: true, body: { code: 'err:permission-denied' } })
		expect(JSON.stringify(added.body.failures)).toContain('queue:write')

		const history = await mcpCall(app, viewerToken, 'history__query', { query: { type: 'events', types: ['PLAYER_CONNECTED'] } })
		expect(history).toMatchObject({ isError: true, body: { code: 'err:permission-denied' } })

		const version = await restCall(app, viewerToken, 'GET', '/version')
		expect(version).toMatchObject({
			status: 200,
			body: {
				version: expect.any(String),
				apiVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
				pluginApiVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/),
				docsUrl: expect.stringMatching(/^https?:\/\//),
				repoUrl: expect.stringMatching(/^https?:\/\//),
			},
		})
		const apiVersion = version.body.apiVersion
		expect(version.headers.get('slm-api-version')).toBe(apiVersion)
		expect(queue.headers.get('slm-api-version')).toBe(apiVersion)
		const refused = await restCall(app, 'nope', 'GET', '/version')
		expect(refused.status).toBe(401)
		expect(refused.headers.get('slm-api-version')).toBe(apiVersion)
		expect((await mcpCall(app, viewerToken, 'slm_version')).body.apiVersion).toBe(apiVersion)
		const openApi = (await (await fetch(`${app.appUrl}/api/v1/openapi.json`)).json()) as { info: { version: string } }
		expect(openApi.info.version).toBe(apiVersion)
	})

	test("edits the queue with its user's permissions, against the version it read", async () => {
		const admin = await createOrpcClient(app)
		const created = await admin.apiTokens.create({ name: 'e2e admin', grant: { readOnly: false, permissions: null, serverIds: null } })
		if (created.code !== 'ok') throw new Error(`token creation refused: ${created.code}`)
		adminToken = created.token

		const queue = await mcpCall(app, adminToken, 'layer_queue__get_queue', { serverId: app.serverId })
		const layer = queue.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const before = savedQueue(app).length

		const stale = await mcpCall(app, adminToken, 'layer_queue__add_items', {
			serverId: app.serverId,
			layerIds: [layer],
			expectedVersion: queue.body.version + 1,
		})
		expect(stale).toMatchObject({ isError: true, body: { code: 'err:stale-version' } })

		const added = await mcpCall(app, adminToken, 'layer_queue__add_items', {
			serverId: app.serverId,
			layerIds: [layer],
			expectedVersion: queue.body.version,
		})
		expect(added).toMatchObject({ isError: false, body: { code: 'ok', version: queue.body.version + 1 } })
		expect(savedQueue(app)).toHaveLength(before + 1)
	})

	test('lists every tool with an object input schema, and unwraps an input it wrapped', async () => {
		const tools = await mcpListTools(app, adminToken)
		const topLevelCombinators = tools.filter((t) => ['oneOf', 'anyOf', 'allOf'].some((key) => key in t.inputSchema)).map((t) => t.name)
		expect(topLevelCombinators).toEqual([])

		const startVote = tools.find((t) => t.name === 'vote__start_vote')!.inputSchema
		expect(Object.keys(startVote.properties ?? {})).toEqual(expect.arrayContaining(['kind', 'itemId', 'choices']))
		expect(startVote.required).toContain('kind')

		const cloneId = tools.find((t) => t.name === 'rotations__suggest_clone_id')!.inputSchema
		expect(cloneId.required).toEqual(['input'])
		const suggested = await mcpCall(app, adminToken, 'rotations__suggest_clone_id', { input: 'some-rotation' })
		expect(suggested).toMatchObject({ isError: false })
		expect(suggested.body).toEqual(expect.stringContaining('some-rotation'))
	})

	test('serves the queue over REST, refusing a write against a stale ETag', async () => {
		const path = `/servers/${app.serverId}/queue`
		const read = await restCall(app, adminToken, 'GET', path)
		expect(read.status).toBe(200)
		const etag = read.headers.get('etag')!
		expect((await restCall(app, adminToken, 'GET', path, { headers: { 'if-none-match': etag } })).status).toBe(304)

		const layer = read.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const added = await restCall(app, adminToken, 'POST', `${path}/items`, { body: { layerIds: [layer] }, headers: { 'if-match': etag } })
		expect(added.status).toBe(201)
		expect(added.headers.get('etag')).not.toBe(etag)

		const stale = await restCall(app, adminToken, 'POST', `${path}/items`, { body: { layerIds: [layer] }, headers: { 'if-match': etag } })
		expect(stale).toMatchObject({ status: 412, body: { code: 'err:stale-version' } })

		const itemId = (await restCall(app, adminToken, 'GET', path)).body.items.at(-1).itemId as string
		expect((await restCall(app, adminToken, 'DELETE', `${path}/items/${itemId}`)).status).toBe(204)

		const denied = await restCall(app, viewerToken, 'POST', `${path}/items`, { body: { layerIds: [layer] } })
		expect(denied).toMatchObject({ status: 403, body: { code: 'err:permission-denied' } })
		expect((await restCall(app, viewerToken, 'GET', `/servers/${app.serverId}/nope`)).status).toBe(404)
	})

	test('names layers by their text, unless REST asks for dense ids', async () => {
		// the queue writes above are recorded as app events, which name each layer
		const denseLayerId = /"layerId":\d/
		const textLayerId = /"layerId":"[^"]+:/

		const mcp = await mcpCall(app, adminToken, 'app_events__list', { limit: 50 })
		expect(mcp.isError).toBe(false)
		expect(JSON.stringify(mcp.body)).toMatch(textLayerId)
		expect(JSON.stringify(mcp.body)).not.toMatch(denseLayerId)

		const text = await restCall(app, adminToken, 'GET', '/app-events?limit=50')
		expect(JSON.stringify(text.body)).toMatch(textLayerId)
		expect(JSON.stringify(text.body)).not.toMatch(denseLayerId)

		const dense = await restCall(app, adminToken, 'GET', '/app-events?limit=50&layerIds=dense')
		expect(JSON.stringify(dense.body)).toMatch(denseLayerId)

		expect((await restCall(app, adminToken, 'GET', '/app-events?layerIds=nope')).status).toBe(400)
	})

	test('finds layers, judges the queue and describes what it returns', async () => {
		const queue = await mcpCall(app, adminToken, 'layer_queue__get_queue', { serverId: app.serverId })
		const layerText = queue.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const layerName = layerText.split(':')[0]

		const bare = await mcpCall(app, adminToken, 'layer_queries__get_layer_info', { layerId: layerName })
		expect(bare).toMatchObject({ isError: true, body: { code: 'err:unknown-layer', msg: expect.any(String) } })

		const maps = await mcpCall(app, adminToken, 'layer_queries__list_maps', { search: layerName.toLowerCase().replaceAll('_', ' ') })
		expect(maps.body.maps.flatMap((m: { layers: { layer: string }[] }) => m.layers.map((l) => l.layer))).toContain(layerName)

		const plain = await mcpCall(app, adminToken, 'layer_queries__query_layers', { filter: FB.eq('Gamemode', 'RAAS'), pageSize: 5 })
		expect(plain).toMatchObject({ isError: false, body: { code: 'ok' } })
		expect(plain.body.totalCount).toBeGreaterThan(0)
		expect(plain.body.layers[0]).not.toHaveProperty('repeats')
		const raas = plain.body.layers[0] as { layerId: string; Layer: string }
		expect(raas.layerId).toMatch(new RegExp(`^${raas.Layer}:`))

		// a seed layer breaks no repeat rule, so the queue is given a layer that can: twice, so the second repeats the first
		const queued = await mcpCall(app, adminToken, 'layer_queue__add_items', {
			serverId: app.serverId,
			layerIds: [raas.layerId, raas.layerId],
		})
		expect(queued).toMatchObject({ isError: false, body: { code: 'ok' } })

		const filter = FB.eq('Layer', raas.Layer)
		const judged = await mcpCall(app, adminToken, 'layer_queries__query_layers', { filter, serverId: app.serverId, pageSize: 5 })
		expect(judged.body.layers[0].repeats).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'Layer' })]))
		const fresh = await mcpCall(app, adminToken, 'layer_queries__query_layers', { filter, serverId: app.serverId, noRepeats: true })
		expect(fresh.body.totalCount).toBe(0)

		const values = await mcpCall(app, adminToken, 'layer_queries__list_column_values', { column: 'Map' })
		expect(values.body.values).toEqual(expect.arrayContaining([expect.objectContaining({ count: expect.any(Number) })]))
		const unknownColumn = await mcpCall(app, adminToken, 'layer_queries__list_column_values', { column: 'Nope' })
		expect(unknownColumn).toMatchObject({ isError: true, body: { code: 'err:unknown-column', msg: expect.any(String) } })

		const violations = await mcpCall(app, adminToken, 'layer_queue__get_violations', { serverId: app.serverId })
		expect(violations).toMatchObject({ isError: false, body: { code: 'ok', version: queued.body.version } })
		const repeated = violations.body.items.filter((i: { layerId: string }) => i.layerId === raas.layerId)
		expect(repeated.at(-1).repeats).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'Layer' })]))
		expect(repeated.at(-1).warnings.repeats).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'Layer' })]))

		const pool = await mcpCall(app, adminToken, 'layer_queue__get_pool_config', { serverId: app.serverId })
		expect(pool).toMatchObject({ isError: false, body: { code: 'ok', pool: expect.any(Object), filterNames: expect.any(Object) } })
		expect(pool.body.repeatRuleset.rules).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'Layer' })]))

		const settings = await mcpCall(app, adminToken, 'settings__server__get_settings', { serverId: app.serverId })
		expect(settings.body.queue.mainPool).toEqual(pool.body.pool)

		const rolePerms = await mcpCall(app, adminToken, 'rbac__get_role_permissions', { roles: ['historian'] })
		expect(rolePerms.body).toEqual([
			{ role: 'historian', permissions: expect.arrayContaining([expect.objectContaining({ type: 'history:query', negating: false })]) },
		])

		const types = await mcpCall(app, adminToken, 'list_types')
		expect(types.body.serverEvents).toContain('server-event:PLAYER_DIED')
		const described = await mcpCall(app, adminToken, 'describe_type', { name: 'server-event:PLAYER_DIED' })
		expect(Object.keys(described.body.schema.properties)).toEqual(expect.arrayContaining(['type', 'time']))
		expect(await mcpCall(app, adminToken, 'describe_type', { name: 'nope' })).toMatchObject({
			isError: true,
			body: { code: 'err:unknown-type' },
		})
	})

	test('reads the current match and its newest events', async () => {
		const status = await mcpCall(app, adminToken, 'squad_server__get_layers_status', { serverId: app.serverId })
		const current = status.body.data.currentMatch as { ordinal: number; historyEntryId: number }

		const events = await mcpCall(app, adminToken, 'match_history__get_match_events', { serverId: app.serverId, ordinal: current.ordinal })
		expect(events).toMatchObject({ isError: false, body: { code: 'ok' } })
		const missing = await mcpCall(app, adminToken, 'match_history__get_match_events', { serverId: app.serverId, ordinal: 99999 })
		expect(missing).toMatchObject({ isError: true, body: { code: 'err:match-not-found', msg: expect.any(String) } })

		const matches = await mcpCall(app, adminToken, 'history__query', { query: { type: 'matches', server: app.serverId }, format: 'wire' })
		expect(matches.body.rowsHtml).toEqual([])
		expect(matches.body.matches.find((m: { historyEntryId: number }) => m.historyEntryId === current.historyEntryId)).toMatchObject({
			status: 'in-progress',
			isCurrentMatch: true,
		})
		const players = await mcpCall(app, adminToken, 'history__query', { query: { type: 'players' }, format: 'wire' })
		expect(players).toMatchObject({ isError: false, body: { rowsHtml: [], rows: expect.any(Array) } })
		const backwards = await mcpCall(app, adminToken, 'history__query', { query: { type: 'matches', from: 2000, to: 1000 } })
		expect(backwards).toMatchObject({ isError: true, body: { code: 'err:invalid-range' } })

		const recent = await mcpCall(app, adminToken, 'squad_server__get_recent_events', { serverId: app.serverId, limit: 5 })
		expect(recent).toMatchObject({ isError: false, body: { code: 'ok', playerNames: expect.any(Object) } })
		expect(recent.body.events.length).toBeLessThanOrEqual(5)
		const since = await mcpCall(app, adminToken, 'squad_server__get_recent_events', {
			serverId: app.serverId,
			afterEventId: recent.body.lastEventId,
		})
		expect(since.body.events).toEqual([])
		// a tool answers once, so no tool is named for a stream
		expect((await mcpListTools(app, adminToken)).map((t) => t.name).filter((name) => name.includes('watch'))).toEqual([])
	})

	test('runs console commands over a text session, answering each while the input is still open', async () => {
		const session = restTextStream(app, adminToken, 'PUT', `/servers/${app.serverId}/console/session`)
		expect(await session.status).toBe(200)
		session.write('ShowCurrentMap\n')
		expect(await session.received(/Current level is/)).toMatch(/^> ShowCurrentMap\nCurrent level is /)
		session.write('ShowNextMap')
		session.end()
		expect(await session.finished).toMatch(/\n> ShowNextMap\nNext level is [^\n]+\n$/)

		const json = restTextStream(app, adminToken, 'POST', `/servers/${app.serverId}/console/session?format=json`)
		json.write('ShowCurrentMap\n')
		json.end()
		const lines = (await json.finished)
			.trim()
			.split('\n')
			.map((line) => JSON.parse(line))
		expect(lines).toEqual([
			{ type: 'response', command: 'ShowCurrentMap', ok: true, response: expect.stringMatching(/^Current level is /) },
		])

		const denied = restTextStream(app, viewerToken, 'PUT', `/servers/${app.serverId}/console/session`)
		denied.write('ShowCurrentMap\n')
		denied.end()
		expect(await denied.finished).toMatch(/^> ShowCurrentMap\n! err:permission-denied/)
		expect((await restCall(app, viewerToken, 'GET', `/servers/${app.serverId}/console/logs`)).status).toBe(403)
	})

	test('tails the log as bare lines', async () => {
		const tail = restTextStream(app, adminToken, 'GET', `/servers/${app.serverId}/console/logs`)
		expect(await tail.status).toBe(200)
		const first = (await tail.received(/\n/)).split('\n')[0]
		expect(first).toMatch(/^\[\d{4}\.\d{2}\.\d{2}-/)
		tail.close()
	})

	test('is refused once revoked', async ({ page }) => {
		await gotoReady(page, app.loginUrl(VIEWER))
		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: 'MCP/API Access' }).click()
		const dialog = page.getByRole('dialog', { name: 'MCP/API Access' })
		await dialog.getByRole('button', { name: 'Revoke' }).click()
		await dialog.getByRole('button', { name: 'Confirm Revoke' }).click()
		await expect(dialog.getByText('No clients yet.')).toBeVisible()

		expect(await mcpCall(app, viewerToken, 'whoami')).toMatchObject({ status: 401, body: { code: 'unauthorized:not-found' } })
		// another user's token is untouched by the revocation
		expect(await mcpCall(app, adminToken, 'whoami')).toMatchObject({ isError: false, body: { username: ADMIN_USER.username } })
	})
})

// A token's grant narrows what its user may do, and never widens it.
test.describe('a narrowed token', () => {
	let admin: TestOrpcClient

	test.beforeAll(async () => {
		admin = await createOrpcClient(app)
	})

	async function tokenWith(grant: { readOnly: boolean; permissions: string[] | null; serverIds: string[] | null }) {
		const created = await admin.apiTokens.create({ name: `e2e ${JSON.stringify(grant)}`.slice(0, 64), grant: grant as any })
		if (created.code !== 'ok') throw new Error(`token creation refused: ${created.code}`)
		return created.token
	}

	test('reads but writes nothing when read only', async () => {
		const token = await tokenWith({ readOnly: true, permissions: null, serverIds: null })
		const queue = await mcpCall(app, token, 'layer_queue__get_queue', { serverId: app.serverId })
		expect(queue).toMatchObject({ isError: false, body: { code: 'ok' } })
		const layer = queue.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const added = await mcpCall(app, token, 'layer_queue__add_items', { serverId: app.serverId, layerIds: [layer] })
		expect(added).toMatchObject({ isError: true, body: { code: 'err:read-only-token' } })
		expect((await restCall(app, token, 'POST', `/servers/${app.serverId}/queue/items`, { body: { layerIds: [layer] } })).status).toBe(403)
	})

	test('holds only the permissions it names', async () => {
		const token = await tokenWith({ readOnly: false, permissions: ['squad-server:view'], serverIds: null })
		const queue = await mcpCall(app, token, 'layer_queue__get_queue', { serverId: app.serverId })
		expect(queue).toMatchObject({ isError: false, body: { code: 'ok' } })
		const layer = queue.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const added = await mcpCall(app, token, 'layer_queue__add_items', { serverId: app.serverId, layerIds: [layer] })
		expect(added).toMatchObject({ isError: true, body: { code: 'err:permission-denied' } })
		expect(JSON.stringify(added.body.failures)).toContain('queue:write')
	})

	test('reaches only the servers it names', async () => {
		const elsewhere = await tokenWith({ readOnly: false, permissions: null, serverIds: ['some-other-server'] })
		const queue = await mcpCall(app, elsewhere, 'layer_queue__get_queue', { serverId: app.serverId })
		expect(queue).toMatchObject({ isError: true, body: { code: 'err:permission-denied' } })
		// a permission that acts on no server is not narrowed by the server list
		expect(await mcpCall(app, elsewhere, 'whoami')).toMatchObject({ isError: false, body: { username: ADMIN_USER.username } })

		const here = await tokenWith({ readOnly: false, permissions: null, serverIds: [app.serverId] })
		expect(await mcpCall(app, here, 'layer_queue__get_queue', { serverId: app.serverId })).toMatchObject({ isError: false })
	})
})

// An MCP client that supports OAuth connects without a token pasted into its config: it discovers SLM's
// authorization server from a 401, registers itself, and sends the user to the consent page.
test.describe('an OAuth client', () => {
	const REDIRECT = 'http://127.0.0.1:9/callback'
	const verifier = Crypto.randomBytes(32).toString('base64url')
	const challenge = Crypto.createHash('sha256').update(verifier).digest('base64url')
	let clientId: string
	let accessToken: string
	let refreshToken: string

	function authorizeUrl(state: string, scope?: string) {
		const params = new URLSearchParams({
			response_type: 'code',
			client_id: clientId,
			redirect_uri: REDIRECT,
			code_challenge: challenge,
			code_challenge_method: 'S256',
			state,
			resource: `${app.appUrl}/mcp`,
		})
		if (scope) params.set('scope', scope)
		return `${app.appUrl}/oauth/authorize?${params}`
	}

	async function token(body: Record<string, string>) {
		const res = await fetch(`${app.appUrl}/oauth/token`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams(body),
		})
		return { status: res.status, body: (await res.json()) as any }
	}

	// stands in for the client's own listener, and returns the query the consent page redirected to it with
	async function allowAndFollow(page: Page) {
		await page.getByRole('button', { name: 'Allow' }).click()
		await page.waitForURL(`${REDIRECT}**`)
		return new URL(page.url())
	}

	test('discovers the authorization server and registers', async () => {
		const challengeRes = await fetch(`${app.appUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
		expect(challengeRes.status).toBe(401)
		const metadataUrl = /resource_metadata="([^"]+)"/.exec(challengeRes.headers.get('www-authenticate') ?? '')?.[1]
		const resource = (await (await fetch(metadataUrl!)).json()) as any
		expect(resource.resource).toBe(`${app.appUrl}/mcp`)
		const server = (await (await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json()) as any
		expect(server.code_challenge_methods_supported).toEqual(['S256'])

		const refused = await fetch(server.registration_endpoint, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ client_name: 'e2e app', redirect_uris: ['http://evil.example/cb'] }),
		})
		expect(refused.status).toBe(400)
		const registered = await fetch(server.registration_endpoint, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ client_name: 'e2e app', redirect_uris: [REDIRECT] }),
		})
		expect(registered.status).toBe(201)
		clientId = ((await registered.json()) as any).client_id
	})

	test('returns a signed-out user to the consent page once they sign in', async ({ browser }) => {
		const context = await browser.newContext()
		const page = await context.newPage()
		await page.goto(authorizeUrl('signed-out'))
		await page.locator('#username').fill(ADMIN_USER.username)
		await page.locator('form[action="/login/no-auth"] button[type="submit"]').click()
		await expect(page.getByRole('heading', { name: 'Connect an app' })).toBeVisible()
		await expect(page).toHaveURL(/\/oauth\/authorize\?.*state=signed-out/)
		await context.close()
	})

	test('is granted what the user allows, after PKCE', async ({ page }) => {
		await page.route(`${REDIRECT}**`, (route) => route.fulfill({ status: 200, body: 'ok' }))
		await gotoReady(page, app.loginUrl(ADMIN_USER))
		await page.goto(authorizeUrl('first', 'slm:read'))
		await expect(page.getByText('e2e app wants to use SLM')).toBeVisible()
		await expect(page.getByRole('radio', { name: /Read only/ })).toBeChecked()
		const callback = await allowAndFollow(page)
		expect(callback.searchParams.get('state')).toBe('first')
		expect(callback.searchParams.get('iss')).toBe(app.appUrl)
		const code = callback.searchParams.get('code')!

		const wrongVerifier = await token({
			grant_type: 'authorization_code',
			code,
			client_id: clientId,
			redirect_uri: REDIRECT,
			code_verifier: Crypto.randomBytes(32).toString('base64url'),
		})
		expect(wrongVerifier).toMatchObject({ status: 400, body: { error: 'invalid_grant' } })

		// the failed attempt spent the code, so the client starts over
		await page.goto(authorizeUrl('second', 'slm:read'))
		const secondCode = (await allowAndFollow(page)).searchParams.get('code')!
		const issued = await token({
			grant_type: 'authorization_code',
			code: secondCode,
			client_id: clientId,
			redirect_uri: REDIRECT,
			code_verifier: verifier,
		})
		expect(issued).toMatchObject({ status: 200, body: { token_type: 'Bearer', scope: 'slm:read' } })
		accessToken = issued.body.access_token
		refreshToken = issued.body.refresh_token

		const queue = await mcpCall(app, accessToken, 'layer_queue__get_queue', { serverId: app.serverId })
		expect(queue).toMatchObject({ isError: false, body: { code: 'ok' } })
		const layer = queue.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const added = await mcpCall(app, accessToken, 'layer_queue__add_items', { serverId: app.serverId, layerIds: [layer] })
		expect(added).toMatchObject({ isError: true, body: { code: 'err:read-only-token' } })
	})

	test('trades a refresh token once for new tokens', async () => {
		const refreshed = await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId })
		expect(refreshed.status).toBe(200)
		expect(await mcpCall(app, accessToken, 'whoami')).toMatchObject({ status: 401 })
		expect(await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId })).toMatchObject({
			status: 400,
			body: { error: 'invalid_grant' },
		})
		accessToken = refreshed.body.access_token
		expect(await mcpCall(app, accessToken, 'whoami')).toMatchObject({ isError: false, body: { username: ADMIN_USER.username } })
	})

	test('has its access changed from MCP/API Access', async ({ page }) => {
		await gotoReady(page, app.loginUrl(ADMIN_USER))
		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: 'MCP/API Access' }).click()
		const dialog = page.getByRole('dialog', { name: 'MCP/API Access' })
		const apps = dialog.locator('li[data-client-kind="app"]')
		await expect(apps).toHaveCount(1)
		await expect(apps).toContainText('e2e app')
		await expect(apps).toContainText('Read only')
		await apps.getByRole('button', { name: 'Edit access' }).click()
		const editor = page.getByRole('dialog', { name: 'Edit access: e2e app' })
		await editor.getByRole('radio', { name: /Full access/ }).check()
		await editor.getByRole('button', { name: 'Save' }).click()
		await expect(apps).toContainText('Full access')

		const queue = await mcpCall(app, accessToken, 'layer_queue__get_queue', { serverId: app.serverId })
		const layer = queue.body.items.find((i: { type: string }) => i.type === 'layer').layer as string
		const added = await mcpCall(app, accessToken, 'layer_queue__add_items', { serverId: app.serverId, layerIds: [layer] })
		expect(added.body.code).not.toBe('err:read-only-token')
	})

	test('is disconnected from MCP/API Access', async ({ page }) => {
		await gotoReady(page, app.loginUrl(ADMIN_USER))
		await page.getByLabel('User menu').click()
		await page.getByRole('menuitem', { name: 'MCP/API Access' }).click()
		const dialog = page.getByRole('dialog', { name: 'MCP/API Access' })
		const apps = dialog.locator('li[data-client-kind="app"]')
		await expect(apps).toHaveCount(1)
		await apps.getByRole('button', { name: 'Revoke' }).click()
		await apps.getByRole('button', { name: 'Confirm Revoke' }).click()
		await expect(apps).toHaveCount(0)
		expect(await mcpCall(app, accessToken, 'whoami')).toMatchObject({ status: 401 })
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
