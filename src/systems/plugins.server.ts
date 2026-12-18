import { type AnyRouter, createRouterClient, isProcedure, os as orpcOs } from '@orpc/server'
import { Mutex } from 'async-mutex'
import { eq } from 'drizzle-orm'
import { pathToFileURL } from 'node:url'

import * as Schema from '$root/drizzle/schema'
import * as Cleanup from '@/lib/cleanup'
import * as Obj from '@/lib/object-utils'
import type { OtelModule } from '@/lib/otel'
import * as Prom from '@/lib/promise-utils'
import * as Rx from '@/lib/rxjs'
import { z } from '@/lib/zod'
import * as AppEvents from '@/models/app-events.models'
import * as CMD from '@/models/command.models'
import * as CS from '@/models/context-shared.models'
import type * as FR from '@/models/filter-references.models'
import type * as LQ from '@/models/layer-queue.models'
import type * as MH from '@/models/match-history.models'
import type * as Msgs from '@/models/messages.models'
import * as ATTRS from '@/models/otel-attrs.models'
import * as PLG from '@/models/plugins.models'
import * as SJOB from '@/models/scheduled-jobs.models'
import * as SETTINGS from '@/models/settings.models'
import type * as SQS from '@/models/squad-server.models'
import type * as SM from '@/models/squad.models'
import type * as USR from '@/models/users.models'
import type * as V from '@/models/vote.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Instr from '@/server/instrumentation'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Sql from '@/server/sql'
import * as AppEventsSys from '@/systems/app-events.server'
import * as CleanupSys from '@/systems/cleanup.server'
import * as FilterEntity from '@/systems/filter-entity.server'
import * as LayerGeneration from '@/systems/layer-generation.server'
import * as ApiRegistry from '@/systems/plugin-api-registry.server'
import * as Pkgs from '@/systems/plugin-packages.server'
import * as Rbac from '@/systems/rbac.server'
import * as SchedJobs from '@/systems/scheduled-jobs.server'
import * as Settings from '@/systems/settings.server'
import * as SquadServer from '@/systems/squad-server.server'

// The plugin host: loads the installed plugins, runs their migrations, activates/deactivates them,
// holds their config, and dispatches their client RPC. A plugin is trusted in-process code;
// "sandboxing" here is about lifecycle (cleanup, abort) and namespacing (tables, permissions), not
// security -- a plugin can do anything the app can.
//
// Plugins arrive two ways. Builtins are registered statically from plugins/builtins.server.ts and live
// in the app bundle. Packaged plugins are directories under data/plugins (see
// plugin-packages.server.ts), loaded as standalone esm at runtime, which is what install-from-url
// and refresh act on. Both end up as the same Entry.

const module = initModule('plugins')
let log!: CS.Logger
const orpcBase = getOrpcBase(module)
const SQL = Sql.forModule(module)

namespace Q {
	export const pluginRows = SQL.def('pluginRows', SQL.params({}), SQL.select({ id: Schema.plugins.id }).from(Schema.plugins), {
		scans: ['plugins'],
	})
	const pluginIdP = SQL.params({ id: Schema.plugins.id })
	export const pluginRow = SQL.def('pluginRow', pluginIdP, SQL.select().from(Schema.plugins).where(eq(Schema.plugins.id, pluginIdP.id)))
	export const insertPluginRow = SQL.def('insertPluginRow', pluginIdP, SQL.insert(Schema.plugins).values({ id: pluginIdP.id }))
	const pluginStateP = SQL.params({
		id: Schema.plugins.id,
		enabled: Schema.plugins.enabled,
		config: Schema.plugins.config,
		commands: Schema.plugins.commands,
		comments: Schema.plugins.comments,
	})
	export const updatePluginRow = SQL.def(
		'updatePluginRow',
		pluginStateP,
		SQL.update(Schema.plugins)
			.set({
				enabled: pluginStateP.enabled,
				config: pluginStateP.config,
				commands: pluginStateP.commands,
				comments: pluginStateP.comments,
			})
			.where(eq(Schema.plugins.id, pluginStateP.id)),
	)
	export const disablePlugin = SQL.def(
		'disablePlugin',
		pluginIdP,
		SQL.update(Schema.plugins)
			.set({ enabled: SQL.lit(false) })
			.where(eq(Schema.plugins.id, pluginIdP.id)),
	)
}

// ---- ctx types (the P.Ctx / P.ServerCtx the plugin API exposes) ----

export type PluginRef<M extends PLG.Manifest<any> = PLG.Manifest> = { id: PLG.PluginId; manifest: M }

export type Ctx<M extends PLG.Manifest<any> = PLG.Manifest> = CS.Log &
	C.Db &
	CS.AbortSignal & {
		plugin: PluginRef<M>
		cleanup: Cleanup.Tasks
		// the plugin's telemetry scope, `plugin:<id>`. Hand it to spanOp/durableSub so the op is named
		// and traced under the plugin rather than under whatever module happens to be calling.
		module: OtelModule
	}

// The plugin-facing slice of a managed server: the domains the slm/* entries expose functions for.
// The runtime object is the full C.ManagedServer, so widening this later is additive; teamswaps,
// switch-requests and the match-events cache are deliberately not in the contract yet.
export type ServerCtx<M extends PLG.Manifest<any> = PLG.Manifest> = Ctx<M> & SQS.Ctx & MH.Ctx & LQ.Ctx & V.Ctx & SETTINGS.Ctx & Msgs.Ctx

export type ServerSetupFn = (ctx: ServerCtx<any>) => void

// A plugin's rpc procedure context: the per-server ctx plus the signed-in user who made the call.
export type RpcCtx<M extends PLG.Manifest<any> = PLG.Manifest> = ServerCtx<M> & USR.Ctx.Id

// A packaged plugin's migrations ride along with its server bundle; a builtin keeps them in their own
// module, reached through BuiltinPlugin.migrations.
export type ServerModule = {
	activate: (ctx: Ctx<any>) => void | Promise<void>
	migrations?: PLG.PluginMigration[]
	// the jobs the plugin schedules (see slm/plugin/schedule), read at activation so stored runs find their job on boot.
	// A function derives them from the config, and is called again whenever the config is saved.
	jobs?: JobsExport
}

type AnyJob = SJOB.Job<any, any, any>
export type JobsExport = AnyJob[] | ((cfg: any) => AnyJob[])

// how a builtin registers itself (plugins/builtins.server.ts)
export type BuiltinPlugin = {
	manifest: PLG.Manifest
	server: () => Promise<ServerModule>
	migrations?: () => Promise<{ migrations: PLG.PluginMigration[] }>
	hasClient: boolean
}

// a builtin or a package, normalized
type Entry = {
	manifest: PLG.Manifest
	server: () => Promise<ServerModule>
	migrations?: () => Promise<{ migrations: PLG.PluginMigration[] }>
	hasClient: boolean
	source: PLG.Source
	sourceUrl: string | null
	// asset urls the browser imports, hash-stamped; null for a builtin
	manifestEntry: string | null
	clientEntry: string | null
	clientStyles: string | null
	// the package this came from, for refresh and for noticing an upgraded bundle
	pkg: Pkgs.Package | null
}

// ---- runtime state ----

type Instance = {
	sctx: ServerCtx<any>
	cleanup: Cleanup.Tasks
	// which setup callbacks already ran for this instance, so the register-time sweep and the
	// server-boot hook can't double-run one
	ran: Set<ServerSetupFn>
}

