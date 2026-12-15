import * as Color from '@/lib/color'
import type * as FRM from '@/lib/frame'
import * as Obj from '@/lib/object-utils'
import * as Rx from '@/lib/rxjs'
import { toast } from '@/lib/toast'
import { assertNever } from '@/lib/type-guards'
import { z } from '@/lib/zod'
import * as Zus from '@/lib/zustand'
import * as PLUGINS_Msgs from '@/messages/plugins.messages'
import * as SETTINGS_Msgs from '@/messages/settings.messages'
import * as CMD from '@/models/command.models'
import type * as PLG from '@/models/plugins.models'
import * as SS from '@/models/server-state.models'
import { GLOBAL_SETTINGS_GROUPS } from '@/models/settings-groups.models'
import * as SETTINGS from '@/models/settings.models'
import * as RPC from '@/orpc.client'
import * as RBAC from '@/rbac.models'
import { tr } from '@/systems/messages.client'
import * as PluginsClient from '@/systems/plugins.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'

import { frameManager } from './frame-manager'

// One frame instance per editable section of the settings page (global settings, each server, the new-server form,
// each plugin).
// The frame is the source of truth for the section's draft/mode/save state; components read via selectors and write
// through Actions, so nothing needs to mirror render output into a store. Derived fields (changes/issues/valid) are
// maintained by the frame's own update$ subscription, same as server-settings.partial does for modified/validationErrors.

const NO_ISSUES: never[] = []
const NO_PATHS: never[] = []

export type Kind = 'global' | 'server' | 'new-server' | 'plugin'

// pageId is minted per settings-page mount so every visit gets fresh instances (and a fresh raw-settings fetch);
// nonce distinguishes successive "Add Managed Server" attempts within one visit
export type Input = { pageId: string } & (
	| { kind: 'global' }
	| { kind: 'server'; serverId: string }
	| { kind: 'new-server'; nonce: string }
	| { kind: 'plugin'; pluginId: string }
)

export type SettingsEditor = {
	sub: Rx.Subscription
	kind: Kind
	serverId: string | null
	pluginId: string | null
	mode: 'gui' | 'yaml'
	// tells the form's uncontrolled inputs to re-read after a programmatic draft change (reset, yaml->gui carry-over)
	reset$: Rx.Subject<void>

	// encoded/input-shape values; draft is what the GUI form edits, saved is the reset/diff baseline
	saved?: any
	draft?: any
	// global kind: per leaf, the stored value the draft was edited from. It follows `saved` except where the draft holds
	// an edit to a leaf someone else has saved since, which the server then refuses as stale.
	base?: any
	// the latest valid, decoded value from the YAML editor while in YAML mode; null while the buffer is invalid
	yamlValid: any

	loading: boolean
	loadFailed: string | null
	// the global watch was denied (stale perms); the section renders a permission notice
	denied: boolean
	// server kind: connections were redacted, so edit/validate against the connections-free schema
	sensitiveOmitted: boolean
	saving: boolean

	// new-server kind
	newId: string
	newDisplayName: string
	created: boolean

	// derived from the fields above by the frame's update$ subscription
	changes: Obj.LeafChange[]
	issues: readonly z.core.$ZodIssue[]
	valid: boolean

	// what the section's GUI form reads and writes, created once per instance so the form's subscriptions survive
	// re-renders. A plugin section's form edits only the config half of its draft.
	form: FormBindings
}

export type FormBindings = {
	value$: Zus.ValueObservable<any>
	issues$: Zus.ValueObservable<readonly z.core.$ZodIssue[]>
	onChange: (next: any) => void
}

export type Key = FRM.InstanceKey<Types>
export type KeyProp = FRM.KeyProp<Types>

export type Types = {
	name: 'settingsEditor'
	key: FRM.RawInstanceKey<{ kind: Kind; serverId?: string; pluginId?: string; pageId: string; nonce?: string }>
	input: Input
	state: SettingsEditor
}

export type Frame = FRM.Frame<Types>

// minimal input-shape seed for a brand-new server. Typed as the schema's input so the seed is checked against it:
// prefaulted fields (queue, the rest of the public settings) may be omitted and are filled in at save time. The color
// stands apart from every server the user can see.
function newServerDraft(): z.input<typeof SETTINGS.ServerSettingsSchema> {
	const taken = (SettingsClient.getSettings()?.servers ?? []).flatMap((server) => (server.color === null ? [] : [server.color]))
	return {
		color: Color.pickDistinct(taken),
		connections: {
			type: 'local',
			logFile: '',
			rcon: { host: '', port: 21114, password: '' },
		},
		adminLists: [],
	}
}

