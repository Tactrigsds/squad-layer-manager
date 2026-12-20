import { BUILTIN_PLUGINS, discoverSourcePlugins } from '$root/plugins/builtins.server.ts'
import * as Prom from '@/lib/promise-utils'
import { formatVersion } from '@/lib/versioning.ts'
import * as Catalogues from '@/messages/catalogues'
import * as AppEvents from '@/models/app-events.models'
import * as CS from '@/models/context-shared.models'
import * as AdminIncidents from '@/systems/admin-incidents.server'
import * as AdminList from '@/systems/adminlist.server'
import * as ApiTokens from '@/systems/api-tokens.server'
import * as AppEventsSys from '@/systems/app-events.server'
import * as Backups from '@/systems/backups.server'
import * as Battlemetrics from '@/systems/battlemetrics.server'
import * as Changelog from '@/systems/changelog.server'
import * as CleanupSys from '@/systems/cleanup.server'
import * as Cli from '@/systems/cli.server'
import * as Commands from '@/systems/commands.server'
import * as ConsoleTextApi from '@/systems/console-text-api.server'
import * as ControlSocket from '@/systems/control-socket.server'
import * as CoreRcon from '@/systems/core-rcon.server'
import * as Discord from '@/systems/discord.server'
import * as EventArchive from '@/systems/event-archive.server'
import * as ExposedApi from '@/systems/exposed-api.server'
import * as Fastify from '@/systems/fastify.server'
import * as FilterEdit from '@/systems/filter-edit.server'
import * as FilterEntity from '@/systems/filter-entity.server'
import * as HistoryLinks from '@/systems/history-links.server'
import * as History from '@/systems/history.server'
import * as Landing from '@/systems/landing.server'
import * as LayerData from '@/systems/layer-data.server'
import * as LayerEngine from '@/systems/layer-engine.server'
import * as LayerGeneration from '@/systems/layer-generation.server'
import * as LayerQueries from '@/systems/layer-queries.server'
import * as LayerQueue from '@/systems/layer-queue.server'
import * as MatchEventsCache from '@/systems/match-events-cache.server'
import * as MatchHistory from '@/systems/match-history.server'
import * as MatchLayers from '@/systems/match-layers.server'
import * as MatchTallies from '@/systems/match-tallies.server'
import * as Mcp from '@/systems/mcp.server'
import * as Metrics from '@/systems/metrics.server'
import * as OAuth from '@/systems/oauth.server'
import * as PersistedCache from '@/systems/persistedCache.server'
import * as PlayerDiscordRoles from '@/systems/player-discord-roles.server'
import * as PlayerGroups from '@/systems/player-groups.server'
import * as PluginsSys from '@/systems/plugins.server'
import * as ProcessMetrics from '@/systems/process-metrics.server'
import * as Rbac from '@/systems/rbac.server'
import * as RotationEdit from '@/systems/rotation-edit.server'
import * as Rotation from '@/systems/rotation.server'
import * as Sandbox from '@/systems/sandbox.server'
import * as SchedJobs from '@/systems/scheduled-jobs.server'
import * as Seed from '@/systems/seed.server'
import * as ServerAgent from '@/systems/server-agent.server'
import * as ServerConsole from '@/systems/server-console.server'
import * as Sessions from '@/systems/sessions.server'
import * as Settings from '@/systems/settings.server'
import * as SquadBrowser from '@/systems/squad-browser.server'
import * as SquadRcon from '@/systems/squad-rcon.server'
import * as SquadServerLifecycle from '@/systems/squad-server-lifecycle.server'
import * as Steam from '@/systems/steam.server'
import * as StoredLayerIds from '@/systems/stored-layer-ids.server'
import * as SwitchRequests from '@/systems/switch-requests.server'
import * as Teamswaps from '@/systems/teamswaps.server'
import * as Tutorials from '@/systems/tutorials.server'
import * as UserPresence from '@/systems/user-presence.server'
import * as Users from '@/systems/users.server'
import * as Vote from '@/systems/vote.server'
import * as WsSessionSys from '@/systems/ws-session.server'