type Runtime = {
	entry: Entry
	ref: PluginRef
	module: OtelModule
	log: CS.Logger
	enabled: boolean
	status: PLG.Status
	error: string | null
	// as stored: the encoded z.input shape
	configInput: Record<string, unknown>
	// decoded via the manifest schema; null while the stored config doesn't parse
	config: unknown
	cleanup: Cleanup.Tasks
	abort: AbortController | null
	serverSetups: ServerSetupFn[]
	instances: Map<string, Instance>
	// actions the plugin defines for itself, by declared name
	permissions: Map<string, PLG.PermissionInfo>
	// in-game commands the plugin contributes, by declared name
	commands: Map<string, PluginCommand>
	// admin overrides for those commands, by name. Kept while the plugin is stopped, like its config
	commandConfigs: CMD.PluginCommandConfigs
	// admin comments on the settings, keyed by dotted path into { config, commands }
	comments: SETTINGS.SettingsComments
	// the plugin's oRPC router, registered at activation. Procedures receive a ServerCtx.
	router: AnyRouter | null
	// the jobs the server module exports, by id, while the plugin is active
	jobs: Map<string, AnyJob>
	// the server module's jobs export, while the plugin is active, to derive jobs again from a new config
	jobsExport: JobsExport | null
}

const plugins = new Map<string, Runtime>()
// pulses a pluginId on any status/config change
export const update$ = new Rx.Subject<string>()
// serializes every enable/disable/activate transition, process-wide
const lifecycleMtx = new Mutex()

// The plugin's telemetry scope. Its logger carries the plugin's identity as well as the module name,
// so every record a plugin emits -- its own log calls and the op lines spanOp writes -- is attributable
// without the call site doing anything. Memoized for the same reason initModule memoizes: the otel
// bridge in server/logger.ts caches bindings keyed on the logger instance.
function pluginModule(entry: Entry): OtelModule {
	const base = initModule(PLG.moduleName(entry.manifest.id))
	let log: CS.Logger | undefined
	return Instr.createModule(
		base.name,
		() =>
			(log ??= base.getLogger().child({
				[ATTRS.Plugin.ID]: entry.manifest.id,
				[ATTRS.Plugin.VERSION]: entry.manifest.version,
				[ATTRS.Plugin.SOURCE]: entry.source,
			})),
	)
}

function requireRuntime(pluginId: string): Runtime {
	const rt = plugins.get(pluginId)
	if (!rt) throw new Error(`unknown plugin: ${pluginId}`)
	return rt
}

// ---- boot ----

// A package that would not load, kept so the settings page can say why instead of silently omitting
// it. plugin.json is enough to name it; what failed is the manifest module or the package itself.
type BrokenPackage = { manifest: PLG.PackageManifest; error: string; source: PLG.Source; sourceUrl: string | null }
const brokenPackages = new Map<string, BrokenPackage>()

export async function setup(ctx: C.Db, builtins: BuiltinPlugin[]) {
	log = module.getLogger()
	// before any package is imported: this is what makes `slm/*` resolve inside one
	ApiRegistry.setup()
	Pkgs.setup()

	// a Fields.filterId in a running plugin's config is a reference like a pool config is, so deleting that
	// filter is refused while it stands. Rebuilt whenever a plugin starts, stops or is reconfigured.
	FilterEntity.registerPluginFilterRefs(collectFilterRefs)
	update$.subscribe(() => FilterEntity.invalidateReferences())

	for (const builtin of builtins) {
		await ensureRuntime(ctx, {
			...builtin,
			source: 'builtin',
			sourceUrl: null,
			manifestEntry: null,
			clientEntry: null,
			clientStyles: null,
			pkg: null,
		})
	}
	await loadPackages(ctx)

	const known = new Set(plugins.keys())
	for (const row of DB.all(ctx, Q.pluginRows({}))) {
		if (!known.has(row.id)) {
			log.warn({ [ATTRS.Plugin.ID]: row.id }, 'plugin %s has a db row but is not installed; leaving its state alone', row.id)
		}
	}

	for (const rt of plugins.values()) {
		if (!rt.enabled) continue
		await lifecycleMtx.runExclusive(() => activateLocked(rt))
	}
	CleanupSys.register(async () => {
		for (const rt of plugins.values()) {
			if (rt.status === 'active') await lifecycleMtx.runExclusive(() => deactivateLocked(rt))
		}
	})
}

// Creates the runtime for an entry, seeding it from the plugin's row (inserting one the first time
// it is seen). Config survives an uninstall, so reinstalling a plugin keeps its settings.
async function ensureRuntime(ctx: C.Db, entry: Entry): Promise<Runtime> {
	const id = entry.manifest.id
	if (plugins.has(id)) throw new Error(`duplicate plugin id: ${id}`)
	let row = DB.get(ctx, Q.pluginRow({ id }))
	if (!row) {
		DB.run(ctx, Q.insertPluginRow({ id }))
		row = { id, enabled: false, config: {}, commands: {}, comments: {} }
	}
	const mod = pluginModule(entry)
	const commandConfigs = CMD.PluginCommandConfigsSchema.safeParse(row.commands ?? {})
	if (!commandConfigs.success) {
		mod.getLogger().warn(
			'stored command overrides do not parse; running every command as declared:\n%s',
			z.prettifyError(commandConfigs.error),
		)
	}
	const comments = SETTINGS.SettingsCommentsSchema.safeParse(row.comments ?? {})
	if (!comments.success) mod.getLogger().warn('stored setting comments do not parse; dropping them:\n%s', z.prettifyError(comments.error))
	const rt: Runtime = {
		entry,
		ref: { id, manifest: entry.manifest },
		module: mod,
		log: mod.getLogger(),
		enabled: row.enabled,
		status: 'inactive',
		error: null,
		configInput: row.config ?? {},
		config: null,
		cleanup: [],
		abort: null,
		serverSetups: [],
		jobs: new Map(),
		jobsExport: null,
		instances: new Map(),
		permissions: new Map(),
		commands: new Map(),
		commandConfigs: commandConfigs.success ? commandConfigs.data : {},
		comments: comments.success ? comments.data : {},
		router: null,
	}
	plugins.set(id, rt)
	return rt
}

// ---- packages ----

// Counts activations across all plugins, so each one loads its server bundle under a url nothing has
// used before.
let activationSeq = 0

// The bundle url carries its content hash, so an upgraded package is a different module. `activation`
// additionally makes every start a different module: esm caches by url, so without it a stop/start
// would re-run activate() against whatever the previous run left in module scope, and "restart"
// would not mean restart. Both leave the old graph resident -- node's module map has no eviction and
// V8 only drops the compilation cache under a GC it never runs on its own -- which is the price.
// Builtins cannot do this: their modules are in the app bundle, so their module scope is per-process.
function moduleUrl(filePath: string, assetId: string, activation?: number): string {
	const url = `${pathToFileURL(filePath).href}?v=${assetId}`
	return activation === undefined ? url : `${url}&a=${activation}`
}

function assetUrl(id: string, rel: string, assetId: string): string {
	return `/plugin-assets/${id}/${rel}?v=${assetId}`
}