// A plugin section edits the plugin's config and its command overrides as one document. Cached per manifest, since a
// fresh schema per keystroke would be compiled again on every parse.
export type PluginDraft = {
	config: Record<string, unknown>
	commands: CMD.PluginCommandConfigs
	[SETTINGS.COMMENTS_KEY]?: SETTINGS.SettingsComments
}
const pluginSchemas = new WeakMap<PLG.Manifest, z.ZodType<any>>()
const pluginShapeSchemas = new WeakMap<PLG.Manifest, z.ZodType<any>>()

// the document's shape alone, without the command check, which a stored value may fail while still needing normalizing
function pluginShapeSchema(manifest: PLG.Manifest): z.ZodType<any> {
	let schema = pluginShapeSchemas.get(manifest)
	if (!schema) {
		schema = z.object({
			config: manifest.configSchema,
			commands: CMD.PluginCommandConfigsSchema,
			[SETTINGS.COMMENTS_KEY]: SETTINGS.SettingsCommentsSchema.optional(),
		})
		pluginShapeSchemas.set(manifest, schema)
	}
	return schema
}

// The command check reads the stores at parse time rather than being baked in: the core commands, allowed prefixes and
// other plugins' overrides it checks against change underneath the draft. The frame re-derives when they do.
export function pluginSchema(pluginId: string, manifest: PLG.Manifest): z.ZodType<any> {
	let schema = pluginSchemas.get(manifest)
	if (schema) return schema
	schema = pluginShapeSchema(manifest).superRefine((val, ctx) => {
		const settings = SettingsClient.PublicSettingsStore.getState()
		if (!settings) return
		const others: Record<string, CMD.PluginCommandConfig> = {}
		for (const p of PluginsClient.Store.getState().plugins) {
			if (p.id === pluginId) continue
			for (const [name, config] of Object.entries(p.commandConfigs)) others[CMD.pluginCommandId(p.id, name)] = config
		}
		const issues = CMD.pluginCommandConfigIssues(pluginId, val.commands, {
			core: settings.commands,
			allowedPrefixes: settings.allowedPrefixes,
			others,
		})
		for (const issue of issues) {
			ctx.addIssue({ code: 'custom', message: issue.message, path: ['commands', issue.name, 'triggers', issue.index] })
		}
	})
	pluginSchemas.set(manifest, schema)
	return schema
}

const EMPTY_PLUGIN_SCHEMA = z.object({
	config: z.record(z.string(), z.unknown()),
	commands: CMD.PluginCommandConfigsSchema,
	[SETTINGS.COMMENTS_KEY]: SETTINGS.SettingsCommentsSchema.optional(),
})

function editSchema(state: Pick<SettingsEditor, 'kind' | 'pluginId' | 'sensitiveOmitted'>): z.ZodType<any> {
	switch (state.kind) {
		case 'global':
			return SETTINGS.GlobalSettingsSchema
		case 'plugin': {
			const manifest = PluginsClient.Store.getState().manifests[state.pluginId!]
			return manifest ? pluginSchema(state.pluginId!, manifest) : EMPTY_PLUGIN_SCHEMA
		}
		case 'server':
		case 'new-server':
			return state.sensitiveOmitted ? SETTINGS.ServerSettingsNoConnectionsSchema : SETTINGS.ServerSettingsSchema
		default:
			assertNever(state.kind)
	}
}

// The pending value in the encoded/input shape (same shape as `saved`), for diffing against the baseline. `saved` is
// always `encode(parse(...))`, so the draft has to be normalized the same way: a field the GUI omits because it is empty
// (a role with no assignments, a settings grant with no paths) comes back prefaulted from the server and would otherwise
// read as a change no save can ever clear. A draft that doesn't parse has nothing to normalize through, so it diffs raw.
function nextEncoded(state: SettingsEditor, value: any): any {
	const raw = state.mode === 'gui' ? state.draft : undefined
	if (value === null || value === undefined) return raw
	try {
		return editSchema(state).encode(value)
	} catch {
		return raw
	}
}

// A form always edits the encoded/input shape, so a HumanTime reads "5s" rather than 5000 whichever settings scope it
// belongs to. Global settings are already stored that way; server settings are stored decoded, so they're encoded on
// load. Settings that don't parse are the repair flow: hand those through untouched for the YAML editor to fix.
function toEditShape(schema: z.ZodType<any>, raw: unknown): unknown {
	const parsed = schema.safeParse(raw)
	if (!parsed.success) return raw
	try {
		return schema.encode(parsed.data)
	} catch {
		return raw
	}
}

