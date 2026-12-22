import * as Rx from '@/lib/rxjs'
import * as DS from '@/models/docs-site.models'
import * as PLG from '@/models/plugins.models'
import * as EXP from '@/models/procedure-exposure.models'
import * as Project from '@/models/project.models'
import * as SETTINGS from '@/models/settings.models'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base.ts'
import * as Changelog from '@/systems/changelog.server'
import * as Discord from '@/systems/discord.server'
import * as LayerData from '@/systems/layer-data.server'
import * as LayerEngine from '@/systems/layer-engine.server'
import * as Settings from '@/systems/settings.server'

import * as Env from './env.ts'

// Delivers the public, deploy-time config to every connected client, assembled from env vars (env.ts) and the
// admin-tunable `layerTable` in global settings (settings.server.ts).

const envBuilder = Env.getEnvBuilder({
	...Env.groups.general,
	...Env.groups.squadcalc,
	DISCORD_ENABLED: Env.groups.discord.DISCORD_ENABLED,
	CACHE_LAYER_ARTIFACT: Env.groups.layers.CACHE_LAYER_ARTIFACT,
})
export let ENV!: ReturnType<typeof envBuilder>

// ============================== public, static config (never changes for the lifetime of the process) ==============================

// Where the product points when a deployment hasn't named somewhere of its own. A fork sets PUBLIC_REPO_URL /
// PUBLIC_ISSUES_URL / PUBLIC_DOCS_URL / PUBLIC_HELP_URL; everyone else gets upstream, which is better than no link at all.
export const DEFAULT_REPO_URL = Project.REPO_URL
const DEFAULT_ISSUES_URL = `${DEFAULT_REPO_URL}/issues`
const DEFAULT_HELP_URL = 'https://discord.gg/U2ywQy48H'

export type PublicConfig = {
	isProduction: boolean
	// the release this build is, from the changelog it ships (see models/changelog.models.ts)
	version: string
	PUBLIC_GIT_BRANCH: string
	PUBLIC_GIT_SHA: string
	PUBLIC_SQUADCALC_URL: string
	repoUrl: string
	issuesUrl: string
	// the docs site's root; the client picks the folder for this build (DS.docsUrlFor)
	docsRootUrl: string
	helpUrl: string
	layerTable: SETTINGS.GlobalSettings['layerTable']
	layerGeneration: SETTINGS.GlobalSettings['layerGeneration']
	layersVersion: string
	// content hash of the layer-data.json this deployment serves. A tab that loaded a different one is on another
	// layer pool than the server, which is version skew (see orpc.client.ts)
	layerDataHash: string
	// Whether it is worth the client storing the decompressed layer artifact in OPFS. It is ~235MB, and the write
	// costs more than fetching and inflating it put together, so it only pays for itself where a later page load
	// reads it back. e2e is the case where none ever does: playwright gives every test a fresh browser profile.
	cacheLayerArtifact: boolean
	// what this deployment is wired up to, so the client hides the affordances that would resolve to nothing
	integrations: { battlemetrics: boolean; discord: boolean; squadBrowser: boolean; steam: boolean }
	// whether the discord bot can read message content (see Discord.readsMessageContent); null until it has logged in
	discordMessageContent: boolean | null
}

export type PublicConfigForClient = PublicConfig & { wsClientId: string }

const publicConfig$ = new Rx.ReplaySubject<PublicConfig>(1)

