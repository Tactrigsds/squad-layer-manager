import type { Page, WebSocketRoute } from '@playwright/test'
import * as fsp from 'node:fs/promises'

import * as FB from '@/models/filter-builders.models'
import * as LTag from '@/models/layer-tags.models'

import { type AppFixture, createAppFixture, type TestUser } from '../harness/app-fixture'
import { filter, LAYERS, layerText, queue, role, rotation } from '../harness/arrange'
import * as Dash from '../harness/dashboard'
import { savedQueue, savedRotation } from '../harness/inspect'
import { gotoReady } from '../harness/ready'
import { expect, test } from './fixtures'

// Two people working on the same queue, against one app. Edits are operations broadcast between
// clients and replayed against whatever state each one holds, so this is where an op that isn't
// commutative -- or a client that misses one -- shows up as two people looking at different queues.
// The annotations journey runs first: tags and notes ride the same op pipeline, notes carry an
// ownership rule, and what it saves is the queue the collaborative journey then edits. A rotation's items are
// edited with the same list editor and ops, so the rotation journeys share this app. Only the last of them touches the
// queue, replacing it with a rotation.

const META = { id: LTag.createTagId('meta'), label: 'meta', description: 'Competitive layer', color: '#3b82f6' }
const INFANTRY = { id: LTag.createTagId('inf'), label: 'inf', description: 'Infantry heavy', color: '#22c55e' }

// a second editor: allowed to edit the queue, but holding no queue:manage-all-notes
const WRITER: TestUser = { discordId: 900000000000000031n, username: 'test-writer' }
// and one the save flow says yes to unconditionally
const SECOND_USER: TestUser = { discordId: 900000000000000009n, username: 'test-editor', superUser: true }

const ADMIN_NOTE = 'watch the middle cap, see https://example.com/callouts'
// long enough to clamp on the row, so the card is the only place it reads in full
const WRITER_NOTE = 'disagree, the north route is the faster approach and the middle cap is a trap on this layer'

let app: AppFixture

test.beforeAll(async () => {
	app = await createAppFixture({
		layerQueue: queue(LAYERS.harjuRaas, LAYERS.sumariRaas, LAYERS.skorpoRaas),
		rotations: [
			rotation('weekend', 'Weekend Competitive', queue(LAYERS.gorodokRaas, LAYERS.narvaRaas), { description: 'Saturday night set' }),
			rotation('midweek', 'Midweek Casual', queue(LAYERS.sumariRaas)),
		],
		// an extra filter for the pickers' applied filters, which no pool references
		filters: [filter('narva-only', 'Narva Only', FB.eq('Map', 'Narva'))],
		users: [WRITER, SECOND_USER],
		globalSettings: (settings) => {
			settings.layerTags = [META, INFANTRY]
			// site:authorized is what lets the session exist at all; queue:write is what allows notes of
			// their own, and is deliberately not accompanied by queue:manage-all-notes
			settings.rbac.roles['queue-writer'] = role(['site:authorized', 'queue:write'], { users: [WRITER] })
		},
	})
})

test.afterAll(async () => {
	await app?.dispose()
})

