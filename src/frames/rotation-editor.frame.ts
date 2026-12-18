import * as LayerQueuePrt from '@/frame-partials/layer-queue.partial'
import * as ListHostPrt from '@/frame-partials/list-host.partial'
import type * as FRM from '@/lib/frame'
import * as Rx from '@/lib/rxjs'
import { toast } from '@/lib/toast'
import { assertNever } from '@/lib/type-guards'
import * as Zus from '@/lib/zustand'
import * as ROT_Msgs from '@/messages/rotations.messages'
import * as LL from '@/models/layer-list.models'
import * as LQY from '@/models/layer-queries.models'
import type * as LTag from '@/models/layer-tags.models'
import * as L from '@/models/layer.models'
import * as RRS from '@/models/repeat-rulesets.models'
import type * as RFMT from '@/models/rotation-format.models'
import * as ROT from '@/models/rotations.models'
import * as SETTINGS from '@/models/settings.models'
import * as UP from '@/models/user-presence.models'
import * as Clipboard from '@/systems/clipboard.client'
import * as LayerQueriesClient from '@/systems/layer-queries.client'
import { tr } from '@/systems/messages.client'
import * as RotationClient from '@/systems/rotation.client'
import * as SettingsClient from '@/systems/settings.client'
import * as UPClient from '@/systems/user-presence.client'

import { frameManager } from './frame-manager'

// The list host for one rotation's page: the shared draft of its items (edited with the queue's list editor) and the
// statuses shown on them. A rotation has no server, so it has no match history, and the catalog stands in for a
// server's settings; its repeat rules are those of its ruleset.
//
// A rotation that has not been created yet (rotationId null) has a list only this client holds, and keeps the details
// it will be created with in newDetails until Create sends both.
//
// The draft can also be edited as text, in either exchange format. Each pause in typing reads the text, and once
// every line of it can be used, replaces the whole draft with what it reads. Only text the user typed or opened is ever
// applied, so showing the text never writes to the draft. The text follows changes made to the draft some other way,
// such as another editor's edit, except while it holds typing that has not been applied yet.

export type Input = { rotationId: ROT.RotationId | null }

export type NewDetails = Pick<ROT.NewRotation, 'id' | 'name' | 'description' | 'repeatRulesetId' | 'tags'>

export type View = 'builder' | RFMT.Format

// a tag label the text names but this SLM does not define: dropped, or mapped onto a configured tag
export type TagChoice = { type: 'drop' } | { type: 'map'; tagId: LTag.TagId }

// what the text reads as, and what keeps it from being applied
export type SourceAnalysis = {
	itemCount: number
	noteCount: number
	parseErrors: RFMT.ParseError[]
	lineErrors: L.RawLayerLine[]
	// labels that match no tag, and those of them without a choice yet
	unmatchedTags: string[]
	unknownTags: string[]
	// still waiting on the layer database
	pending: boolean
}

export type Source = {
	text: string
	// bumped whenever the frame replaces the text, which the editor then takes up
	textSeq: number
	// the text holds what the user typed or opened, rather than what the frame wrote from the draft
	edited: boolean
	analysis: SourceAnalysis | null
}

export type State = ListHostPrt.Store & {
	rotationId: ROT.RotationId | null
	newDetails: NewDetails | null
	view: View
	// the layers panel covers the viewport. Only the text views offer it, so leaving them clears it
	fullscreen: boolean
	source: Source
	tagChoices: ReadonlyMap<string, TagChoice>
	// a file waiting on where its items go
	openedFile: { name: string; text: string } | null
	sourceEdits$: Rx.Subject<string>
	// mutated in place, never rendered: the serialization of the draft that the text last matched, and the analysis
	// in flight
	sourceRuntime: { synced: string; analysis: AbortController | null; pendingEdit: boolean }
}

export type Types = {
	name: 'rotationEditor'
	key: FRM.RawInstanceKey<{ rotationId: ROT.RotationId | null }>
	input: Input
	state: State
}