// the decoded value a save would submit (null when invalid): the gui draft parsed, or the YAML editor's latest valid value
function validValue(state: SettingsEditor): any {
	if (state.mode === 'yaml') return state.yamlValid
	if (state.draft === undefined) return null
	const res = editSchema(state).safeParse(state.draft)
	return res.success ? res.data : null
}

export function deriveComputed(state: SettingsEditor): Pick<SettingsEditor, 'changes' | 'issues' | 'valid'> {
	const guiRes = state.mode === 'gui' && state.draft !== undefined ? editSchema(state).safeParse(state.draft) : undefined
	const parsedIssues = guiRes && !guiRes.success ? guiRes.error.issues : NO_ISSUES
	// every field reads the issues, so an edit that leaves them unchanged must not hand out a new array
	const issues = Obj.deepEqual(parsedIssues, state.issues) ? state.issues : parsedIssues
	const value = state.mode === 'yaml' ? state.yamlValid : guiRes?.success ? guiRes.data : null
	if (state.kind === 'new-server') {
		return {
			changes: Obj.diffLeaves({}, { id: state.newId, displayName: state.newDisplayName, ...(value ?? {}) }),
			issues,
			valid: SS.ServerIdSchema.safeParse(state.newId).success && state.newDisplayName.trim().length > 0 && value !== null,
		}
	}
	const nextEnc = nextEncoded(state, value)
	return {
		changes:
			state.saved !== undefined && nextEnc !== undefined ? Obj.diffLeaves(withCommentsMap(state.saved), withCommentsMap(nextEnc)) : [],
		issues,
		valid: value !== null,
	}
}

// A document without comments has no comments key. Diffed against one that has some, the whole map would read as one
// change at `comments`, rather than one per commented setting.
function withCommentsMap(doc: any): any {
	if (!Obj.isPlainObject(doc) || SETTINGS.COMMENTS_KEY in doc) return doc
	return { ...doc, [SETTINGS.COMMENTS_KEY]: {} }
}

// a value observable over one slice of the frame's state. `pick` must return the same reference for unchanged input,
// since getValue() feeds useSyncExternalStore snapshots.
function stateValue<T>(
	get: () => SettingsEditor,
	update$: Rx.Observable<[SettingsEditor, SettingsEditor]>,
	pick: (s: SettingsEditor) => T,
): Zus.ValueObservable<T> {
	const obs = update$.pipe(
		Rx.map(([s]) => pick(s)),
		Rx.distinctUntilChanged(),
	)
	return Object.assign(obs, { getValue: () => pick(get()) })
}

// a plugin's form renders only the config, so it is handed the issues inside it, relative to it
function configIssuesOf(): (s: SettingsEditor) => readonly z.core.$ZodIssue[] {
	let lastIn: readonly z.core.$ZodIssue[] | undefined
	let lastOut: readonly z.core.$ZodIssue[] = NO_ISSUES
	return (s) => {
		if (s.issues === lastIn) return lastOut
		lastIn = s.issues
		const scoped = s.issues.filter((i) => i.path[0] === 'config').map((i) => ({ ...i, path: i.path.slice(1) }))
		lastOut = scoped.length > 0 ? scoped : NO_ISSUES
		return lastOut
	}
}

// A plugin's form renders only the config, so the comments under it are handed over keyed relative to it, on the
// config's own comments key, where the form reads and writes them.
function configWithCommentsOf(): (s: SettingsEditor) => Record<string, unknown> | undefined {
	let lastDraft: PluginDraft | undefined
	let lastOut: Record<string, unknown> | undefined
	return (s) => {
		const draft = s.draft as PluginDraft | undefined
		if (draft === lastDraft) return lastOut
		const sameInputs =
			lastDraft !== undefined &&
			draft?.config === lastDraft.config &&
			draft?.[SETTINGS.COMMENTS_KEY] === lastDraft[SETTINGS.COMMENTS_KEY]
		lastDraft = draft
		if (sameInputs) return lastOut
		const comments = SETTINGS.subtreeComments(draft?.[SETTINGS.COMMENTS_KEY], 'config')
		lastOut = draft && Object.keys(comments).length > 0 ? { ...draft.config, [SETTINGS.COMMENTS_KEY]: comments } : draft?.config
		return lastOut
	}
}

