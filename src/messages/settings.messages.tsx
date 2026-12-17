// Only the client renders these today, but a messages module is one import away from a build that transpiles JSX
// with the classic runtime, where a missing React is a runtime error rather than a type error (see
// teamswaps.messages.tsx).
import * as React from 'react'

import * as Str from '@/lib/string-utils'
import { def, join, raw, rt, t, type TString } from '@/models/messages.models'
import * as SDoc from '@/models/schema-docs.models'
import type { SettingsGroupSlug } from '@/models/settings-groups.models'
import type * as SETTINGS from '@/models/settings.models'

// -------- section names --------
// A settings section is named in the table of contents, in its own card header and in the save panel's change
// list, so each name is one message rather than three literals that drift.

export const managedServers = def('Managed Servers')

export const globalSettings = def('Global Settings')

export const newManagedServer = def('New Managed Server')

export const serverSettings = def('Server Settings')

// -------- the settings page --------

export const pageTitle = def('SLM - Settings')

export const noAccess = def("You don't have permission to access settings.")

export const noGlobalAccess = def("You don't have permission to view global settings.")

export const globalSettingsBlurb = def('Edit the global settings for this SLM instance.')

export const readOnly = def('Read-only')

// the grantable paths follow, rendered as code by the caller
export const onlyModifiable = def('You can only modify:')

export const loading = def('Loading…')

export const loadingEditor = def('Loading editor…')

export const loadFailed = def('Failed to load settings: {reason}', (reason: string) => ({ reason }))

// the GUI/YAML switch, one per section, each named so a screen reader (or a test) can tell them apart
export const serverEditorModeLabel = def('Server settings editor mode')

export const newServerEditorModeLabel = def('New server editor mode')

export const globalEditorModeLabel = def('Global settings editor mode')

// -------- the table of contents --------

export const searchSettings = def('Search settings…')

export const noMatches = def('No matches.')

// on the pencil marker beside a section the user may write to; shown only when something on the page is not
export const writableMarker = def('Contains settings you can modify')

// -------- the server registry --------

export const noServersConfigured = def('No servers configured.')

export const selectServer = def('Select a server to configure it.')

export const addManagedServer = def('Add Managed Server')

export const deleteManagedServer = def('Delete managed server')

export const defaultServer = def('Default')

export const serverBroken = def('Settings failed validation and need repair')

// what a row's status dot says. `starting`/`stopping` are the windows the enable/disable RPCs are in flight for,
// which is exactly how long the transition takes.
export type ServerLifecycleState = 'running' | 'stopped' | 'starting' | 'stopping' | 'broken'

export const serverLifecycleLabels: Record<ServerLifecycleState, TString> = {
	running: t('Connected'),
	stopped: t('Disconnected'),
	starting: t('Connecting…'),
	stopping: t('Disconnecting…'),
	broken: t('Broken'),
}

// the row's connect/disconnect button; the hints are its tooltip, which is where the choice outliving a restart
// is spelled out
export const connectServer = def('Connect')

export const connectServerHint = def('Connect to the server. It will also connect automatically with SLM.')

export const disconnectServer = def('Disconnect')

export const disconnectServerHint = def('Disconnect from the server. It stays disconnected across SLM restarts.')

// -------- the new-server form --------

export const newServerBlurb = def('Configure a new server. Save from the panel below, or cancel.')

export const cancel = def('Cancel')

export const serverIdLabel = def('Server ID')

export const serverIdPlaceholder = def('my-server-1')

export const invalidServerId = def('Invalid server id')

export const displayNameLabel = def('Display Name')

export const displayNamePlaceholder = def('My Squad Server')

// -------- the save panel and the yaml toolbar --------

export const save = def('Save')

export const saving = def('Saving…')

export const reset = def('Reset')

export const format = def('Format')

// the out-of-grant paths follow, rendered as code by the caller
export const notPermittedToModify = def('Not permitted to modify:')

export const previousError = def('Previous error')

export const nextError = def('Next error')

export const previousDeniedChange = def('Previous denied change')

export const nextDeniedChange = def('Next denied change')

export const deniedChangesHint = def("These changes are outside the settings you're allowed to modify")

export const errorCount = def('{count, plural, one {# error} other {# errors}}', (count: number) => ({ count }))

