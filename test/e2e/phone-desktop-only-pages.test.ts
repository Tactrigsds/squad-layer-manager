import type { Page } from '@playwright/test'

import { gotoReady } from '../harness/ready'
import { expect, sharedAppTest as test } from './fixtures'

// On a touch phone only the server pages have a phone layout. In auto mode every other page shows a portal until the
// user continues past it; desktop mode shows every page in the desktop layout.

test.use({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true })

const PHONE_WIDTH = 390
const portal = (page: Page) => page.getByText('is only available on desktop')
const layoutWidth = (page: Page) => page.evaluate(() => window.innerWidth)

async function open(page: Page, path: string) {
	await gotoReady(page, new URL(path, page.url()).href)
}

test('auto mode: the portal shows once per page, and the server pages keep the phone layout', async ({ page }) => {
	await open(page, '/filters')
	await expect(portal(page)).toBeVisible()
	expect(await layoutWidth(page)).toBe(PHONE_WIDTH)

	await page.getByRole('button', { name: 'Continue to desktop page' }).click()
	await expect(portal(page)).toBeHidden()
	await expect.poll(() => layoutWidth(page)).toBeGreaterThan(PHONE_WIDTH)

	await open(page, '/commands')
	await expect(portal(page)).toBeVisible()
	expect(await layoutWidth(page)).toBe(PHONE_WIDTH)

	await page.getByRole('button', { name: 'Back to the server' }).click()
	await expect(page).toHaveURL(/\/servers/)
	await expect.poll(() => layoutWidth(page)).toBe(PHONE_WIDTH)

	await open(page, '/filters')
	await expect.poll(() => layoutWidth(page)).toBeGreaterThan(PHONE_WIDTH)
	await expect(portal(page)).toBeHidden()
})

test('desktop mode: every page shows the desktop layout with no portal', async ({ page }) => {
	await page.evaluate(() => localStorage.setItem('site-mode:v1', 'desktop'))
	for (const path of ['/commands', '/servers']) {
		await open(page, path)
		await expect.poll(() => layoutWidth(page)).toBeGreaterThan(PHONE_WIDTH)
		await expect(portal(page)).toBeHidden()
	}
})