function formBindings(
	kind: Kind,
	get: () => SettingsEditor,
	set: (p: Partial<SettingsEditor>) => void,
	update$: Rx.Observable<[SettingsEditor, SettingsEditor]>,
): FormBindings {
	if (kind === 'plugin') {
		return {
			value$: stateValue(get, update$, configWithCommentsOf()),
			issues$: stateValue(get, update$, configIssuesOf()),
			onChange: (v: Record<string, unknown>) => {
				const { [SETTINGS.COMMENTS_KEY]: comments, ...config } = v
				const draft: PluginDraft = { ...get().draft, config }
				set({ draft: SETTINGS.withSubtreeComments(draft, 'config', (comments ?? {}) as SETTINGS.SettingsComments) })
			},
		}
	}
	return {
		value$: stateValue(get, update$, (s) => s.draft),
		issues$: stateValue(get, update$, (s) => s.issues),
		onChange: (draft: any) => set({ draft }),
	}
}

const setup: Frame['setup'] = (args) => {
	const input = args.input
	const get = args.get
	const set = args.set as Zus.Setter<SettingsEditor>
	const update$ = args.update$ as Rx.Observable<[SettingsEditor, SettingsEditor]>

	const isNew = input.kind === 'new-server'
	const newDraft = isNew ? newServerDraft() : undefined
	set({
		sub: new Rx.Subscription(),
		kind: input.kind,
		serverId: input.kind === 'server' ? input.serverId : null,
		pluginId: input.kind === 'plugin' ? input.pluginId : null,
		mode: 'gui',
		reset$: new Rx.Subject<void>(),
		saved: newDraft,
		draft: newDraft && Obj.deepClone(newDraft),
		base: undefined,
		yamlValid: newDraft ? Obj.deepClone(newDraft) : null,
		loading: input.kind === 'server' || input.kind === 'plugin',
		loadFailed: null,
		denied: false,
		sensitiveOmitted: false,
		saving: false,
		newId: '',
		newDisplayName: '',
		created: false,
		changes: [],
		issues: NO_ISSUES,
		valid: false,
		form: formBindings(input.kind, get, set, update$),
	} satisfies SettingsEditor)

	// keep the derived fields current; guarded on the source fields so writing them back doesn't loop
	args.cleanup.push(
		args.update$.subscribe(([state, prev]) => {
			if (
				state.draft !== prev.draft ||
				state.yamlValid !== prev.yamlValid ||
				state.mode !== prev.mode ||
				state.saved !== prev.saved ||
				state.sensitiveOmitted !== prev.sensitiveOmitted ||
				state.newId !== prev.newId ||
				state.newDisplayName !== prev.newDisplayName
			) {
				set(deriveComputed(state))
			}
		}),
	)

	if (input.kind === 'global') {
		args.cleanup.push(
			SettingsClient.globalSettings$.subscribe((raw) => {
				// the server denies the watch when the user lacks global-settings read access (e.g. stale perms after an
				// rbac change); refetching the logged-in user makes the route re-gate correctly
				if (raw && typeof raw === 'object' && 'code' in raw) {
					set({ denied: true })
					RbacClient.handlePermissionDenied(raw as RBAC.PermissionDeniedResponse)
					return
				}
				const settings = raw as SETTINGS.GlobalSettingsInput
				const state = get()
				if (state.draft === undefined || state.saved === undefined) {
					set({ denied: false, saved: settings, base: settings, draft: state.draft ?? settings })
					return
				}
				const rebased = rebaseGlobalDraft(state, settings)
				set({ denied: false, saved: settings, ...rebased })
				if (rebased.draft !== state.draft) state.reset$.next()
			}),
		)
	}

	if (input.kind === 'server') {
		void loadServerSettings(get, (p) => set(p), input.serverId, { seedDraft: true })
	}

	if (input.kind === 'plugin') {
		// what the plugin schema validates against lives outside this frame, so a change there re-derives it
		const rederive = () => set(deriveComputed(get()))
		args.cleanup.push(SettingsClient.PublicSettingsStore.subscribe(rederive), PluginsClient.Store.subscribe(rederive))
		void loadPluginSettings(get, (p) => set(p), input.pluginId, { seedDraft: true })
	}

	set(deriveComputed(get()))
}

