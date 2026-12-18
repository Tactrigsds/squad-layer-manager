import { useQuery } from '@tanstack/react-query'
import * as Icons from 'lucide-react'
import React from 'react'

import { BmFlagMultiSelect } from '@/components/bm-flag-picker'
import type { ComboBoxOption } from '@/components/combo-box/combo-box'
import ComboBox from '@/components/combo-box/combo-box'
import ComboBoxMulti from '@/components/combo-box/combo-box-multi'
import { LOADING } from '@/components/combo-box/constants'
import type { ComboBoxGroupingDef } from '@/components/combo-box/options'
import EventFilterSelect from '@/components/event-filter-select'
import { StringEqConfig } from '@/components/filter-card'
import { LayerFilterPicker } from '@/components/history-advanced-editor'
import * as ETO from '@/components/history/event-type-options'
import * as QF from '@/components/history/query-fields'
import PlayerGroupPicker from '@/components/player-group-picker'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import * as TZ from '@/lib/time-zones'
import { assertNever } from '@/lib/type-guards'
import { useDebouncedCommit } from '@/lib/use-debounced-commit'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as F_Msgs from '@/messages/filter.messages'
import * as HistoryMsgs from '@/messages/history.messages'
import * as UI_Msgs from '@/messages/ui.messages'
import * as DSTR from '@/models/destruction.models'
import * as HQ from '@/models/history.models'
import * as L from '@/models/layer.models'
import * as ConfigClient from '@/systems/config.client'
import * as HistoryClient from '@/systems/history.client'
import { tr } from '@/systems/messages.client'
import * as SettingsClient from '@/systems/settings.client'
import * as SubmitChordClient from '@/systems/submit-chord.client'

// The query builder's rail: a scope block every query has (server, time, player, user), then the optional
// fields for the current result type, then a "+ Filter" menu offering the rest.
//
// Which optional fields are listed is the result type's default set, plus anything currently set. A set
// field stays listed after a type switch because the filter itself carries across: the results answer with
// it applied, so the rail has to keep admitting to it.

type Set = (patch: Partial<HQ.Query>) => void

const ANY = '$any'

export default function HistoryQueryBar(props: { draft: HQ.Query; set: Set }) {
	const { draft, set } = props
	// fields "+ Filter" has added that hold no value yet, so nothing else can infer they should be listed
	const [extra, setExtra] = React.useState<readonly QF.FieldKey[]>([])
	// bumped by "clear all", which remounts every row: the time row holds a "custom range" flag that nothing in
	// the query can express, and the text and number inputs are uncontrolled, so they would go on showing what
	// was cleared
	const [generation, setGeneration] = React.useState(0)
	const battlemetrics = Zus.useStore(ConfigClient.Store, ConfigClient.Sel.battlemetricsEnabled)
	const env: QF.FieldEnv = { battlemetrics }
	const groups = QF.visibleFields(draft, extra, env)
	const shown = groups.flatMap((g) => g.fields.map((f) => f.key))

	return (
		// trimmed trigger padding, as the layer filter menu does: the rail's control column is narrow enough
		// that the default padding costs more of a value's label than the label is worth. Every row shares the
		// rail's columns, so the labels line up however long their translations run.
		<div className="grid grid-cols-[fit-content(45%)_minmax(0,1fr)_auto] gap-x-2 gap-y-3 [&_button[role=combobox]]:px-2">
			<ScopeBlock key={generation} draft={draft} set={set} />
			{groups.map((group) => (
				<section key={group.group} className="col-span-full grid grid-cols-subgrid gap-y-1">
					<GroupHeading>{groupLabel(group.group)}</GroupHeading>
					{group.fields.map((field) => (
						<FieldRow
							key={`${field.key}:${generation}`}
							field={field}
							draft={draft}
							set={set}
							onRemove={() => setExtra((prev) => prev.filter((k) => k !== field.key))}
						/>
					))}
				</section>
			))}
			<div className="col-span-full">
				<AddFilterMenu draft={draft} shown={shown} env={env} onPick={(key) => setExtra((prev) => [...prev, key])} />
			</div>
			<Button
				variant="secondary"
				size="sm"
				className="col-span-full h-7 text-xs"
				disabled={!QF.anyFieldSet(draft)}
				onClick={() => {
					commitFocusedInput()
					set(QF.clearAllPatch())
					setExtra([])
					setGeneration((prev) => prev + 1)
				}}
			>
				<Icons.Trash className="me-1 h-3 w-3" />
				{tr.text(UI_Msgs.clearAll())}
			</Button>
		</div>
	)
}