async function entryFromPackage(pkg: Pkgs.Package): Promise<Entry> {
	const mod = (await import(moduleUrl(pkg.manifestPath, pkg.manifestAssetId))) as { default?: PLG.Manifest }
	const manifest = mod.default
	if (!manifest || typeof manifest !== 'object' || manifest.id !== pkg.id) {
		throw new Error(`${pkg.manifest.manifest} must default-export the manifest definePlugin() returned, with id '${pkg.id}'`)
	}
	return {
		manifest,
		server: async () => (await import(moduleUrl(pkg.serverPath, pkg.serverAssetId, ++activationSeq))) as ServerModule,
		hasClient: pkg.clientPath !== null,
		source: pkg.install ? 'url' : 'directory',
		sourceUrl: pkg.install?.sourceUrl ?? null,
		manifestEntry: assetUrl(pkg.id, pkg.manifest.manifest, pkg.manifestAssetId),
		clientEntry: pkg.clientPath ? assetUrl(pkg.id, pkg.manifest.client!, pkg.clientAssetId!) : null,
		clientStyles: pkg.stylesPath ? assetUrl(pkg.id, pkg.manifest.styles!, pkg.stylesAssetId!) : null,
		pkg,
	}
}

async function loadPackages(ctx: C.Db) {
	brokenPackages.clear()
	for (const pkg of Pkgs.scan()) {
		try {
			const loaded = plugins.get(pkg.id)
			// A builtin owns its id outright; a package cannot take it. A package already loaded under that id
			// is this same package, left in place by reloadPackages because nothing about it changed, which
			// is the common case for a reload.
			if (loaded && !loaded.entry.pkg) throw new Error(`a builtin plugin already uses the id '${pkg.id}'`)
			if (loaded) continue
			const overlapping = tablePrefixOverlap(pkg.id)
			if (overlapping) {
				throw new Error(
					`the id '${pkg.id}' shares a table prefix with the plugin '${overlapping}', so each could drop the other's tables`,
				)
			}
			await ensureRuntime(ctx, await entryFromPackage(pkg))
		} catch (err) {
			log.error(err, 'plugin package %s failed to load', pkg.id)
			brokenPackages.set(pkg.id, {
				manifest: pkg.manifest,
				error: err instanceof Error ? err.message : String(err),
				source: pkg.install ? 'url' : 'directory',
				sourceUrl: pkg.install?.sourceUrl ?? null,
			})
		}
	}
}

// A loaded plugin, or one whose settings and tables remain after an uninstall, whose table prefix nests with `id`'s
export function tablePrefixOverlap(id: PLG.PluginId): PLG.PluginId | undefined {
	const rows = DB.rawDriver().prepare(`SELECT id FROM plugins`).all() as { id: string }[]
	const known = new Set([...plugins.keys(), ...rows.map((r) => r.id)])
	return [...known].find((other) => PLG.tablePrefixesOverlap(id, other))
}

// Re-reads the plugins directory: picks up new directories, drops removed ones, and reloads a
// package whose bundles changed on disk. An affected plugin is stopped first and restarted after if
// it was enabled, since a reloaded package is a different module graph.
export async function reloadPackages(ctx: C.Db) {
	await lifecycleMtx.runExclusive(async () => {
		const found = new Map(Pkgs.scan().map((pkg) => [pkg.id, pkg]))
		for (const rt of [...plugins.values()]) {
			const old = rt.entry.pkg
			if (!old) continue
			const next = found.get(rt.ref.id)
			if (next && !changed(old, next)) continue
			await deactivateLocked(rt)
			plugins.delete(rt.ref.id)
		}
		await loadPackages(ctx)
		for (const rt of plugins.values()) {
			if (rt.enabled && rt.status === 'inactive') await activateLocked(rt)
		}
	})
	update$.next('*')
}

function changed(a: Pkgs.Package, b: Pkgs.Package): boolean {
	return (
		a.manifestAssetId !== b.manifestAssetId ||
		a.serverAssetId !== b.serverAssetId ||
		a.clientAssetId !== b.clientAssetId ||
		a.stylesAssetId !== b.stylesAssetId
	)
}

// ---- lifecycle ----

async function activateLocked(rt: Runtime) {
	if (rt.status === 'active' || rt.status === 'activating') return
	const id = rt.ref.id
	rt.status = 'activating'
	rt.error = null
	update$.next(id)
	try {
		if (!PLG.satisfiesApiVersion(rt.entry.manifest.apiVersion)) {
			throw new Error(`requires slm api ${rt.entry.manifest.apiVersion}, host provides ${PLG.formatApiVersion()}`)
		}
		const cfg = rt.entry.manifest.configSchema.safeParse(rt.configInput)
		if (!cfg.success) throw new Error(`invalid config:\n${z.prettifyError(cfg.error)}`)
		rt.config = cfg.data
		// the module body is inert (a plugin does its work in activate), so loading it first to reach a
		// package's migrations costs nothing
		const mod = await rt.entry.server()
		const migrations = rt.entry.migrations ? (await rt.entry.migrations()).migrations : (mod.migrations ?? [])
		if (migrations.length > 0) await applyPluginMigrations(id, migrations)
		const jobs = deriveJobs(mod.jobs ?? [], rt.config)
		if (jobs.code !== 'ok') throw new Error(`invalid jobs:\n${jobs.message}`)
		rt.abort = new AbortController()
		rt.cleanup = []
		rt.jobs = jobs.jobs
		rt.jobsExport = mod.jobs ?? null
		await mod.activate(mkCtx(rt))
		rt.status = 'active'
		SchedJobs.attach(schedulerHost(rt))
		rt.log.info('plugin activated')
	} catch (err) {
		rt.log.error(err, 'plugin activation failed')
		await teardownLocked(rt)
		rt.status = 'errored'
		rt.error = err instanceof Error ? err.message : String(err)
	}
	update$.next(id)
}

async function deactivateLocked(rt: Runtime) {
	if (rt.status !== 'active' && rt.status !== 'errored') return
	rt.status = 'stopping'
	update$.next(rt.ref.id)
	await teardownLocked(rt)
	rt.status = 'inactive'
	rt.error = null
	rt.log.info('plugin deactivated')
	update$.next(rt.ref.id)
}

async function teardownLocked(rt: Runtime) {
	SchedJobs.detach(rt.ref.id)
	rt.jobs = new Map()
	rt.jobsExport = null
	rt.abort?.abort()
	rt.abort = null
	// instance disposals are once-wrapped members of rt.cleanup, so this covers them too
	await Cleanup.runCleanup({ ...CS.init(), log: rt.log }, rt.cleanup)
	rt.cleanup = []
	// a generator registered through a ctx with no instance behind it, such as an rpc call's, is in no cleanup list
	LayerGeneration.unregisterPlugin(rt.ref.id)
	rt.serverSetups = []
	rt.instances.clear()
	rt.router = null
	rt.config = null
}

function mkCtx(rt: Runtime): Ctx<any> {
	return {
		...DB.withDb({ ...CS.init() }),
		log: rt.log,
		signal: Prom.anySignal(CleanupSys.shutdownSignal, rt.abort!.signal)!,
		plugin: rt.ref,
		cleanup: rt.cleanup,
		module: rt.module,
	}
}

// ---- per-managed-server instances ----

function ensureInstance(rt: Runtime, managedServer: C.ManagedServer): Instance {
	const existing = rt.instances.get(managedServer.serverId)
	if (existing) return existing
	const cleanup: Cleanup.Tasks = []
	const sctx: ServerCtx<any> = {
		...DB.withDb({ ...CS.init() }),
		...managedServer,
		log: rt.log.child({ serverId: managedServer.serverId }),
		signal: Prom.anySignal(managedServer.signal, rt.abort!.signal)!,
		plugin: rt.ref,
		cleanup,
		module: rt.module,
	}
	const inst: Instance = { sctx, cleanup, ran: new Set() }
	rt.instances.set(managedServer.serverId, inst)
	// The instance ends when the server goes down or the plugin stops, whichever comes first, so its own
	// task list is registered with both. Task lists nest, so no wrapper is needed, and draining either
	// one empties the list: the second finds nothing to run, and neither is left holding what the
	// plugin's tasks captured.
	const serverId = managedServer.serverId
	cleanup.push(() => rt.instances.delete(serverId))
	managedServer.cleanup.push(cleanup)
	rt.cleanup.push(cleanup)
	return inst
}