async function loadServerSettings(
	get: () => SettingsEditor,
	set: (p: Partial<SettingsEditor>) => void,
	serverId: string,
	opts: { seedDraft: boolean },
) {
	const res = await RPC.orpc.settings.admin.getRawSettings.call({ serverId })
	if (!res || res.code !== 'ok') {
		set({ loading: false, loadFailed: res?.code ?? 'error' })
		return
	}
	const schema = res.sensitiveOmitted ? SETTINGS.ServerSettingsNoConnectionsSchema : SETTINGS.ServerSettingsSchema
	const settings = toEditShape(schema, res.settings)
	set({ loading: false, loadFailed: null, sensitiveOmitted: res.sensitiveOmitted, saved: settings })
	if (opts.seedDraft && get().draft === undefined) set({ draft: settings })
}

// Carries a save made elsewhere into the draft at every leaf the draft has not changed, so the form shows it and a
// save leaves it in place. A leaf the draft has changed keeps its edit and its base, so saving it is refused as stale.
// In YAML mode the buffer, not the draft, is what gets saved, so nothing moves and every leaf it differs on is refused.
function rebaseGlobalDraft(state: SettingsEditor, next: SETTINGS.GlobalSettingsInput): Pick<SettingsEditor, 'draft' | 'base'> {
	if (state.mode === 'yaml') return { draft: state.draft, base: state.base }
	let draft = state.draft
	let base = state.base
	for (const c of Obj.diffLeafSegments(withCommentsMap(state.saved), withCommentsMap(next))) {
		const current = Obj.valueAtSegments(draft, c.segments)
		const untouched = Obj.jsonEqual(current, c.from)
		if (!untouched && !Obj.jsonEqual(current, c.to)) continue
		if (base === state.base) base = Obj.deepClone(base)
		SETTINGS.applySettingMutation(base, c.segments, c.to)
		if (!untouched) continue
		if (draft === state.draft) draft = Obj.deepClone(draft)
		SETTINGS.applySettingMutation(draft, c.segments, c.to)
	}
	return { draft, base }
}

// the leaves a global settings save writes, each with the value it was edited from
function globalSaveChanges(state: SettingsEditor, value: any): SETTINGS.GlobalSettingsChange[] {
	const next = nextEncoded(state, value)
	return Obj.diffLeafSegments(withCommentsMap(state.saved), withCommentsMap(next)).map((c) => ({
		path: c.segments,
		from: Obj.valueAtSegments(state.base, c.segments),
		to: c.to,
	}))
}

// After a save, the saved value becomes the baseline at once, so the save ends without waiting for the reload. The
// reload then replaces it with the server-normalized value, and re-seeds the draft only if no edits landed meanwhile.
async function refreshBaseline(
	s: Zus.StoreApi<SettingsEditor>,
	stateAtSave: SettingsEditor,
	savedValue: unknown,
	reload: () => Promise<void>,
) {
	try {
		s.setState({ saved: editSchema(stateAtSave).encode(savedValue) })
	} catch {
		// unencodable: the baseline waits for the reload instead
	}
	await reload()
	const cur = s.getState()
	if (cur.draft === stateAtSave.draft && cur.saved !== undefined) {
		s.setState({ draft: cur.saved })
		cur.reset$.next()
	}
}

async function loadPluginSettings(
	get: () => SettingsEditor,
	set: (p: Partial<SettingsEditor>) => void,
	pluginId: string,
	opts: { seedDraft: boolean },
) {
	const res = await RPC.orpc.plugins.getSettings.call({ pluginId })
	if (!res || res.code !== 'ok') {
		set({ loading: false, loadFailed: res?.code ?? 'error' })
		return
	}
	const manifest = PluginsClient.Store.getState().manifests[pluginId]
	const raw: PluginDraft = { config: res.config, commands: res.commands }
	if (Object.keys(res.comments).length > 0) raw[SETTINGS.COMMENTS_KEY] = res.comments
	// stored as given, so fields the schema prefaults may be missing; normalized like the draft it is diffed against
	const settings = manifest ? toEditShape(pluginShapeSchema(manifest), raw) : raw
	set({ loading: false, loadFailed: null, saved: settings })
	if (opts.seedDraft && get().draft === undefined) set({ draft: settings })
}

export const frame = frameManager.createFrame<Types>({
	name: 'settingsEditor',
	setup,
	createKey: (frameId, input) => ({
		frameId,
		kind: input.kind,
		serverId: input.kind === 'server' ? input.serverId : undefined,
		pluginId: input.kind === 'plugin' ? input.pluginId : undefined,
		pageId: input.pageId,
		nonce: input.kind === 'new-server' ? input.nonce : undefined,
	}),
})

export namespace Sel {
	export const schema = editSchema