function GroupHeading(props: { children: React.ReactNode }) {
	return <h3 className="col-span-full text-2xs font-medium uppercase tracking-wide text-muted-foreground">{props.children}</h3>
}

// -------- scope --------

function ScopeBlock(props: { draft: HQ.Query; set: Set }) {
	const { draft, set } = props
	const time = useTimeRange(props)
	return (
		<section className="col-span-full grid grid-cols-subgrid gap-y-1">
			<GroupHeading>{tr.text(HistoryMsgs.groupScope())}</GroupHeading>
			<Field label={tr.text(HistoryMsgs.fieldServer())} canClear={!!draft.servers?.length} onClear={() => set({ servers: undefined })}>
				<ServerSelect draft={draft} set={set} />
			</Field>
			<Field label={tr.text(HistoryMsgs.fieldTime())} canClear={time.isSet} onClear={time.clear} stacked={time.showCustom}>
				<TimeRange draft={draft} set={set} showCustom={time.showCustom} setCustom={time.setCustom} />
			</Field>
			<Field label={tr.text(HistoryMsgs.fieldTimeZone())} canClear={draft.tz !== undefined} onClear={() => set({ tz: undefined })}>
				<TimeZonePicker draft={draft} set={set} />
			</Field>
			<Field
				label={tr.text(HistoryMsgs.fieldPlayer())}
				canClear={!!draft.players?.length}
				onClear={() => set({ players: undefined, playerRole: undefined })}
			>
				<PlayerPicker values={draft.players ?? []} onSelect={(players) => set({ players: players.length > 0 ? players : undefined })} />
			</Field>
			{/* only once there is a player to qualify: on its own it narrows nothing, so offering it would be a
			    control that silently does nothing */}
			{!!draft.players?.length && (
				<Field
					label={tr.text(HistoryMsgs.fieldPlayerRole())}
					canClear={!!draft.playerRole}
					onClear={() => set({ playerRole: undefined })}
				>
					<ComboBox
						title={tr.text(HistoryMsgs.fieldPlayerRole())}
						allowEmpty
						className="w-full"
						value={draft.playerRole}
						options={HQ.PLAYER_ROLES as unknown as string[]}
						onSelect={(role) => set({ playerRole: (role as HQ.PlayerRole | null) ?? undefined })}
					/>
				</Field>
			)}
			<Field label={tr.text(HistoryMsgs.fieldUser())} canClear={!!draft.users?.length} onClear={() => set({ users: undefined })}>
				<UserPicker values={draft.users ?? []} onSelect={(users) => set({ users: users.length > 0 ? users : undefined })} />
			</Field>
		</section>
	)
}

const BOUNDS_FIELD_CLASS = 'w-72 gap-x-2 grid-cols-[fit-content(45%)_minmax(0,1fr)_auto]'

/**
 * The bounds alone, for advanced mode, which has no rail to carry the scope block.
 *
 * Server and time only: they are applied outside the tree, so they mean the same thing in either mode, where
 * the rest of the scope block is basic-mode fields the tree replaces (see queryFilterNode). Showing those
 * here would offer a control the query then ignores.
 */
export function HistoryQueryBounds(props: { draft: HQ.Query; set: Set }) {
	const { draft, set } = props
	const time = useTimeRange(props)
	return (
		<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
			<Field
				className={BOUNDS_FIELD_CLASS}
				label={tr.text(HistoryMsgs.fieldServer())}
				canClear={!!draft.servers?.length}
				onClear={() => set({ servers: undefined })}
			>
				<ServerSelect draft={draft} set={set} />
			</Field>
			<Field
				className={BOUNDS_FIELD_CLASS}
				label={tr.text(HistoryMsgs.fieldTime())}
				canClear={time.isSet}
				onClear={time.clear}
				stacked={time.showCustom}
			>
				<TimeRange draft={draft} set={set} showCustom={time.showCustom} setCustom={time.setCustom} />
			</Field>
			<Field
				className={BOUNDS_FIELD_CLASS}
				label={tr.text(HistoryMsgs.fieldTimeZone())}
				canClear={draft.tz !== undefined}
				onClear={() => set({ tz: undefined })}
			>
				<TimeZonePicker draft={draft} set={set} />
			</Field>
		</div>
	)
}