test.describe('layer tags and notes', { tag: ['@firefox', '@webkit'] }, () => {
	test('tagging and annotating an item, and who is allowed to change a note', async ({ page, browser }) => {
		const second = await browser.newContext()
		const pageB = await second.newPage()
		try {
			await gotoReady(page, app.loginUrl())
			await expect(Dash.queueLabel(page, 'Queue (3)')).toBeVisible()

			const queuePanel = Dash.queueSection(page)
			const item = queuePanel.getByRole('listitem').filter({ hasText: layerText('Harju_RAAS_v1') })
			await page.getByRole('button', { name: 'Start Editing' }).click()

			// -------- tagging --------
			// the controls stay collapsed until the row is hovered, so every interaction with them hovers first
			for (const tag of [META, INFANTRY]) {
				await item.hover()
				await item.getByRole('button', { name: 'add tag' }).click()
				// a menu entry reads out as its label and description together
				await page.getByRole('menuitem', { name: `${tag.label} ${tag.description}` }).click()
			}
			await expect(item.getByText(META.label, { exact: true })).toBeVisible()
			await expect(item.getByText(INFANTRY.label, { exact: true })).toBeVisible()

			// tags come off one at a time, and taking one off leaves the other alone
			await item.hover()
			await item.getByRole('button', { name: `Remove ${INFANTRY.label}` }).click()
			await expect(item.getByText(INFANTRY.label, { exact: true })).toBeHidden()
			await expect(item.getByText(META.label, { exact: true })).toBeVisible()

			// -------- noting --------
			await item.hover()
			await item.getByRole('button', { name: 'add note' }).click()
			const noteDialog = page.getByRole('dialog', { name: 'Add note' })
			await noteDialog.getByRole('textbox').fill(ADMIN_NOTE)
			await noteDialog.getByRole('button', { name: 'Add' }).click()

			// notes read as "<author>: <text>", and the url in one is a real link
			await expect(item.getByText('test-admin:')).toBeVisible()
			await expect(item.getByRole('link', { name: 'https://example.com/callouts' })).toBeVisible()

			// -------- both survive the save --------
			// the seeded queue repeats the layer that is already playing, so the save asks for a second,
			// deliberate confirmation before it commits
			await page.getByRole('button', { name: /^(Save|Force Save)$/ }).click()
			await expect(page.getByText('Repeats Detected')).toBeVisible()
			await page.getByRole('button', { name: /^(Save Anyway|Force Save)$/ }).click()
			await app.waitFor(
				() => {
					const db = app.readDb()
					try {
						const row = db.prepare(`SELECT layerQueue FROM servers WHERE id = ?`).get(app.serverId) as { layerQueue: string }
						const list = JSON.parse(row.layerQueue).json as { tags?: string[]; notes?: { text: string }[] }[]
						const head = list[0]
						return head?.tags?.length === 1 && head.tags[0] === META.id && head.notes?.[0]?.text === ADMIN_NOTE
					} finally {
						db.close()
					}
				},
				{ label: 'the tag and note saved onto the head item' },
			)

			// -------- a second editor --------
			await pageB.goto(app.loginUrl(WRITER))
			await expect(Dash.queueLabel(pageB, 'Queue (3)')).toBeVisible({ timeout: 20_000 })
			const panelB = Dash.queueSection(pageB)
			const itemB = panelB.getByRole('listitem').filter({ hasText: layerText('Harju_RAAS_v1') })
			await expect(itemB.getByText(META.label, { exact: true })).toBeVisible()

			// the note is someone else's and they hold no manage-all grant, so it offers them nothing to press
			await pageB.getByRole('button', { name: 'Start Editing' }).click()
			const adminNoteCard = pageB.getByRole('group', { name: 'Note' }).filter({ hasText: ADMIN_NOTE })
			// the item re-renders into edit mode, which can swallow a hover landing mid-way; leaving and re-entering
			// is the only thing that opens the card again
			await expect(async () => {
				await pageB.mouse.move(0, 0)
				await itemB.getByText(ADMIN_NOTE).hover()
				await expect(adminNoteCard).toBeVisible({ timeout: 2_000 })
			}).toPass()
			await expect(adminNoteCard.getByRole('button', { name: 'Edit' })).toHaveCount(0)

			// their own note, though, is theirs to change
			await itemB.hover()
			await itemB.getByRole('button', { name: 'Add note' }).click()
			const noteDialogB = pageB.getByRole('dialog', { name: 'Add note' })
			await noteDialogB.getByRole('textbox').fill(WRITER_NOTE)
			// the submit chord clicks the dialog's Add button
			await noteDialogB.getByRole('textbox').press('ControlOrMeta+Enter')

			// both notes sit on the row, the newest first; their own carries the edit button
			const noteRow = itemB.getByText(WRITER_NOTE)
			await expect(noteRow).toBeVisible()
			await noteRow.hover()
			const ownNoteCard = pageB.getByRole('group', { name: 'Note' }).filter({ hasText: WRITER_NOTE })
			await expect(ownNoteCard.getByRole('button', { name: 'Edit' })).toBeVisible()

			// commit the writer's note, so their editing session ends cleanly rather than holding a draft
			// into the next test. The seeded repeat is still in the queue, so this save asks too.
			await pageB.getByRole('button', { name: /^(Save|Force Save)$/ }).click()
			await expect(pageB.getByText('Repeats Detected')).toBeVisible()
			await pageB.getByRole('button', { name: /^(Save Anyway|Force Save)$/ }).click()
			await app.waitFor(
				() => {
					const db = app.readDb()
					try {
						const row = db.prepare(`SELECT layerQueue FROM servers WHERE id = ?`).get(app.serverId) as { layerQueue: string }
						const list = JSON.parse(row.layerQueue).json as { notes?: { text: string }[] }[]
						return list[0]?.notes?.length === 2
					} finally {
						db.close()
					}
				},
				{ label: "the writer's note saved beside the admin's" },
			)
		} finally {
			await second.close()
		}
	})
})

// two tabs in one browser context ride a single SharedWorker query engine; a routing or second-init
// regression shows up as the second tab's queries hanging or erroring
test.describe('shared query engine', () => {
	test('a second tab in the same session gets a working layer table', async ({ page }) => {
		const pageB = await page.context().newPage()
		try {
			await gotoReady(page, app.loginUrl())
			await expect(Dash.queueLabel(page, /^Queue/)).toBeVisible()
			await pageB.goto(app.loginUrl())
			await expect(Dash.queueLabel(pageB, /^Queue/)).toBeVisible({ timeout: 25_000 })
			for (const p of [page, pageB]) {
				await p.getByRole('button', { name: 'Explore Layers' }).click()
				await expect(p.getByText(/[\d,]+ matched layers/)).toBeVisible({ timeout: 25_000 })
			}
		} finally {
			await pageB.close()
		}
	})
})