function invokeSetup(rt: Runtime, inst: Instance, cb: ServerSetupFn) {
	if (inst.ran.has(cb)) return
	inst.ran.add(cb)
	try {
		cb(inst.sctx)
	} catch (err) {
		inst.sctx.log.error(err, 'plugin server setup failed')
	}
}

// backs Servers.setup in the plugin API: runs cb for every managed server, now and future,
// with a cleanup scoped to that (plugin, server) pair
export function registerServerSetup(ctx: Ctx<any>, cb: ServerSetupFn) {
	const rt = requireRuntime(ctx.plugin.id)
	rt.serverSetups.push(cb)
	for (const managedServer of SquadServer.globalState.managedServers.values()) {
		invokeSetup(rt, ensureInstance(rt, managedServer), cb)
	}
}

function deriveJobs(
	jobsExport: JobsExport,
	cfg: unknown,
): { code: 'ok'; jobs: Map<string, AnyJob> } | { code: 'err:invalid-jobs'; message: string } {
	let jobs: AnyJob[]
	try {
		jobs = typeof jobsExport === 'function' ? jobsExport(cfg) : jobsExport
	} catch (err) {
		return {
			code: 'err:invalid-jobs',
			message: `deriving the jobs from the config failed: ${err instanceof Error ? err.message : String(err)}`,
		}
	}
	const errors = SchedJobs.jobListErrors(jobs)
	if (errors.length > 0) return { code: 'err:invalid-jobs', message: errors.join('\n') }
	return { code: 'ok', jobs: new Map(jobs.map((job) => [job.id, job])) }
}

// The scheduler's view of an active plugin: its jobs, its config, and the ctx each run gets. A server's run gets the
// same ctx the plugin's procedures get on that server.
function schedulerHost(rt: Runtime): SchedJobs.Host {
	return {
		pluginId: rt.ref.id,
		log: rt.log,
		jobs: () => rt.jobs,
		config: () => rt.config,
		ctxFor: (serverId) => {
			if (rt.status !== 'active' || !rt.abort) return null
			if (serverId === null) return mkCtx(rt)
			const managedServer = SquadServer.globalState.managedServers.get(serverId)
			if (!managedServer) return null
			return serverScopedCtx(rt, { ...DB.withDb({ ...CS.init() }), ...managedServer }, serverId)
		},
		serverIds: () => [...SquadServer.globalState.managedServers.keys()],
	}
}

// called from setupManagedServer, alongside the other per-server subsystem hooks
export function setupServerInstances(managedServer: C.ManagedServer) {
	SchedJobs.wake()
	// a match-relative job comes due when the current match starts or ends
	const matchChanges = managedServer.matchHistory.update$.subscribe(() => SchedJobs.wake())
	managedServer.cleanup.push(() => matchChanges.unsubscribe())
	for (const rt of plugins.values()) {
		if (rt.status !== 'active' && rt.status !== 'activating') continue
		if (rt.serverSetups.length === 0) continue
		const inst = ensureInstance(rt, managedServer)
		for (const cb of rt.serverSetups) invokeSetup(rt, inst, cb)
	}
}

// ---- config ----

/**
 * The plugin's current config, decoded through its manifest schema. Always reflects the latest saved
 * value, so read it where you use it rather than snapshotting at activation. Throws if the plugin is
 * not active.
 */
export function getConfig<M extends PLG.Manifest<any>>(ctx: { plugin: PluginRef<M> }): PLG.Config<M> {
	const rt = requireRuntime(ctx.plugin.id)
	if (rt.config === null) throw new Error(`plugin ${ctx.plugin.id}: config read while not parsed`)
	return rt.config as PLG.Config<M>
}

/** The plugin's config each time a settings save changes it. Does not emit the current value. */
export function configChanges<M extends PLG.Manifest<any>>(ctx: { plugin: PluginRef<M> } & CS.AbortSignal): Rx.Observable<PLG.Config<M>> {
	const id = ctx.plugin.id
	return Rx.defer(() => {
		// update$ also pulses on status changes, which leave the config as it was
		let last = plugins.get(id)?.config ?? null
		return update$.pipe(
			Rx.filter((pulsed) => pulsed === id),
			Rx.map(() => plugins.get(id)?.config ?? null),
			Rx.filter((config) => config !== null && config !== last),
			Rx.tap((config) => (last = config)),
			Rx.map((config) => config as PLG.Config<M>),
		)
	}).pipe(Rx.Ext.withAbortSignal(ctx.signal))
}

// ---- rpc bridge (client <-> plugin server code) ----

// What a plugin procedure requires of the signed-in caller, on the server the call is made against. The host has
// already checked that the caller may view that server, so `Access.PUBLIC` means anyone who can.
export type ProcedureAccess = RBAC.Access<{ serverId: string; input: any }>
export type ProcedureMeta = { access?: ProcedureAccess }

const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor

// The builder a plugin's procedures are made from. Its middleware enforces each procedure's declared access once the
// input is validated, and answers a refused call with the denial: a stream yields it and ends.
export function procedureBuilder<M extends PLG.Manifest<any>>() {
	return orpcOs
		.$config({ initialInputValidationIndex: Number.NEGATIVE_INFINITY })
		.$context<RpcCtx<M>>()
		.$meta<ProcedureMeta>({})
		.use(async ({ context, procedure, path, next }, input, output) => {
			const access = procedure['~orpc'].meta.access
			if (!access) throw new Error(`plugin ${context.plugin.id}: procedure '${path.join('.')}' declares no access`)
			const req = RBAC.Access.resolve(access, { serverId: context.serverId, input })
			const denial = req ? await Rbac.tryDenyPermissionsForUser(context, req) : null
			if (!denial) return next()
			if (procedure['~orpc'].handler instanceof AsyncGeneratorFunction) {
				return output(
					(async function* () {
						yield denial
					})() as any,
				)
			}
			return output(denial as any)
		})
}

function undeclaredProcedures(router: AnyRouter, prefix: string[] = []): string[] {
	if (isProcedure(router)) return (router['~orpc'].meta as ProcedureMeta).access ? [] : [prefix.join('.')]
	return Object.entries(router).flatMap(([key, child]) => undeclaredProcedures(child as AnyRouter, [...prefix, key]))
}

export function registerRouter(ctx: Ctx<any>, router: AnyRouter) {
	const rt = requireRuntime(ctx.plugin.id)
	if (rt.router) throw new Error(`plugin ${ctx.plugin.id}: a router is already registered`)
	const undeclared = undeclaredProcedures(router)
	if (undeclared.length > 0) {
		throw new Error(
			`plugin ${ctx.plugin.id}: every procedure must declare its access in .meta({ access }). Missing: ${undeclared.join(', ')}`,
		)
	}
	rt.router = router
	ctx.cleanup.push(() => (rt.router = null))
}

/**
 * Which filters the active plugins' configs name, for the filter reference index. Read from the parsed config
 * against the plugin's own schema, so a plugin declaring `Fields.filterId()` gets this without doing anything.
 */