// The shorthands, then each server's zone, then every IANA zone. UTC is left out of the zones, since the `utc` shorthand
// offers it, and so is a zone named the same as a server, which the server's entry would take in the url.
function TimeZonePicker(props: { draft: HQ.Query; set: Set }) {
	const servers = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.servers)
	const options = React.useMemo(() => {
		const local = TZ.local()
		const shorthands = HQ.TIME_ZONE_SHORTHANDS.map((tz) => {
			switch (tz) {
				case 'local':
					return { value: tz, label: tr.text(HistoryMsgs.timeZoneLocal(TZ.shortName(local))), keywords: [local] }
				case 'utc':
					return { value: tz, label: tr.text(HistoryMsgs.timeZoneUtc()), keywords: ['UTC'] }
				default:
					assertNever(tz)
			}
		})
		const serverIds = new Set(servers?.map((server) => server.id))
		const serverZones = (servers ?? []).map((server) => ({
			value: server.id,
			label: tr.text(HistoryMsgs.timeZoneOfServer(server.displayName, server.timeZone)),
			keywords: [server.id, server.timeZone],
		}))
		const zones = TZ.all()
			.filter((zone) => zone !== 'UTC' && !serverIds.has(zone))
			.map((zone) => ({ value: zone, label: zone }))
		return [...shorthands, ...serverZones, ...zones]
	}, [servers])
	return (
		<ComboBox
			title={tr.text(HistoryMsgs.fieldTimeZone())}
			className="w-full"
			sort={false}
			value={props.draft.tz ?? 'local'}
			options={options}
			onSelect={(tz) => props.set({ tz: tz === 'local' || tz === null ? undefined : tz })}
		/>
	)
}

// "custom range" is picked before any date is typed, so whether the custom inputs show cannot be derived from
// the query alone. The row owns the flag because the row owns the clear, which has to put it back.
function useTimeRange(props: { draft: HQ.Query; set: Set }) {
	const [custom, setCustom] = React.useState(false)
	const isSet = props.draft.from !== undefined || props.draft.to !== undefined
	return {
		custom,
		setCustom,
		// a datetime-local input will not render under ~158px, which is more than a row's control column has,
		// so the row stacks when the two of them are showing
		showCustom: custom || (isSet && !matchedPreset(props.draft)),
		isSet,
		clear: () => {
			setCustom(false)
			props.set({ from: undefined, to: undefined })
		},
	}
}

function ServerSelect(props: { draft: HQ.Query; set: Set }) {
	const servers = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.servers)
	const options = React.useMemo(() => (servers ?? []).map((s) => ({ value: s.id, label: s.displayName })), [servers])
	return (
		<ComboBoxMulti
			title={tr.text(HistoryMsgs.fieldServer())}
			emptyLabel={tr.text(HistoryMsgs.anyOption())}
			className="w-full"
			chipDisplay
			values={props.draft.servers ?? []}
			options={options}
			onSelect={(update) => {
				const next = typeof update === 'function' ? update(props.draft.servers ?? []) : update
				props.set({ servers: next.length > 0 ? next : undefined })
			}}
		/>
	)
}

/**
 * One row of the builder: label, the control itself, and the clear beside it.
 *
 * The clear lives out here rather than inside each control, so every row has it in the same place whatever it
 * holds -- a combo-box, a pair of date inputs, a text field. Same shape as the layer filter menu's rows.
 *
 * A div rather than a label: a label wrapping the clear would fire the control when the clear was clicked.
 */
function Field(props: {
	label: string
	className?: string
	canClear?: boolean
	onClear?: () => void
	// label above the control instead of beside it, for a control with no usable narrow form
	stacked?: boolean
	// shown when the label is hovered
	hint?: string
	children: React.ReactNode
}) {
	const onClear = props.onClear
	const clear = onClear && (
		<Button
			variant="ghost"
			size="icon"
			className="h-6 w-6 shrink-0"
			disabled={props.canClear === false}
			title={tr.text(HistoryMsgs.clearFilter())}
			onClick={() => {
				commitFocusedInput()
				onClear()
			}}
		>
			<Icons.Trash className="h-3.5 w-3.5" />
		</Button>
	)
	const label = (
		<span className={cn('break-words', props.hint && 'cursor-help underline decoration-dotted')} title={props.hint}>
			{props.label}
		</span>
	)

	if (props.stacked) {
		return (
			<div
				role="group"
				aria-label={props.label}
				className={cn('col-span-full flex flex-col gap-1 text-xs text-muted-foreground', props.className)}
			>
				<div className="flex items-center justify-between gap-2">
					{label}
					{clear}
				</div>
				<div className="min-w-0">{props.children}</div>
			</div>
		)
	}
	// a subgrid of the rail's label, control and clear columns. Standalone, a caller gives it its own columns.
	return (
		<div
			role="group"
			aria-label={props.label}
			className={cn('col-span-full grid grid-cols-subgrid items-center text-xs text-muted-foreground', props.className)}
		>
			{label}
			<span className="min-w-0">{props.children}</span>
			{clear}
		</div>
	)
}