	// what a section's shell renders from, leaving out everything an edit changes, so an edit re-renders only the
	// fields it touches. Pair with Zus.useShallow.
	export function sectionView(s: SettingsEditor) {
		return {
			kind: s.kind,
			pluginId: s.pluginId,
			sensitiveOmitted: s.sensitiveOmitted,
			mode: s.mode,
			saved: s.saved,
			ready: s.draft !== undefined,
			loading: s.loading,
			loadFailed: s.loadFailed,
			denied: s.denied,
			form: s.form,
			reset$: s.reset$,
		}
	}
	export const dirty = (s: SettingsEditor) =>
		s.kind === 'new-server' ? !s.created && (s.newId.trim().length > 0 || s.newDisplayName.trim().length > 0) : s.changes.length > 0
	// DOM anchor prefix matching what SettingsForm emits for this section
	export function idPrefix(s: Pick<SettingsEditor, 'kind' | 'serverId' | 'pluginId'>) {
		switch (s.kind) {
			case 'global':
				return 'setting:'
			case 'server':
				return `setting:server:${s.serverId}:`
			case 'new-server':
				return 'setting:server:__new__:'
			case 'plugin':
				return `setting:plugin:${s.pluginId}:`
			default:
				assertNever(s.kind)
		}
	}

	// collapses the new-server form once its save lands (the created server then renders as a regular section via the
	// public-settings watch)
	export function newServerCreated(...states: SettingsEditor[]) {
		return states.some((s) => s.kind === 'new-server' && s.created)
	}

	export function anyDirty(...states: SettingsEditor[]) {
		return states.some(dirty)
	}

	// the anchor ids of every setting the drafts carry a comment on, plus each ancestor section and group, so the TOC
	// can mark the way down to a comment. Sorted, so unchanged sets compare equal by value.
	export function commentedAnchorIds(...states: SettingsEditor[]): string[] {
		const ids = new Set<string>()
		for (const s of states) {
			if (s.kind === 'new-server' || s.kind === 'plugin') continue
			const prefix = idPrefix(s)
			const comments: Record<string, string> | undefined = s.draft?.[SETTINGS.COMMENTS_KEY]
			for (const path of Object.keys(comments ?? {})) {
				const segs = path.split('.')
				for (let i = 1; i <= segs.length; i++) ids.add(prefix + segs.slice(0, i).join('.'))
				if (s.kind === 'global') {
					const group = GLOBAL_SETTINGS_GROUPS.find((g) => !g.passthrough && g.keys.includes(segs[0]))
					if (group) ids.add(`${prefix}group:${group.slug}`)
				}
			}
		}
		return Array.from(ids).sort()
	}

	// changes only when a section finishes loading, fails, or is denied, so a page can react to sections mounting
	// without re-rendering on every edit
	export function loadedSignature(...states: SettingsEditor[]): string {
		let sig = ''
		for (const s of states) sig += s.draft !== undefined || s.loadFailed !== null || s.denied ? '1' : '0'
		return sig
	}

	// what the shared save panel shows about each section. Only GUI-mode sections route through the panel; YAML mode
	// saves inline. A new-server section counts as one pending change while open.
	export function panelSections(...states: SettingsEditor[]) {
		return states.map((s) => {
			const gui = s.mode === 'gui'
			return {
				kind: s.kind,
				serverId: s.serverId,
				pluginId: s.pluginId,
				newDisplayName: s.newDisplayName,
				changedCount: !gui ? 0 : s.kind === 'new-server' ? (s.created ? 0 : 1) : s.changes.length,
				changedPaths: gui ? changedSettingPaths(s.changes) : NO_PATHS,
				issueCount: s.issues.length,
				valid: s.valid,
				saving: s.saving,
				created: s.created,
			}
		})
	}

	export function globalDraft(...states: SettingsEditor[]): any {
		return states.find((s) => s.kind === 'global')?.draft
	}

	// the per-section editor modes the table of contents keys off: a YAML-mode section renders no per-field anchors,
	// so it collapses to a single leaf there
	export function tocModes(...states: SettingsEditor[]) {
		const serverModes: Record<string, 'gui' | 'yaml'> = {}
		const pluginModes: Record<string, 'gui' | 'yaml'> = {}
		let globalMode: 'gui' | 'yaml' = 'gui'
		let newServerMode: 'gui' | 'yaml' = 'gui'
		let creatingServer = false
		for (const s of states) {
			switch (s.kind) {
				case 'server':
					serverModes[s.serverId!] = s.mode
					break
				case 'plugin':
					pluginModes[s.pluginId!] = s.mode
					break
				case 'global':
					globalMode = s.mode
					break
				case 'new-server':
					newServerMode = s.mode
					creatingServer = !s.created
					break
				default:
					assertNever(s.kind)
			}
		}
		return { serverModes, pluginModes, globalMode, newServerMode, creatingServer }
	}
}

