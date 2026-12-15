import * as Icons from 'lucide-react'
import React from 'react'

import { Button } from '@/components/ui/button'
import { useAlertDialog } from '@/components/ui/lazy-alert-dialog'
import { frameManager } from '@/frames/frame-manager'
import * as SettingsEditorFrame from '@/frames/settings-editor.frame'
import * as Obj from '@/lib/object-utils'
import * as RSel from '@/lib/reselect'
import { assertNever } from '@/lib/type-guards'
import * as Zus from '@/lib/zustand'
import * as SETTINGS_Msgs from '@/messages/settings.messages'
import * as SETTINGS from '@/models/settings.models'
import { useZIndex, ZI_OFFSETS } from '@/models/zindex.models'
import { tr } from '@/systems/messages.client'
import * as PluginsClient from '@/systems/plugins.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsNav from '@/systems/settings-nav.client'
import * as SettingsClient from '@/systems/settings.client'

// A single Save/Reset control panel shared by every editable settings section (global settings, each server, the
// new-server form and each plugin). Sections are settings-editor frame instances; the panel derives everything it shows straight from
// their stores, and commits every dirty GUI-mode section on Save (JSON mode keeps its own inline toolbar).

// display a change value with secrets masked, which the schema decides (see SETTINGS.maskSecretSettingValue)
function displaySettingValue(path: string, v: unknown): string {
	const masked = SETTINGS.maskSecretSettingValue(path, v)
	return masked === SETTINGS.SECRET_SETTING_MASK ? masked : formatChangeValue(masked)
}

// one detailed change within a changed setting. `maskPath` is its dotted path with array indices, for secret masking.
type ChangeRow = { key: string; path: string; maskPath: string; comment: boolean; change: Obj.DetailedChange }

function changeRows(changes: Obj.LeafChange[]): ChangeRow[] {
	const rows: ChangeRow[] = []
	for (const c of changes) {
		const comment = c.path.startsWith(SETTINGS.COMMENTS_KEY + '.')
		const base = SETTINGS.settingPathForChange(c.path)
		for (const change of Obj.diffDetailed(c.from, c.to)) {
			let path = base
			let maskPath = c.path
			for (const step of change.path) {
				if ('key' in step) {
					path += `.${step.key}`
					maskPath += `.${step.key}`
				} else {
					path += step.id === undefined ? `[#${step.index + 1}]` : `[${step.id}]`
					maskPath += `.${step.index}`
				}
			}
			rows.push({ key: `${maskPath}:${change.kind}`, path, maskPath, comment, change })
		}
	}
	return rows
}

export function SettingsChangeList({ changes }: { changes: Obj.LeafChange[] }) {
	return (
		<div className="max-h-[50vh] space-y-2 overflow-y-auto text-sm">
			{changeRows(changes).map((row) => (
				<div key={row.key} className="border-b pb-1.5 last:border-0">
					<code className="text-xs text-muted-foreground ltr-isolate">
						<SettingPath path={row.path} />
					</code>
					{row.comment && <span className="ms-1 text-xs text-muted-foreground">({tr.text(SETTINGS_Msgs.commentChange())})</span>}
					<ChangeDetail row={row} />
				</div>
			))}
		</div>
	)
}