function collectFilterRefs(): FR.PluginFilterRefs[] {
	const out: FR.PluginFilterRefs[] = []
	for (const rt of plugins.values()) {
		if (rt.status !== 'active') continue
		let fields: { path: string; value: string }[]
		try {
			const jsonSchema = z.toJSONSchema(rt.entry.manifest.configSchema, { io: 'input', unrepresentable: 'any' })
			fields = PLG.configFieldValues(jsonSchema, rt.config, 'filter-id').concat(
				PLG.configFieldValues(jsonSchema, rt.config, 'filter-ids'),
			)
		} catch (err) {
			// a schema that will not render is the plugin's problem, not a reason to fail every filter delete
			rt.log.warn(err, 'could not read filter references out of the config')
			continue
		}
		if (fields.length === 0) continue
		out.push({ pluginId: rt.ref.id, fields: fields.map((f) => ({ path: f.path, filterId: f.value })) })
	}
	return out
}

// ---- plugin-declared permissions ----

/**
 * Registers the actions this plugin defines for itself and returns a builder per action, typed by the scope it
 * declared. A server-scoped action asks which server; a global one takes nothing.
 *
 * The host stores nothing: a grant names the plugin and the action as plain strings (settings load long before
 * plugins do), and an action nothing declares grants nothing. What this buys is the settings UI knowing the
 * action exists and what it is for, and the plugin never spelling its own ids by hand.
 */
export function registerPermissions<D extends Record<string, PLG.PermissionDeclaration>>(
	ctx: Ctx<any>,
	declarations: D,
): PLG.PermissionBuilders<D> {
	const rt = requireRuntime(ctx.plugin.id)
	const builders = {} as Record<string, unknown>
	for (const [name, decl] of Object.entries(declarations)) {
		rt.permissions.set(name, { name, ...decl })
		builders[name] = (serverId: string | null = null) => RBAC.pluginAction(rt.ref.id, name, decl.scope === 'server' ? serverId : null)
	}
	ctx.cleanup.push(() => {
		for (const name of Object.keys(declarations)) rt.permissions.delete(name)
	})
	return builders as PLG.PermissionBuilders<D>
}

// ---- in-game commands ----

/** What a plugin command's handler is given. `text` is everything after the trigger, `args` the same split on spaces. */
export type PluginCommandInput = {
	text: string
	args: string[]
	// the player who typed it, always resolved against the live roster
	player: SM.Player
	// their SLM account, when their steam id is linked to one
	userId: USR.UserId | undefined
}

/** Returned text is warned back to the caller. Nothing means the command said what it had to say by itself. */
export type PluginCommandHandler = (ctx: ServerCtx<any>, input: PluginCommandInput) => Promise<string | void> | string | void

export type PluginCommand = CMD.PluginCommandDeclaration & { handler: PluginCommandHandler }

/** A plugin's command, as the dispatcher needs it: the declaration, which plugin owns it, and the admin's override. */
export type RegisteredCommand = {
	id: string
	pluginId: string
	decl: CMD.PluginCommandDeclaration
	stored: CMD.PluginCommandConfig | undefined
}

/**
 * Contributes an in-game command. The host owns matching, the chat and enabled gates and the permission check, so
 * the handler runs only for a caller who was allowed to run it. Registered per plugin rather than per server; the
 * handler is called with the ctx of whichever server it was typed on.
 */
export function registerCommand(ctx: Ctx<any>, command: PluginCommand) {
	const rt = requireRuntime(ctx.plugin.id)
	if (rt.commands.has(command.name)) throw new Error(`plugin ${ctx.plugin.id}: command '${command.name}' is already registered`)
	rt.commands.set(command.name, command)
	ctx.cleanup.push(() => rt.commands.delete(command.name))
}

/** Every active plugin's commands. Only active plugins: a stopped one's command must not answer. */
export function commandDeclarations(): RegisteredCommand[] {
	const out: RegisteredCommand[] = []
	for (const rt of plugins.values()) {
		if (rt.status !== 'active') continue
		for (const command of rt.commands.values()) {
			out.push({
				id: CMD.pluginCommandId(rt.ref.id, command.name),
				pluginId: rt.ref.id,
				decl: command,
				stored: rt.commandConfigs[command.name],
			})
		}
	}
	return out
}

/**
 * Runs a plugin command that has already passed the host's gates. Errors are contained: a plugin throwing here
 * would otherwise take down the chat handler for every command, not just its own.
 */
export async function runCommand(
	serverCtx: C.Db & C.ManagedServer,
	id: string,
	input: PluginCommandInput,
): Promise<{ code: 'ok'; msg?: string } | { code: 'err:unknown-command' } | { code: 'err:plugin-failed' }> {
	const found = commandDeclarations().find((c) => c.id === id)
	if (!found) return { code: 'err:unknown-command' }
	const rt = requireRuntime(found.pluginId)
	const command = rt.commands.get(found.decl.name)
	if (!command) return { code: 'err:unknown-command' }
	try {
		const msg = await command.handler(serverScopedCtx(rt, serverCtx, serverCtx.serverId), input)
		return { code: 'ok', msg: msg ?? undefined }
	} catch (err) {
		rt.log.error(err, "plugin command '%s' failed", command.name)
		return { code: 'err:plugin-failed' }
	}
}

// Resolves a procedure by path against the plugin's router and calls it with a per-server ctx. The
// same entry point for both transports: what differs is whether the result is awaited or iterated.
function callProcedure(rt: Runtime, sctx: ServerCtx<any>, path: readonly string[], input: unknown, signal?: AbortSignal): Promise<unknown> {
	const client = createRouterClient(rt.router!, { context: sctx })
	let target: unknown = client
	for (const key of path) {
		target = (target as Record<string, unknown> | undefined)?.[key]
	}
	if (typeof target !== 'function') throw new Error(`plugin ${rt.ref.id}: no procedure at '${path.join('.')}'`)
	return (target as (input: unknown, opts: { signal?: AbortSignal }) => Promise<unknown>)(input, { signal })
}

// the ctx a plugin procedure runs with: the live per-server instance when the plugin has one, a
// throwaway otherwise, so a call still works while the plugin has registered no server setups
function serverScopedCtx(rt: Runtime, serverCtx: C.Db & C.ManagedServer, serverId: string): ServerCtx<any> {
	const instance = rt.instances.get(serverId)
	if (instance) return instance.sctx
	return {
		...serverCtx,
		log: rt.log.child({ serverId }),
		signal: Prom.anySignal(serverCtx.signal, rt.abort?.signal)!,
		plugin: rt.ref,
		cleanup: [],
		module: rt.module,
	}
}

// The same ctx plus this call's caller. Spread rather than stamped: the instance ctx is shared by everything
// the plugin runs for that server, so writing one call's caller onto it would leak into the next call's.
function procedureCtx(rt: Runtime, serverCtx: C.Db & C.ManagedServer, serverId: string, user: USR.Ctx.Id['user']): RpcCtx<any> {
	return { ...serverScopedCtx(rt, serverCtx, serverId), user }
}

// ---- plugin migrations ----

const LEDGER = '_plugin_migrations'