export const deniedCount = def('{count} not permitted', (count: number) => ({ count }))

// the count is emphasised, which is part of the sentence; the panel styles `strong` itself
export const changedCount = def((count: number) =>
	rt('<strong>{count}</strong> {count, plural, one {setting} other {settings}} changed', { count }),
)

// -------- the pool filter --------

export const poolFilter = def('Pool Filter')

export const poolFilterBlurb = def("The single filter deciding which layers are in the server's layer pool")

export const noPoolFilter = def('No pool filter configured: every layer is in the pool.')

export const aboutPoolFilter = def('About the pool filter')

export const poolFilterHelpMembership = def(
	'Out-of-pool layers are hidden behind the pool toggle during layer selection, and only users with the queue:force-write permission can queue them. Saving one warns the editor, and in-game admins are warned when one is about to be played. Autogenerated layers always come from the pool.',
)

export const poolFilterHelpToggle = def(
	'The toggle in front of the filter flips it between including its matching layers in the pool and excluding them from it.',
)

export const poolFilterHelpIndicators = def(
	"The filter's match indicators (emoji and alert message, plus the inverted pair for misses) are what mark a layer as in or out of the pool across the app, so the pool filter needs all of them configured.",
)

// what the pool filter's invert toggle means in each position
export const poolFilterInvertLabels = { regular: 'Matching layers are in the pool', inverted: 'Matching layers are excluded from the pool' }

// the four filter-entity fields an indicator renders from. Declared here because their wording is the only thing
// keyed by them: the panel reports which are unset, and this module is what turns that into a sentence.
export type IndicatorField = 'match-emoji' | 'match-alert' | 'miss-emoji' | 'miss-alert'

const indicatorFieldNames: Record<IndicatorField, TString> = {
	'match-emoji': t('match emoji'),
	'match-alert': t('match alert message'),
	'miss-emoji': t('miss emoji'),
	'miss-alert': t('miss alert message'),
}

const indicatorKindNames = { match: 'match', miss: 'miss' }

export const missingIndicator = def(
	"This filter's {kind} indicator won't display: it has no {missing} configured. Click to edit the filter.",
	(kind: 'match' | 'miss', missing: readonly IndicatorField[]) => ({
		kind: indicatorKindNames[kind],
		missing: join(
			missing.map((field) => indicatorFieldNames[field]),
			' or ',
		),
	}),
)

export const poolFilterMissingIndicators = def(
	'The pool filter must have match and miss indicators configured. Missing: {missing}.',
	(missing: readonly IndicatorField[]) => ({
		missing: join(
			missing.map((field) => indicatorFieldNames[field]),
			', ',
		),
	}),
)

// -------- the secondary filter lists --------

// names the language picker on a server's settings, whose options are the languages themselves
export const localePicker = def('Language')
export const pickServerColor = def('Pick color')

// names the picker for the layer collections a server has installed, whose options are the collections
export const installedModsPicker = def('Installed Mods')

export const selectInstalledMods = def('Select installed mods')

export const unknownCollection = def('{collection} (not in the catalog)', (collection: string) => ({ collection }))

export const secondaryFilters = def('Secondary Filters')

export const aboutSecondaryFilters = def('About secondary filters')

export const secondaryFiltersHelpBehavior = def(
	'Secondary filters never decide what is in the pool; they add behavior on top of it: displaying match or miss indicators on layers, being offered during layer selection, warning when a matching layer is queued or about to be played, further constraining autogeneration, and constraining layer requests.',
)

export const secondaryFiltersHelpReuse = def('A filter can appear in several of these lists at once.')

export const secondaryListTitles: Record<SETTINGS.SecondaryListKey, TString> = {
	indicateMatches: t('Indicate matches for'),
	indicateMisses: t('Indicate misses for'),
	defaultSelectable: t('Default selectable filters'),
	warnFor: t('Warn for'),
	constrainGeneration: t('Constrain generated pool for'),
	layerRequestFilters: t('Layer request filters'),
}