export type Key = FRM.InstanceKey<Types>
export type KeyProp = { rotationEditor: Key }
export type Frame = FRM.Frame<Types>
// what setup holds as well as what components hold
type StateKey = FRM.InstanceKeyOfState<State>

export function createInput(rotationId: ROT.RotationId | null): Input {
	return { rotationId }
}

export function listHostFor(rotationId: ROT.RotationId | null): LL.ListHost {
	return rotationId === null ? { type: 'new-rotation' } : { type: 'rotation', rotationId }
}

// the configured default, else the ruleset of the default server
function defaultRepeatRulesetId(): RRS.RulesetId | null {
	const settings = SettingsClient.PublicSettingsStore.getState()
	return settings?.defaultRotationRepeatRulesetId ?? settings?.servers.find((server) => server.defaultServer)?.repeatRulesetId ?? null
}

const EDIT_DEBOUNCE_MS = 250

// the format module pulls in the whole `yaml` package, so it is loaded the first time text is shown
let rfmt: typeof RFMT | null = null
let rfmtLoading: Promise<typeof RFMT> | null = null
function loadRfmt() {
	rfmtLoading ??= import('@/models/rotation-format.models').then((mod) => (rfmt = mod))
	return rfmtLoading
}

export const frame: Frame = frameManager.createFrame<Types>({
	name: 'rotationEditor',
	createKey: (frameId, input) => ({ frameId, rotationId: input.rotationId }),
	setup(args) {
		const { rotationId } = args.input
		const listHost = listHostFor(rotationId)
		LayerQueuePrt.initLayerQueue(args, listHost)
		const sourceEdits$ = new Rx.Subject<string>()
		args.set({
			...ListHostPrt.INITIAL,
			rotationId,
			newDetails:
				rotationId === null ? { id: '', name: '', description: null, repeatRulesetId: defaultRepeatRulesetId(), tags: [] } : null,
			listHost,
			settings: { saved: SETTINGS.catalogSettings() },
			view: 'builder',
			fullscreen: false,
			source: { text: '', textSeq: 0, edited: false, analysis: null },
			tagChoices: new Map(),
			openedFile: null,
			sourceEdits$,
			sourceRuntime: { synced: '', analysis: null, pendingEdit: false },
		})
		args.cleanup.push(sourceEdits$, () => args.get().sourceRuntime.analysis?.abort())

		const state$ = Zus.toObservable(args.key, true)
		const list$ = state$.pipe(
			Rx.map(([state]) => LayerQueuePrt.Sel.layerList(state)),
			Rx.distinctUntilChanged(),
		)
		args.cleanup.push(list$.subscribe((list) => args.set({ layerItemsState: LQY.resolveLayerItemsState(list, []) })))
		args.cleanup.push(list$.subscribe(() => syncSourceFromList(args.key)))
		args.cleanup.push(
			sourceEdits$
				.pipe(
					Rx.debounceTime(EDIT_DEBOUNCE_MS),
					Rx.switchMap((text) => Rx.from(analyzeAndApply(args.key, text))),
				)
				.subscribe(),
		)
		// a tag created or renamed elsewhere can resolve a label the text names
		args.cleanup.push(
			Zus.toStream(SettingsClient.PublicSettingsStore, (s) => s?.layerTags, { fireImmediately: false }).subscribe(() => {
				const state = args.get()
				if (state.view !== 'builder') void analyzeAndApply(args.key, state.source.text)
			}),
		)

		const repeatRulesetId$ =
			rotationId === null
				? state$.pipe(Rx.map(([state]) => state.newDetails?.repeatRulesetId ?? null))
				: RotationClient.rotation$(rotationId).pipe(Rx.map((rotation) => rotation?.repeatRulesetId ?? null))
		args.cleanup.push(
			Rx.combineLatest([
				repeatRulesetId$.pipe(Rx.distinctUntilChanged()),
				Zus.toStream(SettingsClient.PublicSettingsStore, SettingsClient.selectRepeatRulesets, { fireImmediately: true }),
			]).subscribe(([repeatRulesetId, rulesets]) => args.set({ repeatRules: [...RRS.rulesFor(rulesets, repeatRulesetId)] })),
		)

		ListHostPrt.initStatuses(args)
	},
})