// Same runner contract as core migrations (BEGIN IMMEDIATE per migration, FKs off), applied at
// activation rather than boot and keyed per plugin. DDL is policed against the plugin's table
// prefix by diffing sqlite_master, so one plugin cannot quietly reshape another's (or core's) schema.
async function applyPluginMigrations(pluginId: string, migrations: PLG.PluginMigration[]) {
	const names = migrations.map((m) => m.name)
	if (new Set(names).size !== names.length) throw new Error(`plugin ${pluginId}: duplicate migration names`)
	const sorted = names.toSorted()
	if (!names.every((n, i) => n === sorted[i])) throw new Error(`plugin ${pluginId}: migrations must be listed in name order`)

	const driver = DB.rawDriver()
	driver.exec(
		`CREATE TABLE IF NOT EXISTS "${LEDGER}" (pluginId TEXT NOT NULL, name TEXT NOT NULL, applied_at INTEGER NOT NULL, PRIMARY KEY (pluginId, name))`,
	)
	const applied = new Set(
		(driver.prepare(`SELECT name FROM "${LEDGER}" WHERE pluginId = ?`).all(pluginId) as { name: string }[]).map((r) => r.name),
	)
	const pending = migrations.filter((m) => !applied.has(m.name))
	if (pending.length === 0) return

	const prefix = PLG.tablePrefix(pluginId)
	const foreignKeysWereOn = driver.pragma('foreign_keys', { simple: true }) === 1
	if (foreignKeysWereOn) driver.pragma('foreign_keys = OFF')
	try {
		const insert = driver.prepare(`INSERT INTO "${LEDGER}" (pluginId, name, applied_at) VALUES (?, ?, ?)`)
		for (const m of pending) {
			log.info({ [ATTRS.Plugin.ID]: pluginId }, 'applying plugin migration %s/%s', pluginId, m.name)
			const before = snapshotSchema(driver)
			driver.exec('BEGIN IMMEDIATE')
			try {
				await m.up(driver)
				assertDdlWithinPrefix(driver, before, prefix)
				insert.run(pluginId, m.name, Date.now())
				driver.exec('COMMIT')
			} catch (err) {
				if (driver.inTransaction) driver.exec('ROLLBACK')
				throw new Error(`plugin migration ${pluginId}/${m.name} failed`, { cause: err })
			}
		}
	} finally {
		if (foreignKeysWereOn) driver.pragma('foreign_keys = ON')
	}
}

function snapshotSchema(driver: ReturnType<typeof DB.rawDriver>): Map<string, string | null> {
	const rows = driver.prepare(`SELECT type, name, sql FROM sqlite_master`).all() as {
		type: string
		name: string
		sql: string | null
	}[]
	return new Map(rows.map((r) => [`${r.type}:${r.name}`, r.sql]))
}

function assertDdlWithinPrefix(driver: ReturnType<typeof DB.rawDriver>, before: Map<string, string | null>, prefix: string) {
	const after = snapshotSchema(driver)
	const touched: string[] = []
	for (const [key, sql] of after) {
		if (before.get(key) !== sql) touched.push(key)
	}
	for (const key of before.keys()) {
		if (!after.has(key)) touched.push(key)
	}
	for (const key of touched) {
		const name = key.slice(key.indexOf(':') + 1)
		if (name.startsWith(prefix) || name.startsWith(`sqlite_autoindex_${prefix}`)) continue
		throw new Error(`DDL outside the plugin's namespace (${prefix}*): ${key}`)
	}
}

/** Every other plugin's command overrides, keyed by dispatch id, stopped plugins included. */
function otherCommandConfigs(pluginId: string): Record<string, CMD.PluginCommandConfig> {
	const out: Record<string, CMD.PluginCommandConfig> = {}
	for (const rt of plugins.values()) {
		if (rt.ref.id === pluginId) continue
		for (const [name, config] of Object.entries(rt.commandConfigs)) out[CMD.pluginCommandId(rt.ref.id, name)] = config
	}
	return out
}

// ---- persistence ----

// the config with the manifest's defaults filled in, so an audited change shows the value the plugin was running with
function settingsSnapshot(rt: Runtime) {
	const parsed = rt.entry.manifest.configSchema.safeParse(rt.configInput)
	return { config: parsed.success ? parsed.data : rt.configInput, commands: rt.commandConfigs, comments: rt.comments }
}

function recordSettingsChanges(ctx: C.Db & USR.Ctx, rt: Runtime, changes: Obj.LeafChange[]) {
	if (changes.length === 0) return
	AppEventsSys.persistAppEvent(
		ctx,
		AppEvents.create<AppEvents.PluginSettingsUpdated>({
			type: 'SLM_PLUGIN_SETTINGS_UPDATED',
			actor: { type: 'slm-user', userId: ctx.user.discordId },
			serverId: null,
			matchId: null,
			causeId: null,
			pluginId: rt.ref.id,
			changes,
		}),
	)
}

function persistRow(ctx: C.Db, rt: Runtime) {
	DB.run(
		ctx,
		Q.updatePluginRow({ id: rt.ref.id, enabled: rt.enabled, config: rt.configInput, commands: rt.commandConfigs, comments: rt.comments }),
	)
}

// ---- router ----

export function listRuntimeInfo(): PLG.RuntimeInfo[] {
	const loaded = [...plugins.values()].map((rt) => ({
		id: rt.ref.id,
		name: rt.entry.manifest.name,
		description: rt.entry.manifest.description,
		version: rt.entry.manifest.version,
		apiVersion: rt.entry.manifest.apiVersion,
		enabled: rt.enabled,
		status: rt.status,
		error: rt.error,
		hasClient: rt.entry.hasClient,
		commands: rt.status === 'active' ? [...rt.commands.values()].map(({ handler: _handler, ...decl }) => decl) : [],
		commandConfigs: rt.commandConfigs,
		permissions: rt.status === 'active' ? [...rt.permissions.values()] : [],
		source: rt.entry.source,
		sourceUrl: displayedSourceUrl(rt.entry.sourceUrl),
		manifestEntry: rt.entry.manifestEntry,
		clientEntry: rt.entry.clientEntry,
		clientStyles: rt.entry.clientStyles,
		layerGeneratorServerIds: LayerGeneration.serverIdsFor(rt.ref.id),
	}))
	const broken = [...brokenPackages].map(([id, pkg]): PLG.RuntimeInfo => ({
		id,
		name: pkg.manifest.name,
		description: pkg.manifest.description,
		version: pkg.manifest.version,
		apiVersion: pkg.manifest.apiVersion,
		enabled: false,
		status: 'errored',
		error: pkg.error,
		hasClient: false,
		commands: [],
		commandConfigs: {},
		permissions: [],
		source: pkg.source,
		sourceUrl: displayedSourceUrl(pkg.sourceUrl),
		manifestEntry: null,
		clientEntry: null,
		clientStyles: null,
		layerGeneratorServerIds: [],
	}))
	return [...loaded, ...broken].toSorted((a, b) => (a.name < b.name ? -1 : 1))
}

// Every signed-in user can see the plugin list, and an install url can carry a token in its query or userinfo
function displayedSourceUrl(url: string | null): string | null {
	if (url === null) return null
	try {
		const parsed = new URL(url)
		return parsed.origin + parsed.pathname
	} catch {
		return null
	}
}

// Rows in the plugins table with no plugin behind them: an uninstall, a hand-deleted directory, or a
// builtin dropped from the repo. Nothing else in the UI surfaces them, and nothing reclaims them.
function listLeftoverData(): PLG.LeftoverData[] {
	const driver = DB.rawDriver()
	const objects = driver.prepare(`SELECT type, name FROM sqlite_master`).all() as { type: string; name: string }[]
	const hasLedger = objects.some((o) => o.type === 'table' && o.name === LEDGER)
	const out: PLG.LeftoverData[] = []
	for (const { id } of driver.prepare(`SELECT id FROM plugins`).all() as { id: string }[]) {
		if (plugins.has(id) || brokenPackages.has(id)) continue
		const prefix = PLG.tablePrefix(id)
		out.push({
			pluginId: id,
			tables: objects
				.filter((o) => o.type === 'table' && o.name.startsWith(prefix))
				.map((o) => ({ name: o.name, rows: (driver.prepare(`SELECT count(*) AS n FROM "${o.name}"`).get() as { n: number }).n })),
			migrations: hasLedger
				? (driver.prepare(`SELECT count(*) AS n FROM "${LEDGER}" WHERE pluginId = ?`).get(id) as { n: number }).n
				: 0,
		})
	}
	return out.toSorted((a, b) => (a.pluginId < b.pluginId ? -1 : 1))
}