export const secondaryListBlurbs: Record<SETTINGS.SecondaryListKey, TString> = {
	indicateMatches: t("Layers matching these filters display the filter's match emoji"),
	indicateMisses: t("Layers NOT matching these filters display the filter's miss emoji"),
	defaultSelectable: t('Offered during layer selection; the checkbox is the state they start in'),
	warnFor: t('Warn when a layer in the configured state is queued or about to be played'),
	constrainGeneration: t('Autogenerated layers are constrained by these filters, on top of the pool filter'),
	layerRequestFilters: t('Requests made in game always carry these filters. The request dialog starts with them applied'),
}

// only the lists whose entries carry a regular/inverted choice have an invert toggle to label
export const secondaryListInvertLabels: Partial<Record<SETTINGS.SecondaryListKey, { regular: string; inverted: string }>> = {
	warnFor: { regular: 'Warn on match', inverted: 'Warn on miss' },
	constrainGeneration: { regular: 'Must match', inverted: 'Must not match' },
	layerRequestFilters: { regular: 'Must match', inverted: 'Must not match' },
}

export const noFilters = def('No filters')

// Tooltips on the tri-state checkbox for a default-selectable filter, which is offered during layer selection in
// whichever state it names.
export const selectableStateTitles: Record<SETTINGS.SelectableFilterApplyAs, TString> = {
	disabled: t('Offered but not applied by default (Ctrl+Click to invert)'),
	regular: t('Applied by default (Ctrl+Click to invert)'),
	inverted: t('Applied inverted by default'),
}

// Tooltip on the applied-filters panel's pool checkbox, which is the same tri-state read against the live query
// rather than against the saved config.
export const poolStateTitles: Record<SETTINGS.SelectableFilterApplyAs, TString> = {
	regular: t('Only pool layers are shown (Ctrl+Click to show only layers outside the pool)'),
	inverted: t('Only layers outside the pool are shown; they cannot be selected without the queue:force-write permission'),
	disabled: t('The pool does not constrain the query: all layers are shown (Ctrl+Click to invert)'),
}

// -------- skip warnings for tags --------

export const skipWarningsFor = def('Skip warnings for')

export const aboutSkipWarnings = def('About skipping warnings')

export const skipWarningsHelpSilenced = def(
	'A queue item carrying any of these tags raises no warnings: none in the save dialog, and none in the admin reminder sent before it is played.',
)

export const skipWarningsHelpStillApplies = def(
	'Out-of-pool layers still need the force-write permission to save, and indicators still display as usual.',
)

// -------- the next-layer panel --------

export const nextLayer = def('Next Layer')

// Descriptions for these come from the schema, so only the labels live here.
export const nextLayerLabels: Record<SETTINGS.NextLayerSettingKey, TString> = {
	overrideAdminSetNextLayer: t('Override the next layer when it is set outside SLM'),
	warnOnNextLayerChange: t('Warn admins when the next layer changes'),
}

// -------- the generation panel --------

export const generationTab = def('Generation & Votes')

export const generatedLayers = def('Generated Layers')

export const generateLayersLabel = def('Generate layers')

export const generateLayersHelp = def(
	'When the queue runs out, SLM generates the next layer or vote. When the setting is off, the queue stays empty until a user adds to it, and layer requests are not queued automatically.',
)

export const generatedByLabel = def('Generated by')

export const generatedByHelp = def(
	"A plugin can provide its own generator. With Automatic, a plugin's generator runs when that plugin is the only one that provides a generator. When the chosen plugin's generator fails or stops, SLM generates the next layer itself.",
)

export const generatorAuto = def('Automatic')

export const generatorBuiltin = def('SLM')

export const generatorNotRunning = def('{name} (not running)', (name: string) => ({ name }))

export const generatorStatus = def(
	(
		owner:
			| { type: 'plugin'; name: string }
			| { type: 'builtin'; reason: 'chosen' | 'none-registered' | 'contested' | 'unavailable'; count: number },
	) => {
		if (owner.type === 'plugin') return t('{name} generates layers now.', { name: owner.name })
		switch (owner.reason) {
			case 'chosen':
			case 'none-registered':
				return t('SLM generates layers now.')
			case 'contested':
				return t('{count} plugins provide a generator, so SLM generates layers until one of them is chosen here.', {
					count: owner.count,
				})
			case 'unavailable':
				return t(
					"The chosen plugin has no generator running for this server, so SLM generates layers until the plugin's generator runs.",
				)
		}
	},
)

export const generatedVotes = def('Generated Votes')

export const generateVotesLabel = def('Generate votes')