// a long path wraps after a dot or before a bracket, rather than inside a key
function SettingPath({ path }: { path: string }) {
	let prefix = ''
	return path.split(/(?<=\.)|(?=\[)/).map((part) => {
		const first = prefix === ''
		prefix += part
		return (
			<React.Fragment key={prefix}>
				{!first && <wbr />}
				{part}
			</React.Fragment>
		)
	})
}

function ChangeDetail({ row }: { row: ChangeRow }) {
	const change = row.change
	switch (change.kind) {
		case 'changed':
			return (
				// two columns, so a long value wraps inside its own side rather than pushing the other onto a new line
				<div className="mt-0.5 grid grid-cols-[fit-content(50%)_auto_minmax(0,1fr)] items-start gap-2">
					<span className="text-muted-foreground line-through wrap-anywhere">{displaySettingValue(row.maskPath, change.from)}</span>
					<Icons.ArrowRight className="mt-1 h-3 w-3 shrink-0 text-muted-foreground rtl:-scale-x-100" />
					<span className="wrap-anywhere">{displaySettingValue(row.maskPath, change.to)}</span>
				</div>
			)
		case 'added':
			return (
				<div className="mt-0.5 flex flex-wrap items-center gap-2">
					<span className="text-xs font-medium text-added">{tr.text(SETTINGS_Msgs.changeAdded())}</span>
					<span className="wrap-anywhere">{displaySettingValue(row.maskPath, change.value)}</span>
				</div>
			)
		case 'removed':
			return (
				<div className="mt-0.5 flex flex-wrap items-center gap-2">
					<span className="text-xs font-medium text-removed">{tr.text(SETTINGS_Msgs.changeRemoved())}</span>
					<span className="text-muted-foreground line-through wrap-anywhere">{displaySettingValue(row.maskPath, change.value)}</span>
				</div>
			)
		case 'moved': {
			const last = change.path[change.path.length - 1]
			const to = last && 'index' in last ? last.index : 0
			return (
				<div className="mt-0.5 flex flex-wrap items-center gap-2">
					<span className="text-xs font-medium text-moved">{tr.text(SETTINGS_Msgs.changeMoved(change.fromIndex + 1, to + 1))}</span>
					<span className="wrap-anywhere">{displaySettingValue(row.maskPath, change.value)}</span>
				</div>
			)
		}
		default:
			assertNever(change)
	}
}

type PanelSection = ReturnType<typeof SettingsEditorFrame.Sel.panelSections>[number]

// what the panel needs to know about one section
type SectionView = {
	key: SettingsEditorFrame.Key
	summary: PanelSection
	label: string
	deniedIds: string[]
}

// one save panel is mounted at a time, so one cache serves it
const selectPanelSections = RSel.deepStable(SettingsEditorFrame.Sel.panelSections)

function sectionLabel(summary: PanelSection, serverNames: Map<string, string>, pluginNames: Map<string, string>): string {
	switch (summary.kind) {
		case 'global':
			return tr.text(SETTINGS_Msgs.globalSettings())
		case 'server':
			return serverNames.get(summary.serverId!) ?? summary.serverId!
		case 'new-server':
			return summary.newDisplayName.trim() || tr.text(SETTINGS_Msgs.newManagedServer())
		case 'plugin':
			return pluginNames.get(summary.pluginId!) ?? summary.pluginId!
		default:
			assertNever(summary.kind)
	}
}

export function SettingsSavePanel({
	sectionKeys,
	onDiscardNewServer,
}: {
	sectionKeys: SettingsEditorFrame.Key[]
	onDiscardNewServer: () => void
}) {
	const openDialog = useAlertDialog()
	const zIndex = useZIndex(ZI_OFFSETS.STICKYGROUP_CEILING)
	const summaries = Zus.useStore(...sectionKeys, selectPanelSections)
	const perms = RbacClient.useSuspendableLoggedInUserPerms()
	const servers = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.servers)
	const plugins = Zus.useStore(PluginsClient.Store, (s) => s.plugins)

	const sections: SectionView[] = React.useMemo(() => {
		const nameById = new Map((servers ?? []).map((s) => [s.id, s.displayName]))
		const pluginNameById = new Map(plugins.map((p) => [p.id, p.name]))
		return sectionKeys.map((key, i): SectionView => {
			const summary = summaries[i]
			const prefix = SettingsEditorFrame.Sel.idPrefix(summary)
			const deniedIds = SettingsEditorFrame.deniedAmong(summary, summary.changedPaths, perms).map((p) => `${prefix}${p}`)
			return { key, summary, label: sectionLabel(summary, nameById, pluginNameById), deniedIds }
		})
	}, [sectionKeys, summaries, perms, servers, plugins])

	let totalChanges = 0
	let totalErrors = 0
	let totalDenied = 0
	let anyInvalid = false
	let anySaving = false
	for (const s of sections) {
		totalErrors += s.summary.issueCount
		if (s.summary.changedCount === 0) continue
		totalChanges += s.summary.changedCount
		totalDenied += s.deniedIds.length
		if (!s.summary.valid) anyInvalid = true
		if (s.summary.saving) anySaving = true
	}

	// cycles through the fields currently flagged with a validation error (document order); each step navigates the
	// anchor so the target scrolls into view and picks up the fragment highlight
	const errIdx = React.useRef(-1)
	function navigateErrors(dir: 1 | -1) {
		const els = Array.from(document.querySelectorAll<HTMLElement>('main [data-settings-error]'))
		if (els.length === 0) return
		errIdx.current = (errIdx.current + dir + els.length) % els.length
		const el = els[errIdx.current]
		if (el.id) SettingsNav.navigateToAnchor(el.id)
	}

	// cycles through the fields whose pending changes fall outside the user's write grant. A denied change path is a
	// diff leaf, which can sit below the field that renders it (e.g. inside an override widget), so walk up the dotted
	// path until an anchored element exists.
	const deniedIdx = React.useRef(-1)
	function navigateDenied(dir: 1 | -1) {
		const ids = sections.flatMap((s) => s.deniedIds)
		if (ids.length === 0) return
		deniedIdx.current = (deniedIdx.current + dir + ids.length) % ids.length
		let cur = ids[deniedIdx.current]
		while (!document.getElementById(cur)) {
			const i = cur.lastIndexOf('.')
			if (i === -1) return
			cur = cur.slice(0, i)
		}
		SettingsNav.navigateToAnchor(cur)
	}

	async function handleSave() {
		const dirty = sections.filter((s) => s.summary.changedCount > 0)
		if (dirty.length === 0 || dirty.some((s) => !s.summary.valid || s.deniedIds.length > 0)) return
		const msg = tr.confirm(SETTINGS_Msgs.confirmSaveAll())
		const result = await openDialog({
			title: msg.title,
			content: (
				<div className="space-y-4">
					{dirty.map((s) => (
						<div key={SettingsEditorFrame.Sel.idPrefix(s.summary)}>
							{dirty.length > 1 && <p className="mb-1 text-sm font-semibold">{s.label}</p>}
							<SettingsChangeList changes={frameManager.getState(s.key)?.changes ?? []} />
						</div>
					))}
				</div>
			),
			size: 'wide',
			buttons: [{ id: 'save', label: msg.confirmLabel }],
		})
		if (result === 'save') {
			await Promise.all(dirty.map((s) => SettingsEditorFrame.Actions.save({ settingsEditor: s.key })))
		}
	}

	// an unsaved new-server section has no baseline to fall back to, so resetting it means closing the form outright
	function handleReset() {
		for (const s of sections) {
			if (s.summary.kind === 'new-server') {
				if (!s.summary.created) onDiscardNewServer()
			} else if (s.summary.changedCount > 0) {
				SettingsEditorFrame.Actions.resetDraft({ settingsEditor: s.key })
			}
		}
	}

	// the panel must stay reachable while multiple errors need chasing down, even with nothing to save yet
	const visible = totalChanges > 0 || totalErrors > 1

	// The wrapper stays mounted so showing the panel never flips <main>'s :last-child state. A flip restyles every
	// descendant that any `:last-child X` rule could match (docs/developers/style-invalidation.md).
	return (
		<div className="contents">
			{visible && (
				<div
					style={{ zIndex }}
					className="fixed bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-3 rounded-lg border bg-background px-4 py-2 shadow-lg"
				>
					{totalErrors > 0 && (
						<span className="flex items-center gap-0.5 text-sm font-medium text-destructive">
							<Icons.CircleAlert className="me-1 h-4 w-4" />
							{tr.text(SETTINGS_Msgs.errorCount(totalErrors))}
							<Button
								variant="ghost"
								size="icon"
								className="ms-1 h-6 w-6 text-destructive"
								title={tr.text(SETTINGS_Msgs.previousError())}
								onClick={() => navigateErrors(-1)}
							>
								<Icons.ChevronUp className="h-4 w-4" />
							</Button>
							<Button
								variant="ghost"
								size="icon"
								className="h-6 w-6 text-destructive"
								title={tr.text(SETTINGS_Msgs.nextError())}
								onClick={() => navigateErrors(1)}
							>
								<Icons.ChevronDown className="h-4 w-4" />
							</Button>
						</span>
					)}
					{totalDenied > 0 && (
						<span
							className="flex items-center gap-0.5 text-sm font-medium text-warn"
							title={tr.text(SETTINGS_Msgs.deniedChangesHint())}
						>
							<Icons.ShieldAlert className="me-1 h-4 w-4" />
							{tr.text(SETTINGS_Msgs.deniedCount(totalDenied))}
							<Button
								variant="ghost"
								size="icon"
								className="ms-1 h-6 w-6 text-warn"
								title={tr.text(SETTINGS_Msgs.previousDeniedChange())}
								onClick={() => navigateDenied(-1)}
							>
								<Icons.ChevronUp className="h-4 w-4" />
							</Button>
							<Button
								variant="ghost"
								size="icon"
								className="h-6 w-6 text-warn"
								title={tr.text(SETTINGS_Msgs.nextDeniedChange())}
								onClick={() => navigateDenied(1)}
							>
								<Icons.ChevronDown className="h-4 w-4" />
							</Button>
						</span>
					)}
					<span className="text-sm [&_strong]:font-medium">{tr.richText(SETTINGS_Msgs.changedCount(totalChanges))}</span>
					<Button variant="outline" size="sm" onClick={handleReset}>
						{tr.text(SETTINGS_Msgs.reset())}
					</Button>
					<Button variant="primary" size="sm" disabled={anyInvalid || anySaving || totalDenied > 0} onClick={handleSave}>
						{anySaving ? tr.text(SETTINGS_Msgs.saving()) : tr.text(SETTINGS_Msgs.save())}
					</Button>
				</div>
			)}
		</div>
	)
}

function formatChangeValue(v: unknown): string {
	if (v === undefined) return '(unset)'
	if (v === null) return 'null'
	if (typeof v === 'string') return v === '' ? '(empty)' : v
	if (typeof v === 'boolean' || typeof v === 'number') return String(v)
	const s = JSON.stringify(v)
	return s.length > 200 ? s.slice(0, 200) + '…' : s
}