import * as Config from './config.server.ts'
import * as DB from './db'
import * as EnvExample from './env-example.ts'
import * as Env from './env.ts'
import * as Instr from './instrumentation.ts'
import { ensureLoggerSetup, initModule } from './logger.ts'
import * as SecretBox from './secret-box.server.ts'

const envBuilder = Env.getEnvBuilder({ ...Env.groups.general })
const demoEnvBuilder = Env.getEnvBuilder({ ...Env.groups.demo })
let ENV!: ReturnType<typeof envBuilder>
let DEMO_ENV!: ReturnType<typeof demoEnvBuilder>
const module = initModule('main')

await Cli.ensureCliParsed()
Env.ensureEnvSetup()
ENV = envBuilder()
DEMO_ENV = demoEnvBuilder()
ensureLoggerSetup()
const log = module.getLogger()

await Instr.spanOp('main', { module }, async () => {
	// Use provided env file path if available
	log.info('-------- Starting SLM version %s --------', formatVersion(ENV.PUBLIC_GIT_BRANCH, ENV.PUBLIC_GIT_SHA))
	// before anything can fail on a missing var: a stale .env is the likeliest reason a dev boot doesn't get
	// any further than this, and the examples are what they'd reach for to fix it
	if (ENV.NODE_ENV === 'development') {
		const { changed } = EnvExample.write()
		if (changed.length > 0) log.info('regenerated %s from the env schema', changed.join(', '))
	}
	// supported, but an install gives up what the secrets file is for. Only worth saying where it is deployed:
	// a checkout keeps its credentials in .env by design.
	const secretsFromEnv = Env.getSecretsFromEnvironment()
	if (ENV.NODE_ENV === 'production' && secretsFromEnv.length > 0) {
		log.warn(
			'%s read from the environment rather than a secrets file, which is readable via `docker inspect`. See docs/guide/operations/secrets.md',
			secretsFromEnv.join(', '),
		)
	}
	for (const { key, note } of Env.deprecatedVarsSet()) log.warn('%s is %s', key, note)
	// validates SETTINGS_ENCRYPTION_KEY now (fail fast) rather than on the first settings write; in production a
	// missing key stops the boot here
	SecretBox.setup()
	CleanupSys.setup()
	// before anything resolves a locale: the landing pages and every player-facing warn negotiate against these
	Catalogues.register()
	// history results render on the server in the viewer's locale, which in development may be a pseudo-locale
	if (ENV.NODE_ENV === 'development') await Catalogues.registerPseudo()
	// layer components/factionunit configs are consumed synchronously all over the app (including
	// while parsing config), so they load before everything else
	await LayerData.setup()
	CoreRcon.setup()
	Commands.setup()
	LayerQueries.setup()
	LayerGeneration.setup()
	LayerQueue.setup()
	UserPresence.setup()
	MatchEventsCache.setup()
	MatchHistory.setup()
	ServerConsole.setup()
	SquadRcon.setup()
	SwitchRequests.setup()
	Teamswaps.setup()
	Users.setup()
	ApiTokens.setup()
	OAuth.setup()
	ExposedApi.setup()
	ConsoleTextApi.setup()
	Mcp.setup()
	Vote.setup()
	WsSessionSys.setup()
	// resolves the artifact pair and its etag. The artifact itself is not decompressed into wasm memory until
	// something queries it, which on a server with a non-empty saved queue may be never
	await LayerEngine.setup()
	await DB.setup()
	// starts its own background loop; nothing else depends on it, but it needs the db open
	Backups.setup()
	EventArchive.setup()
	History.setup()
	MatchTallies.setup()
	MatchLayers.setup()
	StoredLayerIds.setup()
	// before FilterEntity reads the filters table, and before Settings writes the global settings row it keys
	// "has this database ever been configured" off
	Seed.setup(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))
	FilterEntity.setup()
	// after FilterEntity, whose filter table it reads when provisioning a session
	FilterEdit.setup()
	Rotation.setup()
	RotationEdit.setup()
	PersistedCache.setup()
	await Battlemetrics.setup(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))
	SquadBrowser.setup()
	Steam.setup()
	Rbac.setup()
	void Sessions.setup()
	Settings.setup(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))
	// after Settings.setup so GLOBAL_SETTINGS.layerTable exists; also subscribes to settings changes to re-push
	Config.setup()
	FilterEntity.setupProblemIndex()
	await ServerAgent.setup()
	// detect (before this instance's SLM_APP_STARTED is persisted) whether we came up via a restart-slm command, so the
	// per-server "SLM started/restarted" admin warn (sent during SquadServerLifecycle.setup) can name who restarted it
	AppEventsSys.detectRestartAtBoot(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))
	// migration 0109's other half: sql cannot evaluate the extractors the index is built from
	AppEventsSys.backfillAppEventIndex(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))
	// migration 0149's other half, for the same reason
	AdminIncidents.setup(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))

	AdminList.setup()
	// both before SquadServerLifecycle.setup: it boots a managed server per registered server, and the seeded sandbox has to be
	// registered by then to get one
	Sandbox.setup()
	await Sandbox.seedServerIfEnabled(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))

	await Promise.all([SquadServerLifecycle.setup(), Discord.setup()])

	await Tutorials.setup(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))
	// before Config.pushPublicConfig, which carries the version it reads off the changelog
	Changelog.setup(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }))

	// after the managed servers are up, so the connects it fabricates are seen the way a real one's would be
	if (DEMO_ENV.DEMO) Sandbox.populateDemoWorlds()

	// after adminlist + settings + discord: rbac observes the admin list (whose fetch reads settings) and the discord gateway
	Rbac.wireInvalidationSources()

	// after Discord.setup, for the same reason: its first build reads the guild, and it observes the gateway
	PlayerDiscordRoles.setup()
	// after Settings, AdminList and PlayerDiscordRoles: it recomputes groups when any of them changes
	PlayerGroups.setup()
	// after Discord.setup, whose gateway it listens on
	HistoryLinks.setup()
	// the bot's intents are only known once it has logged in
	Config.pushPublicConfig()

	// after SquadServerLifecycle.setup, since its gauges read SquadServer.globalState
	Metrics.setup()
	ProcessMetrics.setup()
	// before Plugins.setup, which attaches the active plugins' jobs: a run interrupted by the last shutdown has to be
	// marked as such before anything can start it again
	SchedJobs.setup()
	// after the managed servers are up: enabled plugins attach their per-server instances here, and later
	// servers reach them through the hook in setupManagedServer
	await PluginsSys.setup(DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }), [
		...BUILTIN_PLUGINS,
		...(ENV.NODE_ENV === 'development' ? await discoverSourcePlugins() : []),
	])
	// after Plugins.setup and the managed servers: its commands reload plugins and warn every server's admins
	await ControlSocket.setup()
	AppEventsSys.persistAppEvent(
		DB.withDb({ ...CS.init(), signal: CleanupSys.shutdownSignal }),
		AppEvents.create<AppEvents.AppStarted>({
			type: 'SLM_APP_STARTED',
			actor: { type: 'system' },
			serverId: null,
			matchId: null,
			causeId: null,
			version: formatVersion(ENV.PUBLIC_GIT_BRANCH, ENV.PUBLIC_GIT_SHA),
		}),
	)
	await Landing.setup()
	const { serverClosed } = await Fastify.setup()
	if (ENV.NODE_ENV === 'development') {
		void import('./console.ts')
	}
	const closedMsg = await serverClosed
	log.info('server closed: %s', closedMsg)
	return 0
})()
	.catch((err) => {
		if (log) log.fatal(err)
		console.error(err)
		return 1
	})
	.then(async (status) => {
		log.warn('sleeping before exit: %s', status)
		// Prom.sleep so any latent logs and traces are flushed in time
		await Prom.sleep(1000)
		process.exit(status)
	})