export const generateVotesHelp = def(
	'When the queue runs out, SLM generates a vote between 3 layers instead of a single layer. Each choice is on a different map. When a layer request is pending, SLM still generates the requested layer on its own. When the repeat rules leave fewer than 2 maps, SLM generates a single layer instead.',
)

export const generatedVoteDisplayOptions = def('Vote Display Options')

export const generatedVoteDisplayOptionsHelp = def(
	'The parts of each layer that players see when a generated vote starts. The map is always shown, because it is the one part the choices are certain to differ by.',
)

export const startingVotes = def('Starting Votes')

export const autoStartVotesLabel = def('Start votes automatically')

export const autoStartVotesHelp = def(
	'When the next item in the queue is a vote, SLM starts the vote once the match has run for the delay below. When the setting is off, an admin starts every vote.',
)

export const autoStartVoteDelay = def('Delay into the match')

export const autoStartVoteDelayInvalid = def('Enter a number followed by s, m or h, such as 20m.')

// -------- repeat rules --------

export const repeatRules = def('Repeat Rules')

export const editRepeatRules = def('Edit repeat rules ({count})', (count: number) => ({ count }))

export const viewRepeatRules = def('View repeat rules ({count})', (count: number) => ({ count }))

export const repeatRulesOf = def('Repeat rules of {name}', (name: string) => ({ name }))

export const repeatRulesetUnsaved = def('Unsaved rule changes')

export const newRepeatRuleset = def('New repeat ruleset')

// the name a new repeat ruleset is offered, made unique with a numeric suffix
export const newRepeatRulesetName = def('New repeat ruleset')

export const renameRepeatRuleset = def('Rename repeat ruleset')

export const repeatRulesetName = def('Name')

export const newRepeatRulesetCopies = def('The new repeat ruleset starts with a copy of the rules of {name}.', (name: string) => ({ name }))

export const newRepeatRulesetDefaults = def('The new repeat ruleset starts with the default repeat rules.')

export const repeatRulesetCopyFrom = def('Copy rules from')

export const defaultRepeatRules = def('Default repeat rules')

export const repeatRulesetNameTaken = def('Another repeat ruleset is already named {name}.', (name: string) => ({ name }))

export const createRepeatRuleset = def('Create')

export const saveRepeatRulesetName = def('Save')

// -------- repeat rulesets --------

export const repeatRuleset = def('Repeat ruleset')

export const repeatRulesetHelp = def(
	'The repeat ruleset whose rules this server applies to its queue and to generated layers. Other servers can use the same repeat ruleset. Saving its rules changes them for every server that uses it.',
)

export const repeatRulesetPicker = def('Choose a repeat ruleset')

export const noRepeatRuleset = def('No repeat ruleset')

export const noRepeatRulesetBlurb = def('No repeat rules apply until a repeat ruleset is chosen.')

// a badge beside the repeat ruleset picker
// the repeat ruleset SLM created for a server when the server was added
export const ownRepeatRuleset = def('Made for the server {server}', (server: string) => ({ server }))

export const repeatRulesetSharedWith = def(
	'Also used by {count, plural, one {# other server} other {# other servers}}',
	(count: number) => ({
		count,
	}),
)

export const repeatRulesetConflict = def(
	'Someone else saved this repeat ruleset since you started editing it. Saving replaces their rules with yours.',
)

export const saveRepeatRuleset = def('Save Repeat Ruleset')

export const unknownRepeatRuleset = def('The repeat ruleset "{id}" does not exist. Choose another.', (id: string) => ({ id }))

export const addRepeatRule = def('Add Repeat Rule')

export const repeatRuleLabel = def('Label')

// on the button standing in for the label box on a rule that has none
export const repeatRuleAddLabel = def('Add label')

export const repeatRuleField = def('Field')

export const repeatRuleWithin = def('Within')

export const repeatRuleTargetValues = def('Target Values')

// the two pickers in a rule row, named for what they pick rather than for the column they sit under
export const repeatRuleFieldPicker = def('Rule')

export const repeatRuleTargetPicker = def('Target')

export const repeatRuleOptions = def('Options')

// the picker that carries the per-rule switches, named for what it picks rather than for the column it sits under
export const repeatRuleOptionsPicker = def('Rule option')