function store(key: StateKey) {
	return Zus.resolveStore<State>(key)
}

function runtimeOf(key: StateKey) {
	return Zus.getState(key).sourceRuntime
}

function configuredTags() {
	return SettingsClient.PublicSettingsStore.getState()?.layerTags ?? []
}

// whether a rotation that has not been created yet has the details it needs to be created
export function newDetailsComplete(details: NewDetails): boolean {
	return ROT.NameSchema.safeParse(details.name).success && ROT.NewRotationIdSchema.safeParse(details.id).success
}

const NO_NEW_DETAILS: NewDetails = { id: '', name: '', description: null, repeatRulesetId: null, tags: [] }

export namespace Sel {
	// the details of a rotation that has not been created yet; empty for a saved one
	export function newDetails(state: State): NewDetails {
		return state.newDetails ?? NO_NEW_DETAILS
	}
}

export function problemCount(analysis: SourceAnalysis | null): number {
	if (!analysis) return 0
	return analysis.parseErrors.length + analysis.lineErrors.length + analysis.unknownTags.length
}

// the problems that keep the view from being switched and the draft from being saved: those in text the user changed,
// which either would lose
export function blockingProblems(source: Source): number {
	return source.edited ? problemCount(source.analysis) : 0
}

export namespace Sel {
	export const blockingProblemCount = (state: State) => blockingProblems(state.source)
}

function writtenSource(prev: Source, text: string): Source {
	return { text, textSeq: prev.textSeq + 1, edited: false, analysis: null }
}

// replaces the text with the draft when the draft changed some other way than through the text. Typing that has not
// been applied yet is left alone.
function syncSourceFromList(key: StateKey) {
	const state = Zus.getState(key)
	if (state.view === 'builder' || !rfmt) return
	const text = rfmt.serialize(LayerQueuePrt.Sel.layerList(state), state.view, configuredTags())
	const runtime = runtimeOf(key)
	if (text === runtime.synced) return
	if (state.source.edited && (runtime.pendingEdit || problemCount(state.source.analysis) > 0)) return
	runtime.synced = text
	store(key).setState({ source: writtenSource(state.source, text) })
	void analyzeAndApply(key, text)
}

// reads the text and, when every line of it can be used and it says something other than the draft, replaces the
// draft with it
async function analyzeAndApply(key: StateKey, text: string) {
	try {
		await analyzeAndApplyUnsafe(key, text)
	} catch (err) {
		console.error('reading the rotation text failed', err)
	}
}