const PRESETS = [
	{ key: '24h', ms: 24 * 60 * 60_000, label: () => tr.text(HistoryMsgs.timeLast24h()) },
	{ key: '7d', ms: 7 * 24 * 60 * 60_000, label: () => tr.text(HistoryMsgs.timeLast7d()) },
	{ key: '30d', ms: 30 * 24 * 60 * 60_000, label: () => tr.text(HistoryMsgs.timeLast30d()) },
] as const

// A preset resolves to absolute bounds at pick time rather than staying relative: the query is a url that is
// also saved and shared, and a saved "last 7 days" would answer a different question every time it was run.
function TimeRange(props: { draft: HQ.Query; set: Set; showCustom: boolean; setCustom: (custom: boolean) => void }) {
	const { draft, set, setCustom, showCustom } = props
	const zone = HistoryClient.useResultZone(draft.tz)
	return (
		// the picker stays put and the two dates appear under it, rather than replacing it: a custom range the
		// user has not filled in yet sets nothing, so a picker that had swapped itself out would leave no way
		// back to the presets at all
		<div className="flex min-w-0 flex-col gap-1">
			<Select
				value={showCustom ? 'custom' : (matchedPreset(draft)?.key ?? ANY)}
				onValueChange={(v) => {
					if (v === 'custom') {
						setCustom(true)
						return
					}
					setCustom(false)
					const preset = PRESETS.find((p) => p.key === v)
					set(preset ? { from: Date.now() - preset.ms, to: undefined } : { from: undefined, to: undefined })
				}}
			>
				<SelectTrigger className="h-7 w-full text-xs">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value={ANY}>{tr.text(HistoryMsgs.timeAny())}</SelectItem>
					{PRESETS.map((preset) => (
						<SelectItem key={preset.key} value={preset.key}>
							{preset.label()}
						</SelectItem>
					))}
					<SelectItem value="custom">{tr.text(HistoryMsgs.timeCustom())}</SelectItem>
				</SelectContent>
			</Select>
			{/* keyed on the zone, so a zone change redraws the bounds in it rather than reinterpreting what they show */}
			{showCustom && (
				<React.Fragment key={zone}>
					<BoundInput
						type="datetime-local"
						label={tr.text(HistoryMsgs.fieldFrom())}
						defaultValue={draft.from === undefined ? '' : TZ.toWallInput(draft.from, zone)}
						onChange={(value) => set({ from: value === '' ? undefined : TZ.fromWallInput(value, zone) })}
					/>
					<BoundInput
						type="datetime-local"
						label={tr.text(HistoryMsgs.fieldTo())}
						defaultValue={draft.to === undefined ? '' : TZ.toWallInput(draft.to, zone)}
						onChange={(value) => set({ to: value === '' ? undefined : TZ.fromWallInput(value, zone) })}
					/>
				</React.Fragment>
			)}
		</div>
	)
}

// a preset's `from` drifts from `now - ms` the moment it is set, so it is recognised within a minute's slack
const PRESET_SLACK_MS = 60_000

function matchedPreset(query: HQ.Query) {
	if (query.from === undefined || query.to !== undefined) return undefined
	const age = Date.now() - query.from
	return PRESETS.find((p) => Math.abs(age - p.ms) < PRESET_SLACK_MS)
}