export const repeatRuleNoOptions = def('None')

export const repeatRuleReorder = def('Drag to reorder')

export const repeatRuleIndicate = def('Indicate')

export const repeatRuleIndicateHelp = def(
	'Mark layers breaking this rule wherever they are shown: the repeat icon in the layer table and the queue, and the underline on the repeated field.',
)

export const repeatRuleWarn = def('Warn')

export const repeatRuleWarnHelp = def(
	'Warn the editor before saving a layer that violates this rule, and in-game admins when one is about to be played',
)

export const repeatRuleAutogen = def('Autogen')

export const repeatRuleAutogenHelp = def('Also apply this rule when autogenerating layers')

export const repeatRuleCrossTeam = def('Cross-team')

export const repeatRuleCrossTeamHelp = def(
	'By default a Faction, Unit or Alliance rule compares each team against the same team in earlier matches. Cross-team pools both teams together, so a value one team played counts as a repeat when the other team plays it. Only applies to team-specific rules.',
)

// -------- saving --------

export const saved = def(() => ({ toast: [t('Settings saved')] }))

export const serverSettingsSaved = def(() => ({ toast: [t('Server settings saved')] }))

export const serverCreated = def(() => ({ toast: [t('Server created')] }))

// reason is the server's own account of which field failed
export const invalid = def((reason: string) => ({
	toast: [t('Invalid settings'), { description: raw(reason) }],
}))

// the pool config window discards the save promise, so without this a rejected call leaves the window looking
// like nothing happened
export const saveFailed = def((reason: string) => ({
	toast: [t('Could not save settings'), { description: raw(reason) }],
}))

// paths are the settings another user saved after this draft was edited from them
export const staleSave = def((paths: string[]) => ({
	toast: [
		t('Settings not saved'),
		{
			description: t(
				'Another user saved {paths} after the edits on this page began. Discard your changes to load the latest settings, then make the edits again.',
				{ paths: paths.join(', ') },
			),
		},
	],
}))

export const serverNotFound = def(() => ({ toast: [t('Server not found')] }))

export const serverIdTaken = def(() => ({ toast: [t('A server with that ID already exists')] }))

// the save panel saves every dirty section at once, so it names none of them in the title; the change list
// below it is what says which sections are involved
export const confirmSaveAll = def(() => ({
	confirm: { title: t('Save settings?'), confirmLabel: t('Save') },
}))

// displayName is absent for the global settings, which belong to no server
export const confirmSave = def((displayName?: string) => ({
	confirm: {
		title: displayName === undefined ? t('Save global settings?') : t('Save {displayName} settings?', { displayName }),
		confirmLabel: t('Save'),
	},
}))

export const confirmDeleteServer = def((displayName: string, serverId: string) => ({
	confirm: {
		title: t('Delete Managed Server'),
		description: t('Delete managed server "{displayName}" ({serverId})? This cannot be undone.', { displayName, serverId }),
		confirmLabel: t('Delete'),
	},
}))

// the browser's own confirm(), which takes a bare string
export const unsavedChanges = def('You have unsaved settings changes. Are you sure you want to leave?')

// -------- the form shell --------

export const notPermittedToModifySetting = def('You are not permitted to modify this setting')

export const linkToSetting = def('Copy a link to this setting')

export const settingLinkNoun = def('link to this setting')

export const settingComment = def('Setting comment')
export const commentPlaceholder = def('Comment. Links are clickable.')
export const showMore = def('more')
export const showLess = def('less')
// tags a change-list row whose path is a comment rather than the setting it annotates
export const commentChange = def('comment')

// labels for one item of a list setting in the change list
export const changeAdded = def('Added')
export const changeRemoved = def('Removed')
export const changeMoved = def((from: number, to: number) => t('Moved from position {from} to {to}', { from, to }))
export const commentedMarker = def('Has comments')

export const advanced = def('Advanced')

// a longer explanation folded behind a `?`, so compact editors can drop their inline descriptions
export const help = def('Help')

// only the first few validation errors on a field are listed; the rest are counted
export const moreIssues = def('+{count} more', (count: number) => ({ count }))

// -------- the generic leaf controls --------

export const addItem = def('Add')

export const emptyList = def('Empty.')

export const noEntries = def('No entries.')