// changed paths outside the user's write grant: the client-side mirror of the server's enforcement (see
// settings.server.ts). Kept out of frame state because it depends on the (possibly role-simulated) client perms.
// A comment change is checked, and reported, at the setting it annotates.
export function deniedSettingPaths(state: SettingsEditor, perms: RBAC.Permission[]): string[] {
	return deniedAmong(state, changedSettingPaths(state.changes), perms)
}

export function changedSettingPaths(changes: Obj.LeafChange[]): string[] {
	return Array.from(new Set(changes.map((c) => SETTINGS.settingPathForChange(c.path))))
}

export function deniedAmong(target: Pick<SettingsEditor, 'kind' | 'serverId'>, changed: string[], perms: RBAC.Permission[]): string[] {
	// a plugin section is only rendered for someone who may manage plugins, which covers all of it
	if (target.kind === 'new-server' || target.kind === 'plugin') return NO_PATHS
	if (target.kind === 'global') {
		const access = RBAC.globalSettingsWriteAccess(perms)
		if (access.kind === 'all') return NO_PATHS
		return changed.filter((p) => !RBAC.settingsPathAllowed(access, p))
	}
	// connections paths are gated by write-sensitive, not by path grants; a sensitive user's connection edits are always
	// allowed (and connections can't appear in the diff at all without it, since they're redacted on read)
	const write = RBAC.serverSettingsWriteAccess(perms, target.serverId!, RBAC.NO_SCOPED_SERVERS)
	if (write.kind === 'all') return NO_PATHS
	const sensitive = RBAC.canWriteSensitiveServerSettings(perms, target.serverId!, RBAC.NO_SCOPED_SERVERS)
	const isConnection = (p: string) => p === 'connections' || p.startsWith('connections.')
	const paths = changed.filter((p) => !(sensitive && isConnection(p)))
	if (write.kind === 'none') return paths
	return paths.filter((p) => !isConnection(p)).filter((p) => !RBAC.settingsPathAllowed(write, p))
}

export namespace Actions {
	function store(stores: KeyProp) {
		return Zus.resolveStore<SettingsEditor>(stores.settingsEditor)
	}

	export function setDraft(stores: KeyProp, draft: any) {
		store(stores).setState({ draft })
	}

	export function setYamlValid(stores: KeyProp, yamlValid: any) {
		store(stores).setState({ yamlValid })
	}

	export function setNewServerFields(stores: KeyProp, fields: { id?: string; displayName?: string }) {
		store(stores).setState({
			...(fields.id !== undefined ? { newId: fields.id } : {}),
			...(fields.displayName !== undefined ? { newDisplayName: fields.displayName } : {}),
		})
	}

	export function setMode(stores: KeyProp, next: 'gui' | 'yaml') {
		const s = store(stores)
		const state = s.getState()
		if (state.mode === next) return
		if (next === 'yaml') {
			// seed the YAML editor's notion of validity from the current gui draft
			const parsed = state.draft !== undefined ? editSchema(state).safeParse(state.draft) : undefined
			s.setState({ mode: 'yaml', yamlValid: parsed?.success ? parsed.data : null })
		} else {
			if (state.yamlValid !== null) {
				// carry YAML edits back into the gui draft (re-encode to the input shape); reset$ makes the gui re-read
				const enc = editSchema(state).encode(state.yamlValid)
				s.setState({ mode: 'gui', draft: enc })
				state.reset$.next()
			} else {
				s.setState({ mode: 'gui' })
			}
		}
	}

	export function resetDraft(stores: KeyProp) {
		const s = store(stores)
		const state = s.getState()
		if (state.kind === 'new-server') {
			s.setState({
				draft: Obj.deepClone(state.saved),
				yamlValid: Obj.deepClone(state.saved),
				newId: '',
				newDisplayName: '',
			})
			state.reset$.next()
			return
		}
		if (state.saved === undefined) return
		s.setState({ draft: state.saved, base: state.saved })
		state.reset$.next()
	}