test.describe('one user in two tabs', () => {
	test('the presence panel lists the other tab only while it edits, and offers to stop its editing', async ({ page }) => {
		const pageB = await page.context().newPage()
		try {
			await gotoReady(page, app.loginUrl())
			await gotoReady(pageB, app.loginUrl())
			const avatars = Dash.queueSection(page).getByRole('img', { name: app.adminUser.username })
			const toast = page.getByText('Other sessions are editing')
			const discardWarning = page.getByText(/Unsaved edits are discarded/)
			// a tab is listed once it has been interacted with
			await Dash.queueLabel(page).click()
			await expect(avatars).toHaveCount(1, { timeout: 15_000 })

			await pageB.getByRole('button', { name: 'Start Editing' }).click()
			await expect(avatars).toHaveCount(2, { timeout: 15_000 })
			await expect(toast).toBeVisible()
			// B is the queue's only editor, so stopping it would discard the draft
			await expect(discardWarning).toBeVisible()

			// B is still on the queue after it finishes editing, so only the collapse hides it
			await pageB.getByRole('button', { name: 'Finish Editing' }).click()
			await expect(avatars).toHaveCount(1, { timeout: 15_000 })
			await expect(toast).toBeHidden()

			// with A editing too, the draft outlives B's session
			await page.getByRole('button', { name: 'Start Editing' }).click()
			await pageB.getByRole('button', { name: 'Start Editing' }).click()
			await expect(toast).toBeVisible({ timeout: 15_000 })
			await expect(discardWarning).toBeHidden()
			await page.getByRole('button', { name: 'Stop editing there' }).click()
			await expect(pageB.getByRole('button', { name: 'Start Editing' })).toBeVisible({ timeout: 15_000 })
			await expect(avatars).toHaveCount(1)
			await expect(toast).toBeHidden()
			await page.getByRole('button', { name: 'Finish Editing' }).click()
		} finally {
			await pageB.close()
		}
	})

	test("a tab opened while another tab's connection is down does not take over its editing session", async ({ page }) => {
		const dropped = await page.context().newPage()
		const opened = await page.context().newPage()
		try {
			// the dropped tab's reconnects are left unanswered, so the server holds its session as interrupted until it
			// gives up on it
			let server: WebSocketRoute | undefined
			await dropped.routeWebSocket(/\/orpc/, (ws) => {
				if (!server) server = ws.connectToServer()
			})
			await gotoReady(page, app.loginUrl())
			await gotoReady(dropped, app.loginUrl())
			const avatars = Dash.queueSection(page).getByRole('img', { name: app.adminUser.username })
			await Dash.queueLabel(page).click()
			await expect(avatars).toHaveCount(1, { timeout: 15_000 })

			await dropped.getByRole('button', { name: 'Start Editing' }).click()
			await expect(avatars).toHaveCount(2, { timeout: 15_000 })
			// any code but 1000 and 1001 is an unclean close
			await server!.close({ code: 4000 })

			await gotoReady(opened, app.loginUrl())
			await expect(opened.getByRole('button', { name: 'Start Editing' })).toBeVisible()
			await expect(avatars).toHaveCount(1, { timeout: 15_000 })
		} finally {
			await dropped.close()
			await opened.close()
		}
	})
})

test.describe('collaborative queue editing', () => {
	test("one editor sees the other's edits live, and the save commits both", async ({ page, browser }) => {
		const second = await browser.newContext()
		const pageB = await second.newPage()
		try {
			// A is the seeded admin, B is a second user, both on the same server's dashboard
			await page.goto(app.loginUrl())
			await pageB.goto(app.loginUrl(SECOND_USER))
			for (const p of [page, pageB]) {
				await expect(Dash.queueLabel(p, 'Queue (3)')).toBeVisible({ timeout: 25_000 })
			}

			const panelA = Dash.queueSection(page)
			const panelB = Dash.queueSection(pageB)

			await page.getByRole('button', { name: 'Start Editing' }).click()
			await pageB.getByRole('button', { name: 'Start Editing' }).click()

			// A deletes the head; B is looking at the same session, so B sees it go
			await panelA
				.getByRole('listitem')
				.filter({ hasText: layerText('Harju_RAAS_v1') })
				.getByRole('button', { name: 'Delete' })
				.click()
			await expect(panelB.getByText('Harju_RAAS_v1')).toBeHidden({ timeout: 15_000 })

			// and B's own edit lands on top of A's, in both clients
			await panelB
				.getByRole('listitem')
				.filter({ hasText: layerText('Skorpo_RAAS_v1') })
				.getByRole('button', { name: 'Delete' })
				.click()
			await expect(panelA.getByText('Skorpo_RAAS_v1')).toBeHidden({ timeout: 15_000 })
			await expect(panelA.getByRole('listitem')).toHaveCount(1)

			// -------- undo and redo --------
			// the delete button went with its row, so nothing has focus, and the key goes to the queue A last pressed in.
			// Undo reverts only A's own edit: B's delete stays
			await page.keyboard.press('Control+z')
			for (const panel of [panelA, panelB]) {
				await expect(panel.getByRole('listitem').first()).toContainText('Harju_RAAS_v1', { timeout: 15_000 })
				await expect(panel.getByRole('listitem')).toHaveCount(2)
			}
			await page.keyboard.press('Control+y')
			await expect(panelB.getByText('Harju_RAAS_v1')).toBeHidden({ timeout: 15_000 })

			await panelB.getByRole('button', { name: 'Undo' }).click()
			await expect(panelA.getByText('Skorpo_RAAS_v1')).toBeVisible({ timeout: 15_000 })
			// a row's menu opens no keybinding scope of its own, so a key pressed in it reaches the queue it opened from
			await panelB.getByText(layerText('Sumari_RAAS_v1')).first().click({ button: 'right' })
			await expect(pageB.getByRole('menu')).toBeVisible()
			await pageB.keyboard.press('Control+Shift+z')
			await expect(panelA.getByText('Skorpo_RAAS_v1')).toBeHidden({ timeout: 15_000 })
			await pageB.keyboard.press('Escape')
			await expect(pageB.getByRole('menu')).toBeHidden()
			await expect(panelA.getByRole('listitem')).toHaveCount(1)

			// A leaves the session; B, now the only editor, saves what the two of them built
			await page.getByRole('button', { name: 'Finish Editing' }).click()
			await pageB.getByRole('button', { name: 'Save', exact: true }).click()

			// what was saved is what both of them were looking at
			await app.waitFor(
				() => {
					const list = savedQueue(app)
					return list.length === 1 && list[0].layerId === LAYERS.sumariRaas
				},
				{ label: 'the queue both editors were looking at' },
			)

			const setNext = await app.emu.expectCommand(/^AdminSetNextLayer /, { timeoutMs: 20_000 })
			expect(setNext.body).toContain('Sumari_RAAS_v1')
		} finally {
			await second.close()
		}
	})
})