export const addEntry = def('Add…')

export const newEntryKey = def('new key')

// the checkbox that puts a nullable field back to null
export const unsetField = def('unset')

export const enumValuePicker = def('Value')

// a duration field with no schema default of its own still wants a format hint
export const durationExample = def('e.g. 30m')

// -------- per-field reset --------

export const resetToSaved = def('Reset to saved value ({value})', (value: string) => ({ value }))

export const alreadySaved = def('Already matches the saved value ({value})', (value: string) => ({ value }))

export const resetToDefault = def('Reset to default ({value})', (value: string) => ({ value }))

export const alreadyDefault = def('Already matches the default ({value})', (value: string) => ({ value }))

// how a saved or default value is spelled in the reset tooltips, for the values that have no useful literal form
export const defaultValueWords = { unset: 'unset', on: 'on', off: 'off', empty: '(empty)' }

// -------- the server agent token --------

export const passwordPlaceholder = def('Password')

export const serverAgentTokenPlaceholder = def('Server agent token')

export const showToken = def('Show token')

export const hideToken = def('Hide token')

export const copyToken = def('Copy token')

export const generateToken = def('Generate')

export const serverAgentTokenBlurb = def('The server agent authenticates with this token, so treat it like a password.')

export const serverAgentSetupGuide = def('Server agent setup guide')

export const loadingEmojis = def('Loading emojis...')

// -------- the pool config window --------

export const poolConfigTitle = def('Pool Configuration')

export const readOnlyBadge = def('Read-only')

export const poolFiltersTab = def('Filters')

export const resetChanges = def('Reset changes')

export const saveChanges = def('Save Changes')

export const discordMessageContentMissing = def(
	"SLM can't read messages in your discord server, so this does nothing. Switch on Message Content Intent for the bot in the discord developer portal, then restart SLM.",
)

export const serverUnresolved = def(
	'{count, plural, one {One server named here no longer exists} other {# servers named here no longer exist}}. The raw id is shown; pick another or remove it.',
	(count: number) => ({ count }),
)

// -------- the emoji picker's categories --------

export const emojiCategories = {
	custom: def('Discord Emojis'),
	suggested: def('Recently Used'),
	smileys_people: def('Smileys & People'),
	animals_nature: def('Animals & Nature'),
	food_drink: def('Food & Drink'),
	travel_places: def('Travel & Places'),
	activities: def('Activities'),
	objects: def('Objects'),
	symbols: def('Symbols'),
	flags: def('Flags'),
}

// -------- editor modes --------

export const guiMode = def('GUI')

export const yamlMode = def('YAML')

// what a yaml editor is headed with when its caller names nothing more specific
export const yamlEditorLabel = def('Settings')

export const invalidJson = def('Invalid JSON')

// -------- server pickers --------

export const serverPicker = def('Server')

export const serversPicker = def('Servers')

// -------- rotation tag pickers --------

export const rotationTagPicker = def('Rotation tag')

export const rotationTagUnresolved = def('The rotation tag named here no longer exists. The raw id is shown; pick another or clear it.')

// -------- setting and group names in the settings form and its table of contents --------

export const settingsGroupNames: Record<SettingsGroupSlug, TString> = {
	rbac: t('Permissions & Roles'),
	'warns-and-broadcasts': t('Warns & Broadcasts'),
	commands: t('In-game Commands'),
	players: t('Players & Balance'),
	layers: t('Layers'),
	misc: t('Miscellaneous'),
}

// A setting's name, description and option names come from its schema (see @/models/schema-docs.models). A node
// without them is a plugin's, whose schema carries plain English, so that is shown as is.

// `node` is the JSON schema node for the setting, as rendered; `key` names it when the schema does not
export function settingLabel(node: unknown, key: string): TString {
	return SDoc.read(node)?.label ?? raw(Str.humanize(key))
}

export function settingDescription(node: unknown): TString | undefined {
	const doc = SDoc.read(node)
	if (doc?.description) return doc.description
	const plain = (node as { description?: unknown } | undefined)?.description
	return typeof plain === 'string' ? raw(plain) : undefined
}

// the name of one value of an enum, or one branch of a discriminated union
export function settingOption(node: unknown, value: string): TString {
	return SDoc.read(node)?.options?.[value] ?? raw(value)
}
