import { test as base, type TestInfo } from '@playwright/test'
import fs from 'node:fs'

import * as StateChecks from '@/lib/state-checks'
import * as FB from '@/models/filter-builders.models'

import { type AppFixture, createAppFixture, setCurrentTestLabel } from '../harness/app-fixture'
import { filter } from '../harness/arrange'
import { gotoReady } from '../harness/ready'

// Playwright fixture: one app instance + one emulated squad server per test file (worker-scoped),
// so a test can drive the real UI, act "in game" through the emulator, and assert against the UI,
// the emulator's received RCON commands, and the app's database.

// The shared app starts with an empty queue and generates one, so what its tests read out of the queue is
// whatever the draw returned, and an unconstrained draw is mostly mod layers. Those do not display as
// Map_Gamemode_vN: a mod layer carries its collection ('Umbara_RAAS_v3_GC') and a training layer collapses to
// the bare map name ('Umbara'), which also makes SLM's set-next disagree with the layer the server reports
// back and prepend it to the queue again. Every real pool is filtered; this is the shared app's.
export const SHARED_SERVER_TIME_ZONE = 'Pacific/Chatham'
const SHARED_POOL_FILTER = filter('shared-app-pool', 'Vanilla RAAS', FB.and([FB.eq('Gamemode', 'RAAS'), FB.eq('Collection', 'OWI')]))

export const test = base.extend<{ app: AppFixture; freshApp: AppFixture; labelTelemetry: void }, { workerApp: AppFixture }>({
	// turns on the client's state checks (src/lib/state-checks.ts) in every page of the test, and fails the test on a
	// check that found a wrong value
	context: async ({ context }, use) => {
		await context.addInitScript((global) => {
			;(globalThis as unknown as Record<string, unknown>)[global] = true
		}, StateChecks.STATE_CHECKS_GLOBAL)
		const failures: string[] = []
		context.on('console', (msg) => {
			if (msg.type() === 'error' && msg.text().startsWith(StateChecks.STALE_PREFIX)) failures.push(msg.text())
		})
		await use(context)
		if (failures.length > 0) throw new Error(`client state checks failed:\n${failures.join('\n')}`)
	},

	// so that every app built during a test -- including the ones test files build themselves -- exports its
	// telemetry under that test's name (see SLM_TEST_OTEL)
	labelTelemetry: [
		// eslint-disable-next-line no-empty-pattern -- playwright's fixture signature requires the deps arg
		async ({}, use, testInfo) => {
			setCurrentTestLabel(testInfo.titlePath.join(' > '))
			await use()
			setCurrentTestLabel(undefined)
		},
		{ auto: true },
	],

	workerApp: [
		// eslint-disable-next-line no-empty-pattern -- playwright's fixture signature requires the deps arg
		async ({}, use) => {
			const app = await createAppFixture({
				filters: [SHARED_POOL_FILTER],
				serverSettings: (settings) => {
					settings.queue.mainPool.constrainGeneration.push({ filterId: SHARED_POOL_FILTER.id, applyAs: 'regular' })
					// an offset neither the app process nor the browser has, so history's `tz=server` shows in times
					settings.timeZone = SHARED_SERVER_TIME_ZONE
				},
			})
			await use(app)
			await app.dispose()
		},
		{ scope: 'worker', timeout: 180_000 },
	],

	// Asking for this is what boots the shared app, so a file whose tests each build their own never pays for
	// one -- which is most of them, and every one of them used to boot a second app it never touched.
	app: async ({ workerApp }, use, testInfo) => {
		await use(workerApp)
		await attachAppLog(testInfo, workerApp)
	},

	// a private app + emulator for one test. Costs a boot (~10s), so reach for it only when the test
	// needs a starting state the shared app can't give it (its own seeded queue, settings, admins) or
	// when it would leave state the other tests would trip over.
	// eslint-disable-next-line no-empty-pattern -- playwright's fixture signature requires the deps arg
	freshApp: async ({}, use, testInfo) => {
		const app = await createAppFixture()
		testInfo.setTimeout(testInfo.timeout + 120_000)
		await use(app)
		await attachAppLog(testInfo, app)
		await app.dispose()
	},
})

// A failure whose cause is server side leaves nothing in the report: a playwright assertion timing out says
// only what it could not see, and the app's log lives in a temp dir the run throws away. The tail is the last
// few minutes of it, which on a shared app spans a handful of tests and on a fresh one is the whole thing.
const LOG_TAIL_LINES = 400

async function attachAppLog(testInfo: TestInfo, app: AppFixture) {
	if (testInfo.status === testInfo.expectedStatus) return
	if (!fs.existsSync(app.logFile)) return
	const tail = fs.readFileSync(app.logFile, 'utf8').split('\n').slice(-LOG_TAIL_LINES).join('\n')
	// written into the test's own output dir rather than attached as a body: ci uploads that directory, and
	// an inline attachment only ever reaches the html report, which it does not keep
	const out = testInfo.outputPath('app.log')
	fs.writeFileSync(out, tail)
	await testInfo.attach('app.log', { path: out, contentType: 'text/plain' })
}

// For the files whose tests all drive the shared app: every page starts on it, logged in as the seeded admin.
// A file opts in by importing this instead of `test`, rather than each test asking for `app`, because a test
// can read the page without naming `app` at all and would otherwise silently get a blank one.
export const sharedAppTest = test.extend({
	page: async ({ page, app }, use) => {
		await gotoReady(page, app.loginUrl())
		await use(page)
	},
})

export { expect } from '@playwright/test'