// Read once per change for every client watching: listLeftoverData scans sqlite_master and counts every leftover table.
// Every change to what it reads (a reload, a purge) is announced on update$.
const pluginsInfo$ = Rx.merge(update$, LayerGeneration.registrationsChanged$).pipe(
	Rx.startWith(null),
	Rx.map(() => ({ plugins: listRuntimeInfo(), leftoverData: listLeftoverData() })),
	Rx.Ext.distinctDeepEquals(),
	Rx.shareReplay({ bufferSize: 1, refCount: true }),
)

// Drops everything an uninstalled plugin owns, in one transaction. Safe to enumerate by prefix because
// the migration runner rejects any DDL that creates something outside it.
function purgeLeftoverData(pluginId: string): { code: 'ok'; tables: string[] } | { code: 'err:plugin-present' } {
	if (plugins.has(pluginId) || brokenPackages.has(pluginId)) return { code: 'err:plugin-present' }
	const driver = DB.rawDriver()
	const prefix = PLG.tablePrefix(pluginId)
	// an autoindex is not dropped on its own; it goes with its table, and the loop below never names one
	const owned = (driver.prepare(`SELECT type, name FROM sqlite_master`).all() as { type: string; name: string }[]).filter((o) =>
		o.name.startsWith(prefix),
	)
	const tables = owned.filter((o) => o.type === 'table').map((o) => o.name)
	driver.exec('BEGIN IMMEDIATE')
	try {
		for (const kind of ['trigger', 'view', 'index', 'table'] as const) {
			for (const o of owned.filter((o) => o.type === kind)) driver.exec(`DROP ${kind.toUpperCase()} IF EXISTS "${o.name}"`)
		}
		// the ledger is created lazily by the first migration any plugin runs, so it may not exist yet
		if (driver.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(LEDGER)) {
			driver.prepare(`DELETE FROM "${LEDGER}" WHERE pluginId = ?`).run(pluginId)
		}
		driver.prepare(`DELETE FROM plugins WHERE id = ?`).run(pluginId)
		driver.exec('COMMIT')
	} catch (err) {
		if (driver.inTransaction) driver.exec('ROLLBACK')
		throw err
	}
	log.info({ [ATTRS.Plugin.ID]: pluginId }, 'purged leftover data for %s (%d tables)', pluginId, tables.length)
	return { code: 'ok', tables }
}

// a hand-run install should not hang forever on a url that never answers
const FETCH_BUDGET_MS = 60_000

// The only two files a browser may fetch out of a package: its manifest module and its client
// bundle. Matching against the names plugin.json declares is what keeps the server bundle (and
// everything else on disk) unreachable.
export function servableAsset(pluginId: string, rel: string): string | null {
	const pkg = plugins.get(pluginId)?.entry.pkg
	if (!pkg) return null
	if (rel === pkg.manifest.manifest) return pkg.manifestPath
	if (pkg.manifest.client && rel === pkg.manifest.client) return pkg.clientPath
	if (pkg.manifest.styles && rel === pkg.manifest.styles) return pkg.stylesPath
	return null
}