export function pushPublicConfig() {
	publicConfig$.next({
		isProduction: ENV.NODE_ENV === 'production',
		version: Changelog.version,
		PUBLIC_GIT_BRANCH: ENV.PUBLIC_GIT_BRANCH,
		PUBLIC_GIT_SHA: ENV.PUBLIC_GIT_SHA,
		PUBLIC_SQUADCALC_URL: ENV.PUBLIC_SQUADCALC_URL,
		repoUrl: ENV.PUBLIC_REPO_URL ?? DEFAULT_REPO_URL,
		issuesUrl: ENV.PUBLIC_ISSUES_URL ?? DEFAULT_ISSUES_URL,
		docsRootUrl: `${ENV.PUBLIC_DOCS_URL ?? Project.DOCS_URL}/`,
		helpUrl: ENV.PUBLIC_HELP_URL ?? DEFAULT_HELP_URL,
		layerTable: Settings.GLOBAL_SETTINGS.layerTable,
		layerGeneration: Settings.GLOBAL_SETTINGS.layerGeneration,
		layersVersion: LayerEngine.layersVersion,
		layerDataHash: LayerData.hash,
		// a dev instance is reloaded against the same profile all day, so it wants the cache; only e2e does not
		cacheLayerArtifact: ENV.CACHE_LAYER_ARTIFACT ?? ENV.NODE_ENV !== 'test',
		integrations: {
			battlemetrics: SETTINGS.integrationEnabled(Settings.GLOBAL_SETTINGS.integrations.battlemetrics),
			discord: ENV.DISCORD_ENABLED,
			squadBrowser: SETTINGS.integrationEnabled(Settings.GLOBAL_SETTINGS.integrations.squadBrowser),
			steam: SETTINGS.integrationEnabled(Settings.GLOBAL_SETTINGS.integrations.steam),
		},
		discordMessageContent: Discord.readsMessageContent(),
	})
}

// called once from main.ts, after LayerEngine.setup() and Settings.setup() have resolved. Re-pushes whenever global
// settings change so `layerTable`/`layerGeneration` edits and the integration switches live-update every client
// without a restart.
export function setup() {
	ENV = envBuilder()
	pushPublicConfig()
	Settings.settings$.pipe(Rx.filter((e) => e.scope === 'global')).subscribe(() => pushPublicConfig())
}

const module = initModule('config')
const orpcBase = getOrpcBase(module)

const DOCS_INDEX_TTL_MS = 10 * 60_000
const DOCS_INDEX_TIMEOUT_MS = 2000
let docsIndexRead: { at: number; index: Promise<DS.VersionIndex | null> } | undefined

// The docs for the version this instance runs (DS.docsUrlFor). Only a release needs the docs site's version index, to
// tell whether it is still the newest. The index is read at most every ten minutes, and one read serves every caller
// waiting on it, so it is bounded by its own timeout and not by a caller's signal. While the index cannot be read, a
// release links to the site root.
export async function docsUrl(): Promise<string> {
	const root = `${ENV.PUBLIC_DOCS_URL ?? Project.DOCS_URL}/`
	if (Changelog.version.includes('+')) return DS.docsUrlFor(root, Changelog.version, null)
	const now = Date.now()
	if (!docsIndexRead || now - docsIndexRead.at > DOCS_INDEX_TTL_MS) {
		const index = fetch(`${root}versions.json`, { signal: AbortSignal.timeout(DOCS_INDEX_TIMEOUT_MS) })
			.then(async (res) => (res.ok ? ((await res.json()) as DS.VersionIndex) : null))
			.catch(() => null)
		docsIndexRead = { at: now, index }
	}
	return DS.docsUrlFor(root, Changelog.version, await docsIndexRead.index)
}

export function repoUrl() {
	return ENV.PUBLIC_REPO_URL ?? DEFAULT_REPO_URL
}

export const router = {
	getVersion: orpcBase.handler(async () => ({
		version: Changelog.version,
		apiVersion: EXP.formatApiVersion(),
		pluginApiVersion: PLG.formatApiVersion(),
		docsUrl: await docsUrl(),
		repoUrl: repoUrl(),
	})),

	watchConfig: orpcBase.meta({ logLevel: 'trace' }).handler(async function* ({ context: ctx, signal }) {
		yield* Rx.Ext.toAsyncGenerator(
			publicConfig$.pipe(
				Rx.map((base): PublicConfigForClient => ({ ...base, wsClientId: ctx.wsClientId })),
				Rx.Ext.withAbortSignal(signal!),
			),
		)
	}),
}
