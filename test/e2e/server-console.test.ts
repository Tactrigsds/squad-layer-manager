import type { Page } from '@playwright/test'

import * as AR from '@/app-routes'
import { makePlayer } from '@/emulator'
import * as PA from '@/models/procedure-access.models'

import { restCall, restTextStream } from '../harness/api-clients'
import { createOrpcClient, firstYield } from '../harness/orpc-client'
import { expect, sharedAppTest } from './fixtures'

// The console is the one view that claims to show what actually crossed the wire rather than what the app
// concluded from it, so these drive real traffic through the emulator and assert it comes out the other end.
// Who may open it at all is a security boundary, asserted in rbac-access.test.ts.

type Held = HTMLElement & { heldRow?: Element; seenDistances?: number[] }

// the first row in view, held so its screen position can be read back after the content changes around it.
// That position, not scrollTop, is what a parked reader keeps: the console's buffer is capped, and a row dropped
// off the top moves scrollTop by exactly its height to leave the rows in view where they were.
function holdRow(el: Held) {
	const port = el.getBoundingClientRect()
	const row = [...el.querySelectorAll('li')].find((li) => li.getBoundingClientRect().bottom > port.top + 1)
	if (!row) throw new Error('no row in view')
	el.heldRow = row
	return Math.round(row.getBoundingClientRect().top)
}

function heldRowTop(el: Held) {
	return Math.round(el.heldRow!.getBoundingClientRect().top)
}

async function openConsole(page: Page) {
	await page.getByRole('button', { name: 'Server Actions' }).click()
	await page.getByRole('menuitem', { name: 'Server Console' }).click()
	const output = page.getByRole('tabpanel', { name: /console output$/ })
	await expect(output).toBeVisible({ timeout: 20_000 })
	return output
}