async function analyzeAndApplyUnsafe(key: StateKey, text: string) {
	// a debounced edit that a file or the draft has since replaced
	if (text !== Zus.getState(key).source.text) return
	const runtime = runtimeOf(key)
	runtime.analysis?.abort()
	const controller = new AbortController()
	runtime.analysis = controller
	runtime.pendingEdit = false
	const mod = rfmt ?? (await loadRfmt())
	const state = Zus.getState(key)
	if (controller.signal.aborted || state.view === 'builder') return
	const format = state.view

	const parsed = format === 'yaml' ? mod.parseYaml(text) : mod.parsePlainText(text)
	const lines = mod.layerLines(parsed)
	const knownIds = lines.flatMap((line) => (line.code === 'ok' ? [line.layer.id] : []))
	const tagLabels = mod.tagLabels(parsed, configuredTags())
	const unmatchedTags = tagLabels.flatMap(({ label, match }) => (match ? [] : [label]))
	const base = {
		itemCount: parsed.items.length,
		noteCount: mod.noteCount(parsed),
		parseErrors: parsed.errors,
		unmatchedTags,
		unknownTags: unmatchedTags.filter((label) => !state.tagChoices.has(label.toLowerCase())),
	}

	let resolved = L.resolveRawLayerLines(lines, true, [])
	if (knownIds.length > 0) {
		store(key).setState({ source: { ...Zus.getState(key).source, analysis: { ...base, lineErrors: resolved.errors, pending: true } } })
		let existence: { id: L.LayerId; exists: boolean }[]
		try {
			existence = await LayerQueriesClient.fetchLayersExist(knownIds, controller.signal)
		} catch (err) {
			if (controller.signal.aborted) return
			throw err
		}
		if (controller.signal.aborted) return
		resolved = L.resolveRawLayerLines(lines, true, existence)
	}
	const analysis: SourceAnalysis = { ...base, lineErrors: resolved.errors, pending: resolved.pending }
	store(key).setState({ source: { ...Zus.getState(key).source, analysis } })
	if (problemCount(analysis) > 0 || analysis.pending || !Zus.getState(key).source.edited) return

	const mapping = new Map<string, LTag.TagId>()
	for (const { label, match } of tagLabels) {
		if (match) {
			mapping.set(label.toLowerCase(), match.id)
			continue
		}
		const choice = state.tagChoices.get(label.toLowerCase())!
		switch (choice.type) {
			case 'map':
				mapping.set(label.toLowerCase(), choice.tagId)
				break
			case 'drop':
				break
			default:
				assertNever(choice)
		}
	}
	const list = LayerQueuePrt.Sel.layerList(Zus.getState(key))
	const items = mod.carryOver(list, mod.toNewItems(parsed, mapping))
	const unknownSource: LL.Source = { type: 'unknown' }
	const next = mod.serialize(
		items.map((item) => LL.createItem(item, unknownSource)),
		format,
		configuredTags(),
	)
	runtime.synced = next
	if (next === mod.serialize(list, format, configuredTags())) return
	await LayerQueuePrt.Actions.dispatch({ queue: key }, { op: 'add', ...LL.placementTarget(list, 'replace'), items }, { undoKey: 'text' })
}

export namespace Actions {
	export function setNewDetails(key: StateKey, patch: Partial<NewDetails>) {
		const newDetails = Zus.getState(key).newDetails
		if (newDetails) store(key).setState({ newDetails: { ...newDetails, ...patch } })
	}

	// Creates a rotation that has not been created yet from its details and its list, applying unread text first.
	// Resolves to whether it was created.
	export async function create(key: StateKey): Promise<boolean> {
		await flushSource(key)
		const state = Zus.getState(key)
		if (!state.newDetails) return false
		return await RotationClient.Actions.create({ ...state.newDetails, items: LayerQueuePrt.Sel.layerList(state) })
	}

	// Shows the draft as text in `view`, or as the list. Leaving text that cannot be applied is refused, since what it
	// says would be lost.
	export async function setView(key: StateKey, view: View) {
		if (view === Zus.getState(key).view) return
		// the analysis may still describe the text from before the last keystrokes
		await flushSource(key)
		const state = Zus.getState(key)
		if (view === state.view || blockingProblems(state.source) > 0) return
		if (view === 'builder') {
			store(key).setState({ view, fullscreen: false })
			return
		}
		const mod = await loadRfmt()
		const text = mod.serialize(LayerQueuePrt.Sel.layerList(Zus.getState(key)), view, configuredTags())
		runtimeOf(key).synced = text
		store(key).setState({ view, source: writtenSource(Zus.getState(key).source, text) })
		void analyzeAndApply(key, text)
	}

	export function setFullscreen(key: StateKey, fullscreen: boolean) {
		store(key).setState({ fullscreen })
	}

	// An edit typed into the text, read once typing pauses. The text stays writable outside editing, so typing starts
	// editing, as Start Editing does.
	export function editSource(key: StateKey, text: string) {
		const state = Zus.getState(key)
		UPClient.Actions.setActivityActive(UP.Trans.editingList(state.listHost), true)
		state.sourceRuntime.pendingEdit = true
		store(key).setState({ source: { ...state.source, text, edited: true } })
		state.sourceEdits$.next(text)
	}

	// Applies the text now rather than after the pause, for a save that must include the last keystrokes. Resolves
	// once blockingProblems describes the current text.
	export async function flushSource(key: StateKey) {
		const state = Zus.getState(key)
		if (state.view === 'builder' || !state.source.edited) return
		await analyzeAndApply(key, state.source.text)
	}