// Searches by steam, eos or epic id, or by name through the trigram index. A picked player is stored by eos id. A
// typed name is also a valid value: the engine reads it as a name substring (resolvePlayerRefs).
function PlayerPicker(props: { values: string[]; onSelect: (values: string[]) => void; title?: string }) {
	const [needle, setNeedle] = React.useState('')
	const trimmed = needle.trim()
	const search = useQuery(HistoryClient.playerSearchBase(trimmed))
	// a value that arrived by url or from a saved query was never in a search result, so it has no name yet
	const selected = useQuery(HistoryClient.playerLabelsBase(props.values))
	const resolved = React.useMemo(
		() => new Map((selected.data?.code === 'ok' ? selected.data.players : []).map((p) => [p.ref, p])),
		[selected.data],
	)

	const options = React.useMemo(() => {
		const selectedEosIds = new Set(props.values.map((v) => resolved.get(v)?.eosId ?? v))
		const found = search.data?.code === 'ok' ? search.data.players : []
		const list = found
			.filter((p) => props.values.includes(p.eosId) || !selectedEosIds.has(p.eosId))
			.map((p) => ({ value: p.eosId, label: p.username }))
		// the typed name itself, so a substring matching several players is still selectable. A typed id is not: the
		// search resolves it to its player.
		if (trimmed !== '' && !HQ.isPlayerIdRef(trimmed) && !list.some((o) => o.label === trimmed)) {
			list.unshift({ value: trimmed, label: tr.text(HistoryMsgs.filterByTyped(trimmed)) })
		}
		// the combo-box can only render a selection it has an option for
		for (const value of props.values) {
			if (!list.some((o) => o.value === value)) list.unshift({ value, label: resolved.get(value)?.username ?? value })
		}
		return list
	}, [search.data, trimmed, props.values, resolved])

	// a steam or epic id from an older query becomes the eos id it resolves to on the next edit
	const onSelect = (values: string[]) => props.onSelect([...new Set(values.map((v) => resolved.get(v)?.eosId ?? v))])

	const loading = trimmed.length >= HistoryClient.MIN_PLAYER_NEEDLE && search.isFetching
	return (
		<ComboBoxMulti
			title={props.title ?? tr.text(HistoryMsgs.fieldPlayer())}
			emptyLabel={tr.text(HistoryMsgs.playerSearchPlaceholder())}
			searchPlaceholder={tr.text(HistoryMsgs.playerSearchHint())}
			className="w-full"
			chipDisplay
			singleByDefault
			inputValue={needle}
			setInputValue={setNeedle}
			values={props.values}
			options={loading ? LOADING : options}
			onSelect={(update) => onSelect(typeof update === 'function' ? update(props.values) : update)}
		/>
	)
}

// The whole user table, filtered by the combo-box itself: it is small enough to hold (see listUsers), which
// also means a selected user always has a name, without a second lookup for it.
function UserPicker(props: { values: string[]; onSelect: (values: string[]) => void; title?: string }) {
	const users = useQuery(HistoryClient.usersBase())
	const options = React.useMemo(() => {
		const list = (users.data?.code === 'ok' ? users.data.users : []).map((u) => ({ value: u.userId, label: u.name }))
		for (const value of props.values) {
			if (!list.some((o) => o.value === value)) list.unshift({ value, label: value })
		}
		return list
	}, [users.data, props.values])

	return (
		<ComboBoxMulti
			title={props.title ?? tr.text(HistoryMsgs.fieldUser())}
			emptyLabel={tr.text(HistoryMsgs.userSearchPlaceholder())}
			className="w-full"
			chipDisplay
			singleByDefault
			values={props.values}
			options={users.isLoading ? LOADING : options}
			onSelect={(update) => props.onSelect(typeof update === 'function' ? update(props.values) : update)}
		/>
	)
}

// -------- fields --------

const FIELD_GROUPING = 'group'

function AddFilterMenu(props: { draft: HQ.Query; shown: readonly QF.FieldKey[]; env: QF.FieldEnv; onPick: (key: QF.FieldKey) => void }) {
	const groups = QF.addableGroups(props.draft, props.shown, props.env)
	if (groups.length === 0) return null
	const groupings: ComboBoxGroupingDef[] = [
		{
			key: FIELD_GROUPING,
			label: tr.text(F_Msgs.subjectGroupingLabel()),
			groups: groups.map((group) => ({ key: group.group, label: groupLabel(group.group) })),
			control: 'tabs',
		},
	]
	const options: ComboBoxOption<string>[] = groups.flatMap((group) =>
		group.fields.map((field) => ({ value: field.key, label: fieldLabel(field.key), groups: { [FIELD_GROUPING]: group.group } })),
	)
	return (
		<ComboBox
			title={tr.text(HistoryMsgs.addFilter())}
			value={undefined}
			options={options}
			sort={false}
			groupings={groupings}
			renderGroupPrefix={false}
			onSelect={(key) => {
				if (key) props.onPick(key as QF.FieldKey)
			}}
		>
			<Button variant="outline" size="sm" className="h-7 w-full border-dashed text-xs text-muted-foreground">
				<Icons.Plus className="me-1 h-3 w-3" />
				{tr.text(HistoryMsgs.addFilter())}
			</Button>
		</ComboBox>
	)
}

// A newly added field does not open its own editor: the menu that added it holds focus for the length of
// its exit animation and dismisses any popover opened before that, so auto-opening means racing a duration
// this component cannot see. The row reads "Any" until it is clicked, which says the same thing.
// The control itself sits in the row rather than behind a summary that opens a popover. The combo-boxes are
// already compact-until-clicked -- a trigger that opens its list -- so the popover was a second one wrapping
// the first, and a click that had to land twice to change anything.
function FieldRow(props: { field: QF.FieldDef; draft: HQ.Query; set: Set; onRemove: () => void }) {
	const { field, draft, set } = props
	// remounts the control on a clear, since a text or number input is uncontrolled and a default field's row
	// stays listed once it is cleared
	const [clears, setClears] = React.useState(0)
	return (
		<Field
			label={fieldLabel(field.key)}
			hint={field.currentFacts ? tr.text(HistoryMsgs.currentFactsHint()) : undefined}
			// never disabled, unlike a scope row's: here the clear also takes the field off the rail, which is
			// the only way to undo a "+ Filter" that was added and left empty
			onClear={() => {
				set(QF.clearPatch(field.key))
				setClears((prev) => prev + 1)
				props.onRemove()
			}}
		>
			<FieldControl key={clears} field={field} draft={draft} set={set} />
		</Field>
	)
}