	export async function save(stores: KeyProp): Promise<boolean> {
		const s = store(stores)
		const state = s.getState()
		const value = validValue(state)
		if (value === null || state.saving) return false
		try {
			s.setState({ saving: true })
			switch (state.kind) {
				case 'global': {
					const changes = globalSaveChanges(state, value)
					const res = await RPC.orpc.settings.global.updateSettings.call({ changes })
					if (!res) return false
					if (res.code === 'err:permission-denied') {
						RbacClient.handlePermissionDenied(res)
						return false
					}
					if (res.code === 'err:invalid-settings' || res.code === 'err:repeat-ruleset-in-use') {
						toast.error(...tr.toast(SETTINGS_Msgs.invalid(res.message)))
						return false
					}
					if (res.code === 'err:stale') {
						toast.error(...tr.toast(SETTINGS_Msgs.staleSave(res.paths)))
						return false
					}
					// the leaves just written are no longer edits made against an older version, whichever mode wrote them
					const base = Obj.deepClone(s.getState().base)
					for (const c of changes) SETTINGS.applySettingMutation(base, c.path, c.to)
					s.setState({ base })
					// the watchSettings subscription delivers the new baseline; the draft is left as-is and rediffs to clean
					toast(...tr.toast(SETTINGS_Msgs.saved()))
					return true
				}
				case 'server': {
					const res = await RPC.orpc.settings.admin.updateRawSettings.call({ serverId: state.serverId!, settings: value })
					if (!res) return false
					if (res.code === 'err:permission-denied') {
						RbacClient.handlePermissionDenied(res)
						return false
					}
					if (res.code === 'err:invalid-settings' || res.code === 'err:unknown-repeat-ruleset') {
						toast.error(...tr.toast(SETTINGS_Msgs.invalid(res.message)))
						return false
					}
					if (res.code === 'err:server-not-found') {
						toast.error(...tr.toast(SETTINGS_Msgs.serverNotFound()))
						return false
					}
					toast(...tr.toast(SETTINGS_Msgs.serverSettingsSaved()))
					const serverId = state.serverId!
					refreshBaseline(s, state, value, () =>
						loadServerSettings(
							() => s.getState(),
							(p) => s.setState(p),
							serverId,
							{ seedDraft: false },
						),
					).catch(console.error)
					return true
				}
				case 'plugin': {
					// stored in the input shape, like global settings
					const draft = editSchema(state).encode(value) as PluginDraft
					const res = await RPC.orpc.plugins.updateSettings.call({
						pluginId: state.pluginId!,
						config: draft.config,
						commands: draft.commands,
						// absent means none, which must clear what is stored
						comments: draft[SETTINGS.COMMENTS_KEY] ?? {},
					})
					if (!res) return false
					if (res.code === 'err:permission-denied') {
						RbacClient.handlePermissionDenied(res)
						return false
					}
					if (res.code === 'err:invalid-config') {
						toast.error(...tr.toast(SETTINGS_Msgs.invalid(res.message)))
						return false
					}
					if (res.code !== 'ok') {
						toast.error(tr.text(PLUGINS_Msgs.actionFailed()))
						return false
					}
					const name = PluginsClient.Store.getState().plugins.find((p) => p.id === state.pluginId)?.name ?? state.pluginId!
					toast(tr.text(PLUGINS_Msgs.configSaved(name)))
					const pluginId = state.pluginId!
					refreshBaseline(s, state, value, () =>
						loadPluginSettings(
							() => s.getState(),
							(p) => s.setState(p),
							pluginId,
							{ seedDraft: false },
						),
					).catch(console.error)
					return true
				}
				case 'new-server': {
					if (!SS.ServerIdSchema.safeParse(state.newId).success || !state.newDisplayName.trim()) return false
					const res = await RPC.orpc.settings.admin.createServer.call({
						id: state.newId,
						displayName: state.newDisplayName.trim(),
						settings: value,
					})
					if (!res) return false
					if (res.code === 'err:permission-denied') {
						RbacClient.handlePermissionDenied(res)
						return false
					}
					if (res.code === 'err:server-already-exists') {
						toast.error(...tr.toast(SETTINGS_Msgs.serverIdTaken()))
						return false
					}
					if (res.code === 'err:invalid-settings' || res.code === 'err:unknown-repeat-ruleset') {
						toast.error(...tr.toast(SETTINGS_Msgs.invalid(res.message)))
						return false
					}
					toast(...tr.toast(SETTINGS_Msgs.serverCreated()))
					s.setState({ created: true })
					return true
				}
			}
		} finally {
			s.setState({ saving: false })
		}
	}
}