	// Offers a file's items to the draft. An empty draft takes them right away, and otherwise they wait on placeOpenedFile.
	export async function openFile(key: StateKey, file: File) {
		const text = await file.text()
		if (LayerQueuePrt.Sel.layerList(Zus.getState(key)).length === 0) {
			await loadSource(key, text, 'replace')
			return
		}
		store(key).setState({ openedFile: { name: file.name, text } })
	}

	export async function placeOpenedFile(key: StateKey, placement: LL.Placement) {
		const file = Zus.getState(key).openedFile
		if (!file) return
		store(key).setState({ openedFile: null })
		await loadSource(key, file.text, placement)
	}

	export function dismissOpenedFile(key: StateKey) {
		store(key).setState({ openedFile: null })
	}

	// Puts a file's text before, after or in place of the draft's, in the file's format, and shows the result in that
	// format. The draft's text is the text on screen when it is already in that format, so unapplied typing is kept.
	async function loadSource(key: StateKey, fileText: string, placement: LL.Placement) {
		const mod = await loadRfmt()
		const format = mod.detectFormat(fileText)
		const state = Zus.getState(key)
		if (format !== state.view && blockingProblems(state.source) > 0) {
			toast.error(tr.text(ROT_Msgs.switchViewBlocked(blockingProblems(state.source))))
			return
		}
		const current =
			state.view === format ? state.source.text : mod.serialize(LayerQueuePrt.Sel.layerList(state), format, configuredTags())
		let text: string
		switch (placement) {
			case 'replace':
				text = fileText
				break
			case 'start':
				text = joinText(fileText, current)
				break
			case 'end':
				text = joinText(current, fileText)
				break
			default:
				assertNever(placement)
		}
		state.sourceRuntime.pendingEdit = false
		store(key).setState({ view: format, source: { text, textSeq: state.source.textSeq + 1, edited: true, analysis: null } })
		await analyzeAndApply(key, text)
	}

	// 'create' makes the tag right away, after which the label matches it
	export async function chooseTag(key: StateKey, label: string, choice: TagChoice | { type: 'create' }) {
		UPClient.Actions.setActivityActive(UP.Trans.editingList(Zus.getState(key).listHost), true)
		let resolved: TagChoice
		if (choice.type === 'create') {
			const created = await RotationClient.Actions.createLayerTags([label])
			const tagId = created?.get(label.toLowerCase())
			if (!tagId) return
			resolved = { type: 'map', tagId }
		} else {
			resolved = choice
		}
		const state = Zus.getState(key)
		store(key).setState({ tagChoices: new Map(state.tagChoices).set(label.toLowerCase(), resolved) })
		if (state.view !== 'builder') await analyzeAndApply(key, state.source.text)
	}

	export async function copyText(key: StateKey, format: RFMT.Format) {
		await Clipboard.copy(exportText(key, format), tr.text(ROT_Msgs.rotationNoun()))
	}

	export async function downloadText(key: StateKey, format: RFMT.Format) {
		const text = await exportText(key, format)
		const url = URL.createObjectURL(new Blob([text], { type: format === 'yaml' ? 'application/yaml' : 'text/plain' }))
		const a = document.createElement('a')
		a.href = url
		const state = Zus.getState(key)
		a.download = `${state.rotationId ?? (state.newDetails?.id || 'rotation')}.${format === 'yaml' ? 'yaml' : 'cfg'}`
		a.click()
		URL.revokeObjectURL(url)
	}
}

// the draft in `format`, or the text itself when it is shown in that format
async function exportText(key: StateKey, format: RFMT.Format): Promise<string> {
	const state = Zus.getState(key)
	if (state.view === format) return state.source.text
	const mod = await loadRfmt()
	return mod.serialize(LayerQueuePrt.Sel.layerList(state), format, configuredTags())
}

function joinText(first: string, second: string): string {
	if (first.trim().length === 0) return second
	if (second.trim().length === 0) return first
	return first.endsWith('\n') ? first + second : `${first}\n${second}`
}