function FieldControl(props: { field: QF.FieldDef; draft: HQ.Query; set: Set }) {
	const { field, draft, set } = props
	const control = field.control
	switch (control.kind) {
		case 'feed':
			return (
				<EventFilterSelect
					className="h-7 w-full justify-between"
					value={HQ.feedOf(draft)}
					onValueChange={(value) => set({ feed: value === HQ.defaultFeed(draft.type) ? undefined : value })}
				/>
			)
		case 'event-types':
			return (
				<ComboBoxMulti
					title={fieldLabel(field.key)}
					emptyLabel={tr.text(HistoryMsgs.anyOption())}
					className="w-full"
					chipDisplay
					singleByDefault
					values={draft.types ?? []}
					options={ETO.EVENT_TYPE_OPTIONS}
					groupings={ETO.eventTypeGroupings()}
					// sections rather than a badge on each of sixty rows, and a chip that spends its width on the
					// type rather than on the family
					renderGroupPrefix={false}
					onSelect={(update) => {
						const next = typeof update === 'function' ? update(draft.types ?? []) : update
						set({ types: next as HQ.Query['types'] })
					}}
				/>
			)
		case 'enum':
			return (
				<ComboBox
					title={fieldLabel(field.key)}
					allowEmpty
					className="w-full"
					value={
						draft[
							field.key as 'variant' | 'setBy' | 'channel' | 'voteKind' | 'voteOutcome' | 'voteVoters' | 'reasonKind' | 'actionScope'
						]
					}
					options={control.options as string[]}
					onSelect={(v) => {
						set({ [field.key]: v ?? undefined })
					}}
				/>
			)
		case 'enum-multi':
			return (
				<ComboBoxMulti
					title={fieldLabel(field.key)}
					emptyLabel={tr.text(HistoryMsgs.anyOption())}
					className="w-full"
					chipDisplay
					values={draft[control.field] ?? []}
					options={control.options as string[]}
					onSelect={(update) => {
						const next = typeof update === 'function' ? update(draft[control.field] ?? []) : update
						set({ [control.field]: next.length > 0 ? (next as HQ.Query['outcomes']) : undefined })
					}}
				/>
			)
		case 'users':
			return (
				<UserPicker
					title={fieldLabel(field.key)}
					values={draft[control.field] ?? []}
					onSelect={(values) => set({ [control.field]: values.length > 0 ? values : undefined })}
				/>
			)
		case 'players':
			return (
				<PlayerPicker
					title={fieldLabel(field.key)}
					values={draft[control.field] ?? []}
					onSelect={(values) => set({ [control.field]: values.length > 0 ? values : undefined })}
				/>
			)
		case 'text':
			return (
				<DraftInput
					autoFocus
					className="h-7 w-full text-xs"
					defaultValue={
						(draft[field.key as 'chat' | 'damageSource' | 'target' | 'voteChoice' | 'voteWinner'] as string | undefined) ?? ''
					}
					onCommit={(value) => set({ [field.key]: value || undefined })}
				/>
			)
		case 'layer-part':
			// the app's own layer picker rather than a bare list of strings: it carries the groupings (a faction's
			// alliance, a map's collection) and the per-value icons, and a search over a few hundred layer values
			// needs them
			return (
				<StringEqConfig
					column={control.column}
					className="w-full"
					value={draft[field.key as 'map' | 'gamemode' | 'faction']}
					setValue={(v) => set({ [field.key]: v ?? undefined })}
				/>
			)
		case 'vehicle':
			return (
				<StringEqConfig
					column="Vehicle_1"
					title={fieldLabel(field.key)}
					className="w-full"
					value={draft.vehicle}
					setValue={(v) => set({ vehicle: v ?? undefined })}
				/>
			)
		case 'target-type':
			return (
				<ComboBox
					title={fieldLabel(field.key)}
					allowEmpty
					className="w-full"
					value={draft.targetType}
					options={DSTR.targetTypes(L.StaticLayerComponents.vehicleTypes)}
					onSelect={(v) => set({ targetType: v ?? undefined })}
				/>
			)
		case 'saved-filter':
			return (
				<LayerFilterPicker
					value={draft.layer?.type === 'included-in' ? draft.layer.filterId : undefined}
					onSelect={(filterId) => {
						set({ layer: filterId ? { type: 'included-in', filterId } : undefined })
					}}
				/>
			)
		case 'number':
			return (
				<DraftInput
					autoFocus
					type="number"
					min={control.min}
					className="h-7 w-full text-xs"
					defaultValue={draft[control.field] ?? ''}
					onCommit={(value) => set({ [control.field]: value === '' ? undefined : Number(value) })}
				/>
			)
		case 'number-range': {
			// the unit rides the bound captions rather than the field label, which the rail's narrow label
			// column truncates
			const caption = (bound: string) => (control.unit ? `${bound} (${control.unit})` : bound)
			return (
				<div className="flex min-w-0 items-end gap-1">
					<NumberBound
						label={caption(tr.text(HistoryMsgs.rangeFrom()))}
						value={draft[control.min]}
						onChange={(value) => set({ [control.min]: value })}
					/>
					<NumberBound
						label={caption(tr.text(HistoryMsgs.rangeTo()))}
						value={draft[control.max]}
						onChange={(value) => set({ [control.max]: value })}
					/>
				</div>
			)
		}
		case 'player-groups':
			return (
				<PlayerGroupPicker
					grouping={draft.grouping}
					groups={draft.groups ?? []}
					onChange={(grouping, groups) => set({ grouping, groups: groups.length > 0 ? groups : undefined })}
				/>
			)
		case 'bm-flags':
			return (
				<BmFlagMultiSelect
					className="min-h-7 text-xs"
					value={draft.bmFlags ?? []}
					onChange={(next) => set({ bmFlags: next.length > 0 ? next : undefined })}
				/>
			)
		case 'shorthands':
			return (
				<ShorthandMultiSelect title={fieldLabel(field.key)} values={draft.reasons ?? []} onSelect={(next) => set({ reasons: next })} />
			)
		default:
			assertNever(control)
	}
}