// a page on the app, once the login has landed
async function openPath(p: Page, path: string) {
	await p.goto(new URL(path, p.url()).href)
}

test.describe('collaborative rotation editing', () => {
	test("one editor sees the other's rotation edits live, and the save writes them", async ({ page, browser }) => {
		const second = await browser.newContext()
		const pageB = await second.newPage()
		try {
			await page.goto(app.loginUrl())
			await pageB.goto(app.loginUrl(SECOND_USER))
			for (const p of [page, pageB]) {
				await expect(p.getByRole('link', { name: 'Rotations' })).toBeVisible({ timeout: 25_000 })
				await openPath(p, '/rotations/weekend')
				await expect(p.getByRole('heading', { name: 'Layers (2)' })).toBeVisible({ timeout: 15_000 })
			}

			await page.getByRole('button', { name: 'Start Editing' }).click()
			await expect(pageB.getByRole('status', { name: 'Editing status' })).not.toContainText('Nobody is editing')

			// B reads the draft as text, which follows edits made in A's builder
			await pageB.getByRole('button', { name: 'Text', exact: true }).click()
			const textB = pageB.getByRole('textbox', { name: 'Layers as Plain text' })
			await expect(textB).toContainText('Narva_RAAS_v1')

			// A deletes an item from the draft; B is watching the same draft, so B sees it go
			const listA = page.getByRole('region', { name: /Layers/ })
			await listA
				.getByRole('listitem')
				.filter({ hasText: layerText('Narva_RAAS_v1') })
				.getByRole('button', { name: 'Delete' })
				.click()
			await expect(pageB.getByRole('heading', { name: 'Layers (1)' })).toBeVisible({ timeout: 15_000 })
			await expect(textB).not.toContainText('Narva_RAAS_v1')
			await expect(textB).toContainText('Gorodok_RAAS_v1')
			// nothing is written until the draft is saved
			expect(savedRotation(app, 'weekend')?.items).toHaveLength(2)
			await pageB.getByRole('button', { name: 'Builder', exact: true }).click()

			// A is the only editor, so the button saves
			await page.getByRole('button', { name: 'Save', exact: true }).click()
			await app.waitFor(() => savedRotation(app, 'weekend')?.items.length === 1 || null, { label: 'the rotation lost its second item' })
			expect(savedRotation(app, 'weekend')!.items[0].layerId).toBe(LAYERS.gorodokRaas)
			await expect(pageB.getByRole('status', { name: 'Editing status' })).toContainText('Nobody is editing')
		} finally {
			await second.close()
		}
	})

	test('finding, cloning, archiving and deleting a rotation from the rotations page', async ({ page, browser }) => {
		await gotoReady(page, app.loginUrl())
		await expect(page.getByRole('link', { name: 'Rotations' })).toBeVisible()
		await openPath(page, '/rotations')
		await expect(page.getByRole('link', { name: 'Weekend Competitive' })).toBeVisible({ timeout: 15_000 })

		// a search matches the description too, lists matches as rows, says what matched, and is kept in the url
		await page.getByRole('textbox', { name: 'Search rotations' }).fill('saturday')
		await expect(page).toHaveURL(/[?&]q=saturday/)
		await expect(page.getByText('Match')).toBeVisible()
		await expect(page.getByRole('link', { name: 'Midweek Casual' })).toBeHidden()
		await page.getByRole('textbox', { name: 'Search rotations' }).fill('')
		await expect(page).not.toHaveURL(/[?&]q=/)

		// clone opens the copy, under the default id
		await page
			.getByRole('listitem')
			.filter({ has: page.getByRole('link', { name: 'Weekend Competitive' }) })
			.getByRole('button', { name: 'Clone' })
			.click()
		const cloneDialog = page.getByRole('dialog', { name: 'Clone Rotation' })
		await expect(cloneDialog.getByLabel('ID')).toHaveValue('weekend-copy')
		await cloneDialog.getByRole('button', { name: 'Clone and Open' }).click()
		await expect(page).toHaveURL(/\/rotations\/weekend-copy/)
		await app.waitFor(() => savedRotation(app, 'weekend-copy') ?? null, { label: 'the copy was written' })
		expect(savedRotation(app, 'weekend-copy')!.items).toHaveLength(1)

		// New Rotation opens a page whose details dialog can be closed to edit the layers, which nobody else sees, and
		// creates the rotation with both
		await openPath(page, '/rotations')
		await page.getByRole('link', { name: 'New Rotation' }).click()
		await expect(page).toHaveURL(/\/rotations\/new$/)
		const newDialog = page.getByRole('dialog', { name: 'New Rotation' })
		await newDialog.getByLabel('Name').fill('Weekend Again')
		await expect(newDialog.getByLabel('ID')).toHaveValue('weekend-again')
		await newDialog.getByRole('button', { name: 'Apply' }).click()
		await expect(newDialog).toBeHidden()
		await expect(page.getByRole('heading', { name: 'Weekend Again' })).toBeVisible()

		await page.getByRole('button', { name: 'Text', exact: true }).click()
		const newText = page.getByRole('textbox', { name: /Layers as plain text/i })
		await expect(newText).toBeEditable()
		await newText.click()
		await page.keyboard.insertText('Gorodok_RAAS_v1 USA+CombinedArms RGF+CombinedArms')
		await expect(page.getByRole('heading', { name: 'Layers (1)' })).toBeVisible({ timeout: 15_000 })

		await page.getByRole('button', { name: 'Create', exact: true }).click()
		await expect(page).toHaveURL(/\/rotations\/weekend-again$/)
		await app.waitFor(() => savedRotation(app, 'weekend-again') ?? null, { label: 'the new rotation was written' })
		expect(savedRotation(app, 'weekend-again')!.items).toHaveLength(1)
		expect(savedRotation(app, 'weekend-again')!.items[0].layerId).toBe(LAYERS.gorodokRaas)

		await openPath(page, '/rotations')
		const copyCard = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Weekend Competitive (copy)' }) })

		// a rotation is tagged from its menus, with a new tag or an existing one
		await copyCard.click({ button: 'right', position: { x: 300, y: 40 } })
		await page.getByRole('menuitem', { name: 'Tags' }).hover()
		await page.getByRole('menuitem', { name: 'New tag...' }).click()
		const tagDialog = page.getByRole('dialog', { name: 'New tag' })
		await tagDialog.getByLabel('Label').fill('Night Set')
		await tagDialog.getByRole('button', { name: 'Create' }).click()
		await expect(copyCard).toContainText('Night Set')
		await app.waitFor(() => savedRotation(app, 'weekend-copy')?.tags.length === 1 || null, { label: 'the copy was tagged' })
		await copyCard.getByRole('button', { name: 'More actions' }).click()
		await page.getByRole('menuitem', { name: 'Tags' }).hover()
		await page.getByRole('menuitem', { name: 'Night Set' }).click()
		await expect(copyCard).not.toContainText('Night Set')
		await app.waitFor(() => savedRotation(app, 'weekend-copy')?.tags.length === 0 || null, { label: 'the tag was taken off' })

		// an archived rotation is listed only when asked for
		await copyCard.getByRole('button', { name: 'More actions' }).click()
		await page.getByRole('menuitem', { name: 'Archive' }).click()
		await expect(copyCard).toBeHidden()
		await page.getByRole('checkbox', { name: /Show archived/ }).click()
		await expect(copyCard).toBeVisible()
		await expect(page).toHaveURL(/[?&]archived=true/)

		// another user has the copy open with unsaved edits, and the list open in a second tab
		const second = await browser.newContext()
		try {
			const editorTab = await second.newPage()
			await editorTab.goto(app.loginUrl(SECOND_USER))
			await expect(editorTab.getByRole('link', { name: 'Rotations' })).toBeVisible({ timeout: 25_000 })
			const indexTab = await second.newPage()
			await indexTab.goto(app.loginUrl(SECOND_USER))
			await openPath(indexTab, '/rotations')
			await expect(indexTab.getByRole('link', { name: 'Weekend Competitive' })).toBeVisible({ timeout: 15_000 })
			await openPath(editorTab, '/rotations/weekend-copy')
			await expect(editorTab.getByRole('heading', { name: 'Layers (1)' })).toBeVisible({ timeout: 15_000 })
			await editorTab.getByRole('button', { name: 'Clear layers' }).click()
			await expect(editorTab.getByRole('heading', { name: 'Layers (0)' })).toBeVisible()

			// deleting asks first
			await copyCard.getByRole('button', { name: 'More actions' }).click()
			await page.getByRole('menuitem', { name: 'Delete' }).click()
			await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click()
			await expect(copyCard).toBeHidden()
			await expect(page.getByText('Deleted Weekend Competitive (copy)')).toBeVisible()
			await app.waitFor(() => savedRotation(app, 'weekend-copy') === undefined || null, { label: 'the copy was deleted' })

			// the other user is sent back to the list past the unsaved edits, and both tabs say who deleted the copy
			await expect(editorTab).toHaveURL(/\/rotations\/?(\?|$)/)
			for (const tab of [editorTab, indexTab]) {
				await expect(tab.getByText(/deleted Weekend Competitive \(copy\)/)).toBeVisible()
			}
		} finally {
			await second.close()
		}
	})

	// replaces the queue, so it runs last
	test('adding a saved rotation to the queue in place of what was there', async ({ page }) => {
		await gotoReady(page, app.loginUrl())
		await expect(Dash.queueSection(page)).toBeVisible()
		await page.getByRole('button', { name: 'Start Editing' }).click()
		await page.getByRole('button', { name: 'Add Rotation' }).click()
		const dialog = page.getByRole('dialog', { name: 'Add Rotation' })
		await dialog.getByRole('button', { name: 'Saved Rotation' }).click()
		await dialog.getByRole('searchbox').fill('weekend')
		await dialog.getByRole('button', { name: /Weekend Competitive/ }).click()
		// the earlier journey saved the rotation down to its first layer
		await expect(dialog.getByRole('list', { name: 'Weekend Competitive' }).getByRole('listitem')).toHaveCount(1)
		await dialog.getByRole('button', { name: 'Replace', exact: true }).click()
		await dialog.getByRole('button', { name: 'Add 1 Item' }).click()
		await expect(dialog).toHaveCount(0)

		await expect(Dash.queueLabel(page, 'Queue (1)')).toBeVisible()
		const item = Dash.queueSection(page).getByRole('listitem').first()
		await expect(item).toContainText(layerText('Gorodok_RAAS_v1'))
		// every added item carries the rotation's tag, which renders as the rotation's name
		await expect(item).toContainText('Weekend Competitive')

		// after the earlier journeys, Gorodok's RGF breaks the faction repeat rule, so the save asks to be confirmed
		await page.getByRole('button', { name: 'Save', exact: true }).click()
		await expect(page.getByText('Repeats Detected')).toBeVisible()
		await page.getByRole('button', { name: 'Save Anyway' }).click()
		await app.waitFor(
			() => {
				const list = savedQueue(app)
				return (list.length === 1 && list[0].layerId === LAYERS.gorodokRaas) || null
			},
			{ label: 'the queue was replaced by the rotation' },
		)
		expect(savedQueue(app)[0].tags).toEqual([LTag.fromRotationTagId('weekend')])
	})

	test("downloading a rotation's layers, and editing them as YAML", async ({ page }) => {
		await gotoReady(page, app.loginUrl())
		await expect(page.getByRole('link', { name: 'Rotations' })).toBeVisible()
		await openPath(page, '/rotations/weekend')
		await expect(page.getByRole('heading', { name: 'Layers (1)' })).toBeVisible({ timeout: 15_000 })

		// the builder keeps Download in its menu, with a choice of format
		const downloading = page.waitForEvent('download')
		await page.getByRole('button', { name: 'Open, copy and download' }).click()
		await page.getByRole('menuitem', { name: /Download \.yaml/ }).click()
		const download = await downloading
		expect(download.suggestedFilename()).toBe('weekend.yaml')
		expect(await fsp.readFile(await download.path(), 'utf8')).toBe('- Gorodok_RAAS_v1 USA+CombinedArms RGF+CombinedArms\n')

		await page.getByRole('button', { name: 'YAML', exact: true }).click()
		const editor = page.getByRole('textbox', { name: 'Layers as YAML' })
		await expect(editor).toContainText('- Gorodok_RAAS_v1 USA+CombinedArms RGF+CombinedArms')
		// the text is writable before editing has started, and typing into it starts editing
		await expect(editor).toBeEditable()
		await editor.click()
		await page.keyboard.press('ControlOrMeta+a')
		await page.keyboard.insertText('- layer: Narva_RAAS_v1: USA: RGF')
		await expect(page.getByRole('button', { name: 'Start Editing' })).toBeHidden()
		const region = page.getByRole('region', { name: /Layers/ })
		const finish = page.getByRole('button', { name: /^(Save|Finish Editing)$/ })
		// broken YAML can be neither saved nor left for the builder
		await expect(region.getByRole('region', { name: /^Problems/ }).getByRole('listitem')).toContainText(['Line 1'])
		await expect(finish).toHaveAttribute('aria-disabled', 'true')
		await expect(region.getByRole('button', { name: 'Builder', exact: true })).toHaveAttribute('aria-disabled', 'true')
		await page.keyboard.press('ControlOrMeta+a')
		await page.keyboard.insertText(
			[
				'# opener',
				'- layer: Narva_RAAS_v1 USA+CombinedArms RGF+CombinedArms',
				'  tags: [meta, Rush Hour]',
				'- vote:',
				'    - Gorodok_RAAS_v1 USA+CombinedArms RGF+CombinedArms',
				'    - Skorpo_RAAS_v1 USA+CombinedArms RGF+CombinedArms',
			].join('\n'),
		)
		await expect(region.getByRole('status')).toHaveText('YAML: 2 items, 1 note')
		// an unknown tag holds the text back, and keeps the view from being switched and the draft from being saved
		await expect(region.getByRole('button', { name: 'Builder', exact: true })).toHaveAttribute('data-softdisabled', 'true')
		await expect(finish).toHaveAttribute('aria-disabled', 'true')
		await expect(page.getByRole('heading', { name: 'Layers (1)' })).toBeVisible()
		await page.getByRole('combobox', { name: 'What to do with Rush Hour' }).click()
		await page.getByRole('option', { name: 'Drop it' }).click()
		await expect(page.getByRole('heading', { name: 'Layers (2)' })).toBeVisible()

		await page.getByRole('button', { name: 'Save', exact: true }).click()
		await app.waitFor(() => savedRotation(app, 'weekend')?.items.length === 2 || null, { label: 'the edit was saved' })
		const [narva, vote] = savedRotation(app, 'weekend')!.items
		expect(narva.layerId).toBe(LAYERS.narvaRaas)
		expect(narva.tags).toEqual([META.id])
		expect(narva.notes?.map((note) => [note.text, note.author])).toEqual([['opener', undefined]])
		expect(vote.choices?.map((choice) => choice.layerId)).toEqual([LAYERS.gorodokRaas, LAYERS.skorpoRaas])

		// plain text writes the tags as a comment above the layer
		await page.getByRole('button', { name: 'Text', exact: true }).click()
		await expect(page.getByRole('textbox', { name: 'Layers as Plain text' })).toContainText(
			'# opener# TAGS: metaNarva_RAAS_v1 USA+CombinedArms RGF+CombinedArms',
		)

		// an opened file asks where its layers go
		const choosing = page.waitForEvent('filechooser')
		await page.getByRole('button', { name: 'Open File...' }).click()
		await (
			await choosing
		).setFiles({
			name: 'extra.cfg',
			mimeType: 'text/plain',
			buffer: Buffer.from('Skorpo_RAAS_v1 USA+CombinedArms RGF+CombinedArms\n'),
		})
		await page.getByRole('dialog', { name: 'Open extra.cfg' }).getByRole('button', { name: 'Add to start' }).click()
		await expect(page.getByRole('heading', { name: 'Layers (3)' })).toBeVisible()
		await expect(page.getByRole('textbox', { name: 'Layers as Plain text' })).toContainText(
			'Skorpo_RAAS_v1 USA+CombinedArms RGF+CombinedArms# opener',
		)

		// so does one dropped onto the text, which the text editor leaves alone
		const dropped = await page.evaluateHandle(() => {
			const transfer = new DataTransfer()
			transfer.items.add(new File(['- Gorodok_RAAS_v1 USA+CombinedArms RGF+CombinedArms\n'], 'one.yaml'))
			return transfer
		})
		const content = page.getByRole('textbox', { name: 'Layers as Plain text' })
		await content.dispatchEvent('dragenter', { dataTransfer: dropped })
		await content.dispatchEvent('dragover', { dataTransfer: dropped })
		await content.dispatchEvent('drop', { dataTransfer: dropped })
		await page.getByRole('dialog', { name: 'Open one.yaml' }).getByRole('button', { name: 'Replace' }).click()
		await expect(page.getByRole('heading', { name: 'Layers (1)' })).toBeVisible()
		await expect(page.getByRole('textbox', { name: 'Layers as YAML' })).toHaveText('- Gorodok_RAAS_v1 USA+CombinedArms RGF+CombinedArms')

		await page.getByRole('button', { name: 'Reset', exact: true }).click()
		await expect(page.getByRole('heading', { name: 'Layers (2)' })).toBeVisible()
	})

	// TODO(#750): SuperMod is out of the v10.7.0 layer data until it is updated
	test.skip('the layer pickers keep the collection and the applied filters from Explore Layers and across rotations', async ({ page }) => {
		await gotoReady(page, app.loginUrl())
		await expect(page.getByRole('link', { name: 'Rotations' })).toBeVisible()

		await page.getByRole('button', { name: 'Explore Layers' }).click()
		const explore = page.getByRole('dialog', { name: 'Layers' })
		await explore.getByRole('combobox', { name: 'Collection' }).click()
		await page.getByRole('option', { name: 'SuperMod', exact: true }).click()
		await explore.getByRole('button', { name: 'Edit extra filters' }).click()
		await page.getByRole('listbox').getByRole('option', { name: 'Narva Only' }).click()
		await page.keyboard.press('Escape')
		await explore.getByRole('checkbox', { name: 'Narva Only' }).click()
		await expect(explore.getByRole('checkbox', { name: 'Narva Only' })).toHaveAttribute('aria-checked', 'true')
		await page.keyboard.press('Escape')
		await expect(explore).toHaveCount(0)

		// in-app navigation throughout: the applied filters are shared in memory, so a page load would start them over
		await page.getByRole('link', { name: 'Rotations', exact: true }).click()
		await page.getByRole('link', { name: 'Weekend Competitive' }).click()
		await page.getByRole('button', { name: 'Add Layers' }).click()
		const weekendPicker = page.getByRole('dialog', { name: 'Add Layers' })
		await expect(weekendPicker.getByRole('combobox', { name: 'Collection' })).toHaveText('SuperMod')
		const weekendExtra = weekendPicker.getByRole('checkbox', { name: 'Narva Only' })
		await expect(weekendExtra).toHaveAttribute('aria-checked', 'true')
		await weekendExtra.click()
		await expect(weekendExtra).toHaveAttribute('aria-checked', 'false')
		await page.keyboard.press('Escape')
		await expect(weekendPicker).toHaveCount(0)

		await page.getByRole('link', { name: 'Rotations', exact: true }).click()
		await page.getByRole('link', { name: 'Midweek Casual' }).click()
		await page.getByRole('button', { name: 'Add Layers' }).click()
		const midweekPicker = page.getByRole('dialog', { name: 'Add Layers' })
		await expect(midweekPicker.getByRole('combobox', { name: 'Collection' })).toHaveText('SuperMod')
		await expect(midweekPicker.getByRole('checkbox', { name: 'Narva Only' })).toHaveAttribute('aria-checked', 'false')
		await page.keyboard.press('Escape')
		await expect(midweekPicker).toHaveCount(0)

		// Explore Layers stays set up while closed, and follows the change made in the rotation's picker
		await page.getByRole('button', { name: 'Explore Layers' }).click()
		await expect(explore.getByRole('checkbox', { name: 'Narva Only' })).toHaveAttribute('aria-checked', 'false')
	})

	test('a rotation tag can be made from the rotation editor and lands on the rotation', async ({ page }) => {
		await gotoReady(page, app.loginUrl())
		await expect(page.getByRole('link', { name: 'Rotations', exact: true })).toBeVisible()
		await openPath(page, '/rotations/midweek')
		await expect(page.getByRole('heading', { name: 'Layers (1)' })).toBeVisible({ timeout: 15_000 })

		// the tag made on the rotations page is offered beside a new one
		await page.getByRole('button', { name: 'Add tag' }).first().click()
		await expect(page.getByRole('menuitem', { name: 'Night Set' })).toBeVisible()
		await page.getByRole('menuitem', { name: 'New tag...' }).click()
		const dialog = page.getByRole('dialog', { name: 'New tag' })
		await expect(dialog).toContainText('group rotations on the Rotations page')
		await dialog.getByLabel('Label').fill('Casual Nights')
		await dialog.getByRole('button', { name: 'Create' }).click()
		await expect(dialog).toHaveCount(0)

		await expect(page.getByText('Casual Nights', { exact: true })).toBeVisible()
		await app.waitFor(() => savedRotation(app, 'midweek')?.tags.length === 1 || null, { label: 'the tag was put on the rotation' })
		expect(savedRotation(app, 'midweek')!.tags[0]).toMatch(/^Casual Nights:/)
	})

	test("a queue item's menu switches its tags and manages its notes", async ({ page }) => {
		await gotoReady(page, app.loginUrl())
		await expect(page.getByRole('link', { name: 'Rotations', exact: true })).toBeVisible()
		await openPath(page, '/rotations/weekend')
		await expect(page.getByRole('heading', { name: 'Layers (2)' })).toBeVisible({ timeout: 15_000 })
		await page.getByRole('button', { name: 'Start Editing' }).click()

		const list = page.getByRole('region', { name: /Layers/ })
		const narva = list
			.getByRole('listitem')
			.filter({ hasText: layerText('Narva_RAAS_v1') })
			.first()
		const openMenu = async () => {
			await narva.getByText(layerText('Narva_RAAS_v1')).first().click({ button: 'right' })
			await expect(page.getByRole('menuitem', { name: 'Clone' })).toBeVisible()
		}

		// the import gave Narva the meta tag, so the menu switches it off and back on
		await openMenu()
		await page.getByRole('menuitem', { name: 'Tags' }).hover()
		await page.getByRole('menuitem', { name: 'meta' }).click()
		await expect(narva.getByText('meta', { exact: true })).toHaveCount(0)
		await openMenu()
		await page.getByRole('menuitem', { name: 'Tags' }).hover()
		await page.getByRole('menuitem', { name: 'meta' }).click()
		await expect(narva.getByText('meta', { exact: true })).toBeVisible()

		await openMenu()
		await page.getByRole('menuitem', { name: 'Notes' }).hover()
		await page.getByRole('menuitem', { name: 'Add note...' }).click()
		const dialog = page.getByRole('dialog')
		await dialog.getByRole('textbox').fill('from the menu')
		await dialog.getByRole('button', { name: 'Add' }).click()
		await expect(narva).toContainText('from the menu')

		await openMenu()
		await page.getByRole('menuitem', { name: 'Notes' }).hover()
		await page.getByRole('menuitem', { name: 'from the menu' }).hover()
		// the note's own submenu, the last one open: the item menu has a Delete of its own
		await page.getByRole('menu').last().getByRole('menuitem', { name: 'Delete' }).click()
		await expect(narva).not.toContainText('from the menu')
	})
})