export const router = {
	// public: every client needs to know which plugins are active to load their client entries
	// a plugin's error can name its install url, its config or a path on the host, so only a manager sees it
	watchPlugins: orpcBase.meta({ logLevel: 'trace' }).handler(async function* ({ context: ctx, signal }) {
		const canManage$ = Rbac.userInvalidation$(ctx.user.discordId).pipe(
			Rx.startWith(null),
			Rx.switchMap(async () => !(await Rbac.tryDenyPermissionsForUser(ctx, RBAC.perm('plugins:manage')))),
			Rx.distinctUntilChanged(),
		)
		const visible$ = Rx.combineLatest([pluginsInfo$, canManage$]).pipe(
			Rx.map(([info, canManage]) => (canManage ? info : { ...info, plugins: info.plugins.map((p) => ({ ...p, error: null })) })),
		)
		yield* Rx.Ext.toAsyncGenerator(visible$.pipe(Rx.Ext.withAbortSignal(signal!)))
	}),

	getSettings: orpcBase.input(z.object({ pluginId: PLG.PluginIdSchema })).handler(async ({ context: ctx, input }) => {
		const rt = plugins.get(input.pluginId)
		if (!rt) return { code: 'err:unknown-plugin' as const }
		return { code: 'ok' as const, config: rt.configInput, commands: rt.commandConfigs, comments: rt.comments }
	}),

	setEnabled: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ pluginId: PLG.PluginIdSchema, enabled: z.boolean() }))
		.handler(async ({ context: ctx, input }) => {
			const rt = plugins.get(input.pluginId)
			if (!rt) return { code: 'err:unknown-plugin' as const }
			return await lifecycleMtx.runExclusive(async () => {
				const before = rt.enabled
				rt.enabled = input.enabled
				persistRow(ctx, rt)
				recordSettingsChanges(ctx, rt, Obj.diffLeaves({ enabled: before }, { enabled: rt.enabled }))
				if (input.enabled) {
					if (rt.status === 'errored') await deactivateLocked(rt)
					await activateLocked(rt)
				} else {
					await deactivateLocked(rt)
				}
				return { code: 'ok' as const, status: rt.status, error: rt.error }
			})
		}),

	// A plugin's config, command overrides and setting comments, as the settings page saves them. Any of them may be left
	// out to keep what is stored. The config and the overrides are validated before anything is written, so a save never
	// lands half of an edit.
	updateSettings: orpcBase
		.meta({ type: 'mutation' })
		.input(
			z.object({
				pluginId: PLG.PluginIdSchema,
				config: z.record(z.string(), z.unknown()).optional(),
				commands: CMD.PluginCommandConfigsSchema.optional(),
				comments: SETTINGS.SettingsCommentsSchema.optional(),
			}),
		)
		.handler(async ({ context: ctx, input }) => {
			const rt = plugins.get(input.pluginId)
			if (!rt) return { code: 'err:unknown-plugin' as const }
			const before = settingsSnapshot(rt)
			const parsed = input.config && rt.entry.manifest.configSchema.safeParse(input.config)
			if (parsed && !parsed.success) return { code: 'err:invalid-config' as const, message: z.prettifyError(parsed.error) }
			if (input.commands) {
				const issues = CMD.pluginCommandConfigIssues(rt.ref.id, input.commands, {
					core: Settings.GLOBAL_SETTINGS.commands,
					allowedPrefixes: Settings.GLOBAL_SETTINGS.allowedPrefixes,
					others: otherCommandConfigs(rt.ref.id),
				})
				if (issues.length > 0) return { code: 'err:invalid-config' as const, message: issues.map((i) => i.message).join('\n') }
				rt.commandConfigs = input.commands
			}
			const live = rt.status === 'active' || rt.status === 'activating'
			const jobs = parsed && live && rt.jobsExport ? deriveJobs(rt.jobsExport, parsed.data) : null
			if (jobs && jobs.code !== 'ok') return { code: 'err:invalid-config' as const, message: jobs.message }
			if (input.config && parsed) {
				rt.configInput = input.config
				// active plugins read config through getConfig on every use, so this takes effect immediately
				if (live) rt.config = parsed.data
				if (jobs) rt.jobs = jobs.jobs
				// a recurring job's schedule is read from the config
				SchedJobs.wake()
			}
			if (input.comments) rt.comments = input.comments
			persistRow(ctx, rt)
			recordSettingsChanges(ctx, rt, Obj.diffLeaves(before, settingsSnapshot(rt)))
			update$.next(rt.ref.id)
			return { code: 'ok' as const }
		}),

	// generic dispatch for plugin-registered, per-server watch streams. Values are wrapped in
	// { code: 'ok', data } so the client can tell them from err:server-not-loaded.
	// Generic dispatch for a plugin's streaming procedures. Values are wrapped in { code: 'ok', data }
	// so the client can tell them from err:server-not-loaded, and the projection is re-entered when the
	// managed server reappears, so a server coming back self-heals the stream.
	rpcStream: orpcBase
		.meta({ logLevel: 'trace' })
		.input(z.object({ pluginId: PLG.PluginIdSchema, path: z.array(z.string()).min(1), serverId: z.string(), input: z.unknown() }))
		.handler(async function* ({ context, signal, input }) {
			const rt = plugins.get(input.pluginId)
			if (!rt?.router) {
				yield { code: 'err:unknown-rpc' as const }
				return
			}
			// The procedure's own access is checked by its middleware when it is called, so the call is made again whenever
			// the caller's permissions change: one who lost access then receives the denial in place of the stream.
			const obs = SquadServer.stream$(context.wsClientId, input.serverId, (serverCtx) =>
				Rbac.userInvalidation$(context.user.discordId).pipe(
					Rx.startWith(null),
					Rx.switchMap(() => {
						// Rx.from never returns an async iterable it is unsubscribed from, so the procedure's own signal is
						// what ends a generator that is waiting on its next value
						const call = new AbortController()
						return Rx.from(
							callProcedure(rt, procedureCtx(rt, serverCtx, input.serverId, context.user), input.path, input.input, call.signal),
						).pipe(
							Rx.switchMap((result) => Rx.from(result as AsyncIterable<unknown>)),
							Rx.map((data) => ({ code: 'ok' as const, data })),
							Rx.finalize(() => call.abort()),
						)
					}),
				),
			).pipe(Rx.Ext.withAbortSignal(signal!))
			yield* Rx.Ext.toAsyncGenerator(obs)
		}),

	installFromUrl: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ url: z.url() }))
		.handler(async ({ context: ctx, input, signal }) => {
			const res = await Pkgs.installFromUrl({ signal: signal ?? AbortSignal.timeout(FETCH_BUDGET_MS) }, input.url, tablePrefixOverlap)
			if (res.code !== 'ok') return res
			await reloadPackages(ctx)
			return { code: 'ok' as const, pluginId: res.pkg.id }
		}),

	// re-fetches a url-installed package from the source it recorded, and reloads it if the bundles moved
	refresh: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ pluginId: PLG.PluginIdSchema }))
		.handler(async ({ context: ctx, input, signal }) => {
			const pkg = Pkgs.scan().find((p) => p.id === input.pluginId)
			if (!pkg) return { code: 'err:unknown-plugin' as const }
			const res = await Pkgs.refresh({ signal: signal ?? AbortSignal.timeout(FETCH_BUDGET_MS) }, pkg, tablePrefixOverlap)
			if (res.code !== 'ok') return res
			await reloadPackages(ctx)
			return { code: 'ok' as const, pluginId: res.pkg.id }
		}),

	// picks up whatever is in the plugins directory now: a hand-placed package, or a rebuilt bundle
	rescan: orpcBase.meta({ type: 'mutation' }).handler(async ({ context: ctx }) => {
		await reloadPackages(ctx)
		return { code: 'ok' as const }
	}),

	// the counterpart to uninstall: drops what uninstall deliberately keeps. Only for a plugin that is
	// no longer present, so it can never race a running one.
	purgeData: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ pluginId: PLG.PluginIdSchema }))
		.handler(async ({ context: ctx, input }) => {
			const res = purgeLeftoverData(input.pluginId)
			if (res.code !== 'ok') return res
			SchedJobs.purge(ctx, input.pluginId)
			AppEventsSys.persistAppEvent(
				ctx,
				AppEvents.create<AppEvents.PluginDataPurged>({
					type: 'SLM_PLUGIN_DATA_PURGED',
					actor: { type: 'slm-user', userId: ctx.user.discordId },
					serverId: null,
					matchId: null,
					causeId: null,
					pluginId: input.pluginId,
					tables: res.tables,
				}),
			)
			update$.next('*')
			return { code: 'ok' as const }
		}),

	// removes the directory. The plugin's row and its tables stay, so reinstalling keeps its config
	// and its data. purgeData drops those once the plugin is gone.
	uninstall: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ pluginId: PLG.PluginIdSchema }))
		.handler(async ({ context: ctx, input }) => {
			const rt = plugins.get(input.pluginId)
			if (rt && rt.entry.source === 'builtin') return { code: 'err:builtin' as const }
			if (!rt && !brokenPackages.has(input.pluginId)) return { code: 'err:unknown-plugin' as const }
			// the row outlives the package, and an enabled row would start whatever is next installed under this id
			DB.run(ctx, Q.disablePlugin({ id: input.pluginId }))
			await Pkgs.remove(input.pluginId)
			await reloadPackages(ctx)
			return { code: 'ok' as const }
		}),

	// The plugin's jobs, with when each next runs and how its last run went, and its pending one-off runs
	listJobs: orpcBase.input(z.object({ pluginId: PLG.PluginIdSchema })).handler(async ({ input }) => {
		return { code: 'ok' as const, jobs: SchedJobs.listJobs(input.pluginId) }
	}),

	// Runs a job now. With a key, the pending one-off run under it; without one, a recurring job outside its schedule.
	runJobNow: orpcBase
		.meta({ type: 'mutation' })
		.input(
			z.object({
				pluginId: PLG.PluginIdSchema,
				jobId: SJOB.JobIdSchema,
				serverId: z.string().nullable(),
				key: SJOB.KeySchema.nullable(),
			}),
		)
		.handler(async ({ context: ctx, input }) => {
			return await SchedJobs.runNow(input.pluginId, input.serverId, input.jobId, input.key, ctx.user.discordId)
		}),

	cancelJobRun: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ pluginId: PLG.PluginIdSchema, jobId: SJOB.JobIdSchema, serverId: z.string().nullable(), key: SJOB.KeySchema }))
		.handler(async ({ context: ctx, input }) => {
			return SchedJobs.cancel(input.pluginId, input.serverId, input.jobId, input.key, { userId: ctx.user.discordId })
		}),

	rpcCall: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ pluginId: PLG.PluginIdSchema, path: z.array(z.string()).min(1), serverId: z.string(), input: z.unknown() }))
		.handler(async ({ context, input }) => {
			const rt = plugins.get(input.pluginId)
			if (!rt?.router || rt.status !== 'active') return { code: 'err:unknown-rpc' as const }
			const managedServer = SquadServer.globalState.managedServers.get(input.serverId)
			if (!managedServer) return { code: 'err:server-not-loaded' as const }
			const sctx = procedureCtx(rt, { ...DB.withDb({ ...CS.init() }), ...managedServer }, input.serverId, context.user)
			return { code: 'ok' as const, data: await callProcedure(rt, sctx, input.path, input.input) }
		}),
}