// Every shorthand label the settings define. A label no longer defined stays selectable while a query carries it, so a
// link from before a rename still reads.
function ShorthandMultiSelect(props: { title: string; values: string[]; onSelect: (values: string[] | undefined) => void }) {
	const labels = Zus.useStore(SettingsClient.PublicSettingsStore, SettingsClient.selectShorthandLabels)
	const options = [...new Set([...labels, ...props.values])]
	return (
		<ComboBoxMulti
			title={props.title}
			emptyLabel={tr.text(HistoryMsgs.anyOption())}
			className="w-full"
			chipDisplay
			values={props.values}
			options={options}
			onSelect={(update) => {
				const next = typeof update === 'function' ? update(props.values) : update
				props.onSelect(next.length > 0 ? (next as string[]) : undefined)
			}}
		/>
	)
}

function NumberBound(props: { label: string; value: number | undefined; onChange: (value: number | undefined) => void }) {
	return (
		<BoundInput
			type="number"
			label={props.label}
			defaultValue={props.value === undefined ? '' : String(props.value)}
			onChange={(value) => props.onChange(value === '' ? undefined : Number(value))}
		/>
	)
}

// one bound of a range, captioned, sized by whatever row it lands in
function BoundInput(props: { type: 'number' | 'datetime-local'; label: string; defaultValue: string; onChange: (value: string) => void }) {
	return (
		<label className="flex min-w-0 flex-1 flex-col gap-0.5 text-2xs text-muted-foreground">
			{props.label}
			<DraftInput
				type={props.type}
				min={0}
				className="h-7 w-full min-w-0 text-xs"
				defaultValue={props.defaultValue}
				onCommit={props.onChange}
			/>
		</label>
	)
}

// A clear remounts or hides the input it clears, and a DraftInput commits its pending edit on unmount, which would
// land after the clear. Blurring first commits that edit before the clear replaces it.
function commitFocusedInput() {
	if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
}

// Typing into the draft re-renders the whole page, so a field's edits reach the draft in batches. A blur or the run
// chord flushes them first, and the chord's keydown reaches this input before the submit chord listener runs.
function DraftInput(props: Omit<React.ComponentProps<typeof Input>, 'onChange' | 'onBlur'> & { onCommit: (value: string) => void }) {
	const { onCommit, onKeyDown, ...inputProps } = props
	const commit = useDebouncedCommit(onCommit, 250)
	return (
		<Input
			{...inputProps}
			onChange={(e) => commit.schedule(e.target.value)}
			onBlur={commit.flush}
			onKeyDown={(e) => {
				if (SubmitChordClient.isSubmitChord(e)) commit.flush()
				onKeyDown?.(e)
			}}
		/>
	)
}