sharedAppTest.describe('server console', () => {
	sharedAppTest('shows the rcon commands and responses the app and the server actually exchange', async ({ page, app }) => {
		const output = await openConsole(page)
		await page.getByRole('checkbox', { name: 'Show SLM requests' }).click()

		// the app polls the server on a timer, so traffic arrives without the test provoking any. Both directions
		// are asserted: a console that only showed what we sent would hide half of every exchange.
		await expect(output.getByText(/^ListPlayers$/).first()).toBeVisible({ timeout: 30_000 })
		await expect(output.getByText(/Active Players/).first()).toBeVisible({ timeout: 30_000 })

		// direction is written from the game server's point of view: it receives our commands and sends replies
		await expect(output.getByText('rcon <-').first()).toBeVisible()
		await expect(output.getByText('rcon ->').first()).toBeVisible()

		// and it is the traffic this server really saw, not a plausible rendering of it
		expect(app.emu.rcon.commandLog.some((c) => c.body === 'ListPlayers')).toBe(true)
	})

	sharedAppTest('runs a command typed into the rcon tab and shows only its own exchange', async ({ page, app }) => {
		const output = await openConsole(page)
		const input = page.getByRole('textbox', { name: 'RCON command' })
		await input.fill('ListSquads')
		await input.press('Enter')

		await expect(output.getByText(/^ListSquads$/).first()).toBeVisible({ timeout: 30_000 })
		await expect(output.getByText(/Active Squads/).first()).toBeVisible()
		await expect(input).toHaveValue('')
		// SLM's own polls stay hidden, so the only command in view is the one typed here
		await expect(output.getByText('rcon <-')).toHaveCount(0)
		expect(app.emu.rcon.commandLog.some((c) => c.body === 'ListSquads')).toBe(true)

		// the arrow keys recall earlier commands like a shell, and come back down to the line being typed
		await input.fill('ShowNextMap')
		await input.press('Enter')
		await expect(input).toHaveValue('')
		await input.fill('List')
		await input.press('ArrowUp')
		await expect(input).toHaveValue('ShowNextMap')
		await input.press('ArrowUp')
		await expect(input).toHaveValue('ListSquads')
		await input.press('ArrowUp')
		await expect(input).toHaveValue('ListSquads')
		await input.press('ArrowDown')
		await expect(input).toHaveValue('ShowNextMap')
		await input.press('ArrowDown')
		await expect(input).toHaveValue('List')

		// a click on the output focuses the window around it, and the find key still reaches the console's own search
		await output
			.getByText(/^ListSquads$/)
			.first()
			.click()
		await page.keyboard.press('ControlOrMeta+f')
		await expect(page.getByRole('search', { name: 'Find in this panel' })).toBeVisible()
		await page.keyboard.press('Escape')

		// and the history outlives the window
		await page.reload()
		const reopened = page.getByRole('textbox', { name: 'RCON command' })
		if (!(await reopened.isVisible())) await openConsole(page)
		await reopened.press('ArrowUp')
		await expect(reopened).toHaveValue('ShowNextMap')
	})

	sharedAppTest('carries a player command through to its own channel', async ({ page, app }) => {
		const output = await openConsole(page)

		const talker = makePlayer({ name: ' e2e_talker', teamId: 1 })
		app.emu.world.connectPlayer(talker)
		await app.waitForRosterSync()
		app.emu.world.chat(talker, 'ChatAll', 'hello from the wire')

		// the server pushes chat over rcon as an event, which the rcon tab shows once asked to
		await page.getByRole('checkbox', { name: 'Show events' }).click()
		await expect(output.getByText(/hello from the wire/).first()).toBeVisible({ timeout: 30_000 })

		// and the player channel carries it too, attributed to whoever said it
		await page.getByRole('tab', { name: 'Player Commands' }).click()
		const commands = page.getByRole('tabpanel', { name: /Player Commands console output/ })
		await expect(commands.getByText('hello from the wire')).toBeVisible({ timeout: 30_000 })
		await expect(commands.getByText(/ChatAll.*e2e_talker/)).toBeVisible()
		// the filter is exclusive: rcon traffic does not leak into the player channel
		await expect(commands.getByText('rcon <-')).toHaveCount(0)
	})

	sharedAppTest('hides the repeated polls and the tick rate until asked not to', async ({ page }) => {
		await openConsole(page)

		// the filter is on by default and says how much it is withholding, so it never silently swallows anything
		const hideNoise = page.getByRole('checkbox', { name: 'Hide noise' })
		await page.getByRole('checkbox', { name: 'Show SLM requests' }).click()
		await expect(hideNoise).toBeChecked()
		await expect(page.getByText(/Hide noise\s*\(\d+\)/)).toBeVisible({ timeout: 30_000 })

		// The tick rate heartbeat is the clearest noise there is. Established first with the filter off, so that
		// asserting its absence afterwards means it was withheld rather than that no log line had arrived yet.
		await page.getByRole('tab', { name: 'Logs' }).click()
		const logs = page.getByRole('tabpanel', { name: /Logs console output/ })
		const tickRate = logs.getByText(/Server Tick Rate/)

		await hideNoise.click()
		await expect(hideNoise).not.toBeChecked()
		await expect(tickRate.first()).toBeVisible({ timeout: 30_000 })

		await hideNoise.click()
		await expect(hideNoise).toBeChecked()
		await expect(tickRate).toHaveCount(0)
	})

	sharedAppTest('pops out into its own browser window, which loads no layer data', async ({ page, app }) => {
		await openConsole(page)
		const requested: string[] = []
		page.context().once('page', (popup) => popup.on('request', (req) => requested.push(new URL(req.url()).pathname)))
		const [popup] = await Promise.all([
			page.waitForEvent('popup'),
			page.getByRole('button', { name: 'Open in a new browser window' }).click(),
		])
		await expect(page.getByRole('tabpanel', { name: /console output$/ })).toBeHidden()

		expect(new URL(popup.url()).pathname).toBe(AR.link('/servers/:id/console', app.serverId))
		await expect(popup.locator('html')).toHaveAttribute('data-app-ready')
		const output = popup.getByRole('tabpanel', { name: /console output$/ })
		const input = popup.getByRole('textbox', { name: 'RCON command' })
		await input.fill('ShowCurrentMap')
		await input.press('Enter')
		await expect(output.getByText(/^ShowCurrentMap$/).first()).toBeVisible({ timeout: 30_000 })
		await expect(input).toHaveValue('')
		// the popout is already a window of its own
		await expect(popup.getByRole('button', { name: 'Open in a new browser window' })).toHaveCount(0)
		// the listener saw the popup's own loads, so the absence below means something
		expect(requested.some((p) => p.startsWith('/assets/'))).toBe(true)
		expect(requested.filter((p) => p === AR.route('/layer-data.json') || p === AR.route('/layers.bin.gz'))).toEqual([])

		// a socket without layer data reaches the console, and nothing that could carry a layer id
		const noLayerData = await createOrpcClient(app, undefined, { layerDataHash: AR.NO_LAYER_DATA })
		await firstYield((signal) => noLayerData.serverConsole.watch({ serverId: app.serverId }, { signal }), { label: 'the console' })
		await expect(noLayerData.squadServer.listAdminListGroups()).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message: PA.NEEDS_LAYER_DATA,
		})
		await popup.close()
	})

	sharedAppTest('follows the tail until the reader scrolls away from it', async ({ page }) => {
		const output = await openConsole(page)
		const viewport = output.locator('[data-radix-scroll-area-viewport]')
		const distanceFromBottom = () => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
		const scrollHeight = () => viewport.evaluate((el) => el.scrollHeight)

		// the polls are what make the console outgrow its panel within the life of a test
		await page.getByRole('checkbox', { name: 'Show SLM requests' }).click()
		const hideNoise = page.getByRole('checkbox', { name: 'Hide noise' })
		await hideNoise.click()
		await expect.poll(scrollHeight, { timeout: 30_000 }).toBeGreaterThan(await viewport.evaluate((el) => el.clientHeight))
		await expect.poll(distanceFromBottom, { timeout: 30_000 }).toBeLessThan(16)

		// A full buffer drops rows off the top, so the content can shrink under a tailing reader and the browser clamps
		// them. The clamp's scroll event comes a frame later, and growth landing in between must not read as them
		// leaving. Driven by hand because the real sequence needs the buffer full and the timing lucky.
		await viewport.evaluate(async (el) => {
			const rows = [...el.querySelectorAll('li')].slice(0, 30)
			const list = rows[0].parentElement!
			for (const row of rows) row.style.display = 'none'
			await new Promise<void>((resolve) => {
				const observer = new ResizeObserver(() => {
					observer.disconnect()
					setTimeout(() => {
						for (const row of rows) row.style.display = ''
						list.style.paddingBottom = '4000px'
						resolve()
					})
				})
				observer.observe(list)
			})
			// the clamp's scroll event is dispatched on the next frame, and the pin after it on the one following
			for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve))
		})
		expect(await distanceFromBottom()).toBeLessThan(16)
		await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toBeHidden()
		await viewport.evaluate((el) => (el.querySelector('li')!.parentElement!.style.paddingBottom = ''))
		await expect.poll(distanceFromBottom).toBeLessThan(16)

		// The same clamp can also come between frames, from anything that forces layout: a click's hit test is one.
		// Rows drop off, the click on Hide noise forces the clamp and then adds rows, and the clamp's scroll event
		// arrives after both with no resize observer in between.
		await viewport.evaluate(async (el) => {
			const list = el.querySelector('ol')!
			const rows = [...list.children].slice(0, 30)
			const before = el.scrollTop
			for (const row of rows) row.remove()
			// where mutation observers run after a React commit
			await Promise.resolve()
			// reading the position forces the layout that clamps it
			if (el.scrollTop >= before) throw new Error('the rows dropped did not clamp the viewport')
			list.prepend(...rows)
			list.style.paddingBottom = '4000px'
			for (let i = 0; i < 3; i++) await new Promise((resolve) => requestAnimationFrame(resolve))
		})
		expect(await distanceFromBottom()).toBeLessThan(16)
		await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toBeHidden()
		await viewport.evaluate((el) => (el.querySelector('ol')!.style.paddingBottom = ''))

		// a deliberate scroll up hands the position back to the reader, and says how to give it up again
		await viewport.hover()
		await page.mouse.wheel(0, -600)
		const backToBottom = page.getByRole('button', { name: 'Scroll to bottom' })
		await expect(backToBottom).toBeVisible()
		const parked = await viewport.evaluate(holdRow)

		// traffic arriving while they read must not drag them back down
		const grown = await scrollHeight()
		await expect.poll(scrollHeight, { timeout: 30_000 }).toBeGreaterThan(grown)
		expect(Math.abs((await viewport.evaluate(heldRowTop)) - parked)).toBeLessThanOrEqual(1)

		await backToBottom.click()
		await expect.poll(distanceFromBottom, { timeout: 30_000 }).toBeLessThan(16)
		await expect(backToBottom).toBeHidden()

		// a find that carries the reader up to a match is the reader scrolling away too: the tail must not drag
		// them back down, and the find must not drag them back up to the match on every redraw of the feed
		await viewport.hover()
		await page.keyboard.press('ControlOrMeta+f')
		const findInput = page.getByRole('search', { name: 'Find in this panel' }).getByRole('textbox')
		await findInput.fill('ListPlayers')
		// the find has to have landed on a match before the position means anything; its counter is what says so
		await expect(page.getByText(/\d+ of \d+/)).toBeVisible()
		// both halves in one sample. The console grows the whole time, so a moment where the reader is away from
		// the bottom is not necessarily the moment the button is up: read separately, the first assertion can
		// pass on the gap between content arriving and the tail correcting for it, and the second then reads a
		// console that has since been pulled back down.
		await expect
			.poll(async () => ({ away: (await distanceFromBottom()) > 16, offersTheTail: await backToBottom.isVisible() }))
			.toEqual({ away: true, offersTheTail: true })
		// The failure this guards against is an oscillation, down to the tail and back up to the match a quarter second
		// later, so a single sample after the growth can land on the right number. Every position passed through is what
		// has to be checked, and the match sits near the top of a capped buffer, so the rows there cannot be held:
		// what must never happen is any scroll landing at the bottom.
		await viewport.evaluate((el: Held) => {
			el.seenDistances = []
			el.addEventListener('scroll', () => el.seenDistances!.push(el.scrollHeight - el.scrollTop - el.clientHeight))
		})
		const grownAgain = await scrollHeight()
		await expect.poll(scrollHeight, { timeout: 30_000 }).toBeGreaterThan(grownAgain)
		await page.waitForTimeout(500)
		const seen = await viewport.evaluate((el: Held) => el.seenDistances!)
		expect(seen.filter((distance) => distance <= 16)).toEqual([])

		await page.keyboard.press('Escape')
		await backToBottom.click()
		await expect.poll(distanceFromBottom, { timeout: 30_000 }).toBeLessThan(16)

		await hideNoise.click()
		await expect(hideNoise).toBeChecked()
	})

	sharedAppTest('copies a command with a temporary token that opens only this console', async ({ page, app }) => {
		await openConsole(page)
		await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
		await page.getByRole('button', { name: 'Use from a terminal' }).click()
		const help = page.getByRole('dialog', { name: 'Use the console from a terminal' })
		await help.getByRole('radio', { name: 'fish' }).click()
		const logs = help.getByRole('listitem').filter({ hasText: "Stream the server's log lines." })
		await logs.getByRole('button', { name: 'Copy with a temporary token' }).click()

		const readClipboard = () => page.evaluate(() => navigator.clipboard.readText())
		await expect.poll(readClipboard).toMatch(/^set -gx SLM_TOKEN slm_tmp_\S+; curl /)
		const copied = await readClipboard()
		expect(copied).toContain(`/api/v1/servers/${app.serverId}/console/logs`)
		const token = /SLM_TOKEN (slm_tmp_\S+);/.exec(copied)![1]

		const tail = restTextStream(app, token, 'GET', `/servers/${app.serverId}/console/logs`)
		expect(await tail.status).toBe(200)
		await tail.received(/\n/)
		tail.close()

		const session = restTextStream(app, token, 'PUT', `/servers/${app.serverId}/console/session`)
		session.write('ShowCurrentMap')
		session.end()
		expect(await session.finished).toMatch(/^> ShowCurrentMap\nCurrent level is /)

		expect((await restCall(app, token, 'GET', `/servers/${app.serverId}/queue`)).status).toBe(401)

		// the line that only sets the token hides it on screen, and copies it whole
		const setToken = help.getByRole('listitem').filter({ hasText: 'Set SLM_TOKEN' })
		await expect(setToken.locator('pre')).toHaveText('set -gx SLM_TOKEN slm_tmp_••••••••')
		await setToken.getByRole('button', { name: 'Copy' }).click()
		await expect.poll(readClipboard).toBe(`set -gx SLM_TOKEN ${token}`)
	})
})
