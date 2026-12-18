import * as childProcess from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { type AppFixture, createAppFixture } from '../harness/app-fixture'
import { LAYERS, queue } from '../harness/arrange'
import * as Inspect from '../harness/inspect'
import { createOrpcClient, firstYield, type TestOrpcClient } from '../harness/orpc-client'
import { generateQueueItem, rearrange } from '../harness/rearrange'

// Plugins taking over layer generation: who owns it under each setting, what the queue records about the plugin that
// generated an item, and the fallback to SLM's own generator. Two packaged plugins are installed, the hello fixture
// and a renamed copy of it, because ownership is only contested with two.

const REPO_ROOT = path.resolve(import.meta.dirname, '../..')

let app: AppFixture
let client: TestOrpcClient

// the packed fixture under another id, the way a second plugin would be installed
function packRenamed(fromDir: string, id: string, name: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), `slm-pkg-${id}-`))
	for (const file of fs.readdirSync(fromDir)) fs.copyFileSync(path.join(fromDir, file), path.join(dir, file))
	const patch = (file: string, from: string, to: string) => {
		const before = fs.readFileSync(path.join(dir, file), 'utf8')
		if (!before.includes(from)) throw new Error(`packed ${file} no longer contains ${JSON.stringify(from)}`)
		fs.writeFileSync(path.join(dir, file), before.replace(from, to))
	}
	patch('plugin.json', '"id": "hello"', `"id": "${id}"`)
	patch('plugin.json', '"name": "Hello"', `"name": "${name}"`)
	patch('plugin.mjs', 'id: "hello"', `id: "${id}"`)
	patch('plugin.mjs', 'name: "Hello"', `name: "${name}"`)
	return dir
}

type GeneratorMode = { mode: 'off' | 'pass-through' | 'throw' | 'hang' | 'invalid' } | { mode: 'fixed'; layerId: string }

async function setGenerator(pluginId: string, mode: GeneratorMode) {
	const res = (await client.plugins.rpcCall({ pluginId, path: ['setGenerator'], serverId: app.serverId, input: mode })) as {
		code: string
		data?: { type: string; pluginId?: string; reason?: string }
	}
	if (res.code !== 'ok') throw new Error(`setGenerator on ${pluginId} failed: ${res.code}`)
	return res.data!
}

async function generatorServerIds(pluginId: string) {
	const next = await firstYield((signal) => client.plugins.watchPlugins(undefined, { signal }), { label: 'the plugin list stream' })
	return (next.plugins as { id: string; layerGeneratorServerIds: string[] }[]).find((p) => p.id === pluginId)?.layerGeneratorServerIds
}

type FailedEvent = { pluginId: string; reason: string; detail?: string; queueItemId: string }

async function failureFor(queueItemId: string) {
	return await app.waitFor(
		() => Inspect.appEventData<FailedEvent>(app, 'SLM_LAYER_GENERATOR_FAILED').find((e) => e.queueItemId === queueItemId),
		{
			label: `the SLM_LAYER_GENERATOR_FAILED event for ${queueItemId}`,
		},
	)
}

beforeAll(async () => {
	const hello = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-pkg-hello-'))
	childProcess.execFileSync('pnpm', ['plugin:pack', 'test/fixtures/plugin-hello', hello], { cwd: REPO_ROOT, stdio: 'pipe' })
	app = await createAppFixture({
		installPlugins: [hello, packRenamed(hello, 'greeter', 'Greeter')],
		layerQueue: queue(LAYERS.gorodokRaas, LAYERS.sumariSeed),
	})
	client = await createOrpcClient(app)
	expect(await client.plugins.setEnabled({ pluginId: 'hello', enabled: true })).toMatchObject({ code: 'ok', status: 'active' })
}, 180_000)

afterAll(async () => {
	await app?.dispose()
})

describe('plugin layer generators', () => {
	it('generates with the only plugin that registered a generator', async () => {
		await rearrange(app, { pool: () => {} })
		expect(await setGenerator('hello', { mode: 'fixed', layerId: LAYERS.narvaRaas })).toEqual({ type: 'plugin', pluginId: 'hello' })
		expect(await generatorServerIds('hello')).toEqual([app.serverId])

		const item = await generateQueueItem(app)
		expect(item).toMatchObject({ layerId: LAYERS.narvaRaas, source: { type: 'generated', pluginId: 'hello' } })
	})

	it("builds on SLM's own generator, votes included", async () => {
		await rearrange(app, {
			pool: (pool) => {
				pool.generateVotes.enabled = true
			},
		})
		await setGenerator('hello', { mode: 'pass-through' })

		const item = await generateQueueItem(app)
		expect(item).toMatchObject({ type: 'vote-list-item', source: { type: 'generated', pluginId: 'hello' } })
		expect(item.choices!.length).toBeGreaterThanOrEqual(2)
	})

	for (const [mode, reason] of [
		['throw', 'error'],
		['invalid', 'invalid-result'],
		['hang', 'timeout'],
	] as const) {
		it(`generates with SLM's own generator when the plugin's ${mode === 'hang' ? 'times out' : mode === 'throw' ? 'throws' : 'returns an invalid result'}`, async () => {
			await rearrange(app, { pool: () => {} })
			await setGenerator('hello', { mode })

			const item = await generateQueueItem(app)
			expect(item.source).toEqual({ type: 'generated' })
			expect(await failureFor(item.itemId)).toMatchObject({ pluginId: 'hello', reason })
		})
	}

	it("generates with SLM's own generator while two plugins compete, until an admin chooses one", async () => {
		await rearrange(app, { pool: () => {} })
		await setGenerator('hello', { mode: 'fixed', layerId: LAYERS.narvaRaas })
		expect(await client.plugins.setEnabled({ pluginId: 'greeter', enabled: true })).toMatchObject({ code: 'ok', status: 'active' })
		expect(await setGenerator('greeter', { mode: 'fixed', layerId: LAYERS.skorpoRaas })).toEqual({ type: 'builtin', reason: 'contested' })

		const contested = await generateQueueItem(app)
		expect(contested.source).toEqual({ type: 'generated' })

		await rearrange(app, {
			pool: (pool) => {
				pool.generator = { type: 'plugin', pluginId: 'greeter' }
			},
		})
		const chosen = await generateQueueItem(app)
		expect(chosen).toMatchObject({ layerId: LAYERS.skorpoRaas, source: { type: 'generated', pluginId: 'greeter' } })
		// a failure is recorded only against a plugin the setting chose
		expect(Inspect.appEventData<FailedEvent>(app, 'SLM_LAYER_GENERATOR_FAILED').map((e) => e.queueItemId)).not.toContain(contested.itemId)
	})

	it("generates with SLM's own generator once the chosen plugin stops", async () => {
		expect(await client.plugins.setEnabled({ pluginId: 'greeter', enabled: false })).toMatchObject({ code: 'ok', status: 'inactive' })
		expect(await generatorServerIds('greeter')).toEqual([])

		const item = await generateQueueItem(app)
		expect(item.source).toEqual({ type: 'generated' })
		expect(await failureFor(item.itemId)).toMatchObject({ pluginId: 'greeter', reason: 'unavailable' })
	})
})