// -------- labels --------

function groupLabel(group: QF.FieldGroup): string {
	switch (group) {
		case 'events':
			return tr.text(HistoryMsgs.groupEvents())
		case 'match':
			return tr.text(HistoryMsgs.groupMatch())
		case 'layer':
			return tr.text(HistoryMsgs.groupLayer())
		case 'players':
			return tr.text(HistoryMsgs.groupPlayers())
		case 'vote':
			return tr.text(HistoryMsgs.groupVote())
		case 'action':
			return tr.text(HistoryMsgs.groupAction())
		default:
			assertNever(group)
	}
}

function fieldLabel(key: QF.FieldKey): string {
	switch (key) {
		case 'feed':
			return tr.text(HistoryMsgs.fieldFeed())
		case 'types':
			return tr.text(HistoryMsgs.fieldEventTypes())
		case 'variant':
			return tr.text(HistoryMsgs.fieldVariant())
		case 'damageSource':
			return tr.text(HistoryMsgs.fieldDamageSource())
		case 'target':
			return tr.text(HistoryMsgs.fieldTarget())
		case 'vehicle':
			return tr.text(HistoryMsgs.fieldVehicle())
		case 'targetType':
			return tr.text(HistoryMsgs.fieldTargetType())
		case 'chat':
			return tr.text(HistoryMsgs.fieldChat())
		case 'channel':
			return tr.text(HistoryMsgs.fieldChannel())
		case 'outcomes':
			return tr.text(HistoryMsgs.fieldOutcome())
		case 'setBy':
			return tr.text(HistoryMsgs.fieldSetBy())
		case 'setByUsers':
			return tr.text(HistoryMsgs.fieldSetByUser())
		case 'setByPlayers':
			return tr.text(HistoryMsgs.fieldSetByPlayer())
		case 'ticketDiff':
			return tr.text(HistoryMsgs.fieldTicketDiff())
		case 'duration':
			return tr.text(HistoryMsgs.fieldDuration())
		case 'kills':
			return tr.text(HistoryMsgs.fieldKills())
		case 'wounds':
			return tr.text(HistoryMsgs.fieldWounds())
		case 'deaths':
			return tr.text(HistoryMsgs.fieldDeaths())
		case 'killDiff':
			return tr.text(HistoryMsgs.fieldKillDiff())
		case 'map':
			return tr.text(HistoryMsgs.fieldMap())
		case 'gamemode':
			return tr.text(HistoryMsgs.fieldGamemode())
		case 'faction':
			return tr.text(HistoryMsgs.fieldFaction())
		case 'layer':
			return tr.text(HistoryMsgs.fieldLayer())
		case 'matchId':
			return tr.text(HistoryMsgs.fieldMatchId())
		case 'item':
			return tr.text(HistoryMsgs.fieldItem())
		case 'minMatches':
			return tr.text(HistoryMsgs.fieldMinMatches())
		case 'playerKills':
			return tr.text(HistoryMsgs.fieldPlayerKills())
		case 'playerDeaths':
			return tr.text(HistoryMsgs.fieldPlayerDeaths())
		case 'playerTeamkills':
			return tr.text(HistoryMsgs.fieldPlayerTeamkills())
		case 'groups':
			return tr.text(HistoryMsgs.fieldGroups())
		case 'bmFlags':
			return tr.text(HistoryMsgs.fieldBmFlags())
		case 'voteKind':
			return tr.text(HistoryMsgs.fieldVoteKind())
		case 'voteOutcome':
			return tr.text(HistoryMsgs.fieldVoteOutcome())
		case 'voteVoters':
			return tr.text(HistoryMsgs.fieldVoteVoters())
		case 'voteChoice':
			return tr.text(HistoryMsgs.fieldVoteChoice())
		case 'voteWinner':
			return tr.text(HistoryMsgs.fieldVoteWinner())
		case 'reasons':
			return tr.text(HistoryMsgs.fieldReasons())
		case 'reasonKind':
			return tr.text(HistoryMsgs.fieldReasonKind())
		case 'actionScope':
			return tr.text(HistoryMsgs.fieldActionScope())
		case 'actionBy':
			return tr.text(HistoryMsgs.fieldActionBy())
		case 'minIncidents':
			return tr.text(HistoryMsgs.fieldMinIncidents())
		case 'incidents':
			return tr.text(HistoryMsgs.fieldIncidents())
		default:
			assertNever(key)
	}
}
