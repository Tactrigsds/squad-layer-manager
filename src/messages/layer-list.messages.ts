import { assertNever, isNullOrUndef } from '@/lib/type-guards'
import * as MsgFmt from '@/messages/format'
import * as CMD from '@/models/command.models'
import * as DH from '@/models/display-helpers.models'
import type * as LGEN from '@/models/layer-generation.models'
import * as LL from '@/models/layer-list.models'
import type * as LQY from '@/models/layer-queries.models'
import * as L from '@/models/layer.models'
import { def, join, raw, type Rendered, rt, t, type TString } from '@/models/messages.models'
import type * as USR from '@/models/users.models'

export const lowQueueItemCount = def(
	'WARNING: only {count, plural, one {# item} other {# items}} in the queue. Consider adding some more',
	(count: number) => ({ count }),
)

export type NextLayerViolations = {
	repeatViolations: LQY.RepeatMatchDescriptor[]
	poolViolations: string[]
	// collections the next layer needs that this server has no mod for
	unsupportedMods: string[]
	// names of configured filters that cannot be applied, so the next layer was not checked against them
	uncheckedFilters: string[]
}

function quotedList(names: string[]) {
	return names.map((name) => `"${name}"`).join(', ')
}

function uncheckedFiltersLine(violations: NextLayerViolations) {
	if (violations.uncheckedFilters.length === 0) return undefined
	return t(
		'WARNING: the next layer was not checked against {count, plural, one {the filter {filterList}, which cannot be applied. Fix the filter in SLM.} other {the filters {filterList}, which cannot be applied. Fix the filters in SLM.}}',
		{ count: violations.uncheckedFilters.length, filterList: quotedList(violations.uncheckedFilters) },
	)
}

// One warn per generation, sent to every admin in game
export const generatedWithoutFilters = def(
	'{kind, select, vote {Next vote was generated} other {Next layer was generated}} without {count, plural, one {the filter {filterList}. The filter cannot be applied. Fix it in SLM.} other {the filters {filterList}. These filters cannot be applied. Fix them in SLM.}}',
	(vote: boolean, filterNames: string[]) => ({
		kind: vote ? 'vote' : 'layer',
		count: filterNames.length,
		filterList: quotedList(filterNames),
	}),
)

// One warn per generation, sent to every admin in game
export const generatorFailed = def(
	"SLM generated the next queue item itself, because the {pluginId} plugin's generator {reason, select, timeout {took too long} invalid-result {returned an invalid result} unavailable {is not running} other {failed}}. Check the plugin in SLM.",
	(pluginId: string, reason: LGEN.GeneratorFailure) => ({ pluginId, reason }),
)

// The next layer cannot load at all, which outranks anything else wrong with it, so it gets its own line.
function unsupportedModsLine(violations: NextLayerViolations) {
	if (violations.unsupportedMods.length === 0) return undefined
	return t('WARNING: this server does not have {modList} installed, so the next layer cannot load.', {
		modList: violations.unsupportedMods.join(', '),
	})
}

// What the next layer breaks, appended to a message that has already named it.
function violationsLine(violations: NextLayerViolations) {
	const repeatedList =
		violations.repeatViolations.length > 0 ? [...new Set(violations.repeatViolations.map((r) => r.field))].join(', ') : undefined
	const poolList = violations.poolViolations.length > 0 ? violations.poolViolations.join(', ') : undefined
	if (!repeatedList && !poolList) return undefined
	return t(
		'{which, select, both {WARNING: repeat violations ({repeatedList}) and pool violations ({poolList})} repeat {WARNING: repeat violations ({repeatedList})} other {WARNING: pool violations ({poolList})}}. Check SLM for more details.',
		{
			repeatedList,
			poolList,
			which: repeatedList && poolList ? 'both' : repeatedList ? 'repeat' : 'pool',
		},
	)
}

export const votePending = def((matchStartTime: Date, threshold: number, autostart: boolean, commands: CMD.CommandConfigs) => ({
	// formatInterval renders for a locale, which ICU cannot carry, so the message resolves per reader
	warn: ({ locale }) => {
		const timeUntilVote = Math.max(0, threshold - (Date.now() - matchStartTime.getTime()))
		const showNextCmd = CMD.buildCommand('showNext', {}, commands, true)[0]
		return t(
			'A Vote is pending{autostart, select, yes { and will be run in {formattedTime}} other {}}. Run {showNextCmd} to preview the vote',
			{
				autostart: autostart ? 'yes' : 'no',
				formattedTime: MsgFmt.formatInterval(timeUntilVote, { round: 'second', locale }),
				showNextCmd,
			},
		)
	},
}))

export const empty = def('WARNING: Queue is empty. Please populate it')

export const abandonedEditsDiscarded = def((draft: 'queue' | 'request') => ({
	toast: [t('Unsaved {draft, select, queue {queue} other {layer request}} edits were discarded: nobody was left editing them', { draft })],
}))

export const opFailed = def(() => ({
	toast: [t('Failed to apply queue operation')],
}))

// Who put the layer at the head of the queue, named only to admins.
function setByDisplay(item: LL.Item | undefined, setByUser: USR.User | undefined) {
	if (!item) return t('Unknown')
	switch (item.source.type) {
		case 'generated':
			return item.source.pluginId ? t('Generated by {pluginId}', { pluginId: item.source.pluginId }) : t('Generated')
		case 'gameserver':
			return t('Game Server')
		case 'ingame-vote':
			return t('In-game vote')
		case 'plugin':
			return t('Set by {pluginId}', { pluginId: item.source.pluginId })
		case 'layer-request':
			return t('Layer request')
		case 'manual':
			return setByUser && item.source.userId === setByUser.discordId
				? t('Set by {displayName}', { displayName: setByUser.displayName })
				: t('Set by {displayName}', { displayName: t('Unknown') })
		case undefined:
		case 'unknown':
			return t('Unknown')
		default:
			assertNever(item.source)
	}
}

export const showNext = def(
	(
		layerQueue: LL.List,
		nextLayer: L.UnvalidatedLayer | null,
		setByUser: USR.User | undefined,
		commands: Record<CMD.CommandId, CMD.CommandConfig>,
		opts?: { updated?: boolean; isAdmin?: boolean; violations?: NextLayerViolations },
	) => ({
		// the per-recipient form: warnAll re-invokes this for each player, which is what lets the layer be rendered
		// from that player's next-team perspective
		warn: (ctx) => {
			const item = layerQueue.length > 0 ? layerQueue[0] : undefined
			const playerNextTeamId = isNullOrUndef(ctx.player.teamId) ? undefined : ctx.player.teamId === 1 ? 2 : 1
			const updated = opts?.updated ? 'yes' : 'no'
			const lines: TString[] = []
			if (item && LL.isVoteItem(item) && nextLayer && L.areLayersCompatible(item.layerId, nextLayer)) {
				if (item.endingVoteState && item.endingVoteState.code === 'ended:winner') {
					let winningLayer: L.LayerId | undefined

					for (const { item: choice } of LL.iterItems(item.choices)) {
						if (item.endingVoteState.winnerId === choice.itemId) {
							winningLayer = item.layerId
							break
						}
					}
					lines.push(
						t('{updated, select, yes {Next Layer changed} other {Next Layer}} (Chosen via vote)\n{layer}', {
							updated,
							layer: winningLayer
								? DH.displayLayer(winningLayer, playerNextTeamId, ['layer', 'factions', 'units'], '\n')
								: t('unknown'),
						}),
					)
				} else {
					if (opts?.updated) {
						const showNextTrigger = CMD.primaryTrigger(commands.showNext)
						const showNextString = showNextTrigger ? CMD.triggerString(showNextTrigger) : 'shownext'
						// only an admin can run it, so only an admin is told how
						lines.push(
							opts.isAdmin
								? t('Next layer Changed. Will be chosen via vote (run with {showNextString}):', { showNextString })
								: t('Next layer Changed. Will be chosen via vote:'),
						)
					} else {
						lines.push(t('Upcoming vote:'))
					}
					lines.push(
						raw(
							MsgFmt.voteChoicesLines(
								item.choices.map((choice) => choice.layerId),
								ctx.locale,
								playerNextTeamId,
								['layer', 'factions', 'units'],
							).join(),
						),
					)
				}
			} else {
				if (nextLayer === null) {
					lines.push(t('No next layer data available'))
				} else {
					lines.push(
						t('{updated, select, yes {Next Layer changed} other {Next Layer}}:\n{layer}\n', {
							updated,
							layer: DH.displayLayer(nextLayer, playerNextTeamId, ['layer', 'factions', 'units'], '\n'),
						}),
					)
				}
			}

			// only show who set the layer to admins
			if (opts?.isAdmin) {
				lines.push(setByDisplay(item, setByUser))
				const unsupportedMods = opts.violations && unsupportedModsLine(opts.violations)
				if (unsupportedMods) lines.push(unsupportedMods)
				const violations = opts.violations && violationsLine(opts.violations)
				if (violations) lines.push(violations)
				const unchecked = opts.violations && uncheckedFiltersLine(opts.violations)
				if (unchecked) lines.push(unchecked)
			}

			return { msg: lines }
		},
	}),
)

export const requestFeedback = def((index: LL.ItemIndex, playerName: string, item: LL.Item) => ({
	warn: {
		msg: join([t('{playerName} has requested feedback for', { playerName }), raw(LL.displayLayerListItem(item, index))]),
	},
}))

// You are the last one editing, so leaving drops the draft rather than handing it on. The browser's own confirm()
// takes a bare string, hence `text`.
export const leavingDiscardsEdits = def(
	'Leaving discards your unsaved edits, since nobody else is editing. Are you sure you want to leave?',
)

export const ownEditsDiscarded = def(() => ({
	toast: [t('Your unsaved edits have been discarded')],
}))

// -------- where a queue item came from --------
// Shown on the source avatar beside a queue item. A manual source names the user instead, so it has no entry here.

export const sourceNames: Record<Exclude<LL.Source['type'], 'manual' | 'plugin' | 'layer-request'>, string> = {
	gameserver: 'Game Server',
	unknown: 'Unknown',
	generated: 'Generated',
	'ingame-vote': 'In-Game Vote',
}

// a plugin source names the plugin, so like a manual one it has no fixed entry above
export const setByPlugin = def('Set by {pluginName}', (pluginName: string) => ({ pluginName }))

export const generatedByPlugin = def('Generated by {pluginName}', (pluginName: string) => ({ pluginName }))

export const setByLabel = def('Set By')

// a layer-request source names whoever asked for the layer, listed under this heading
export const requestedBy = def('Layer requested by')

// -------- the queue item controls --------

export const editItem = def('Edit')

export const swapFactions = def('Swap Factions')

export const deleteItem = def('Delete')

export const cloneItem = def('Clone')

export const addLayersBefore = def('Add Layers Before')

export const addLayersAfter = def('Add Layers After')

export const sendToFront = def('Send to Front')

export const sendToBack = def('Send to Back')

// the choice a vote falls back to, and the one it landed on
export const defaultChoice = def('Default')

export const selectedChoice = def('Selected')

// -------- whether the queue head is what the server will actually play next --------
// Shown on the head item, or for a vote on whichever choice would win right now.

export const isNextLayer = def('Next Layer')

export const isNextLayerBlurb = def('This is the posted next layer on the server.')

export const notNextLayer = def('Not Next Layer')

export const notCurrentNextLayer = def('Not current next layer on server')

export const notNextLayerUnsaved = def('Not Next Layer: Unsaved')

export const notNextLayerUnsavedBlurb = def(
	'The next layer set on the server is still {layer}. Save the changes to set this layer instead. If someone has forgotten to save their changes, use force save:',
	(layer: string) => ({ layer }),
)

// the SlmUpdatesDisabled alert above the queue already explains why, so this badge carries no tooltip
export const notNextLayerBlocked = def('Not Next Layer: Unable To Set')

export const settingNextLayer = def('Setting Next Layer')

export const settingNextLayerBlurb = def('SLM is writing this layer to the game server.')

export const addRotationTitle = def('Add Rotation')

// where new layers go: in place of every layer in the list, ahead of them, or after them
export const placeReplace = def('Replace')

export const placeStart = def('Add to start')

export const placeEnd = def('Add to end')

// heads the queue item menu's entries about the item, under the ones about its layer
export const queueItemGroup = def('Queue item')

// the Add Rotation dialog's tabs: layers pasted one per line, or a rotation saved on the rotations page
export const addRotationPasteTab = def('Paste')

export const addRotationSavedTab = def('Saved Rotation')

export const pasteRotationPlaceholder = def(
	'One layer per line (e.g. Narva_RAAS_v1 RGF USMC or a layer id), or a rotation exported as YAML or plain text',
)

export const searchRotations = def('Search rotations')

export const noRotationsMatch = def('No rotations match.')

export const pickRotationToPreview = def('Select a rotation to see its layers.')

export const addRotationItems = def('{count, plural, =0 {Add Rotation} one {Add # Item} other {Add # Items}}', (count: number) => ({
	count,
}))

// -------- the queue panel --------

export const repeatsDetected = def('Repeats Detected')

export const repeatsBlurb = def(
	'Edits made in this session left the following queued layers repeating elements that violate our configured rules:',
)

export const filterWarnings = def('Filter Warnings')

export const filterWarningsBlurb = def('The following queued layers were edited in this session and trigger filter warnings:')

export const unsupportedMods = def('Mods Not Installed')

export const unsupportedModsBlurb = def(
	'This server cannot load the following queued layers, because the mods they come from are not among its installed mods:',
)

export const clearQueue = def('Clear Queue')

export const fixRepeats = def('Fix Repeats')

export const fixRepeatsHint = def('Reorder the queue and swap teams to clear repeat warnings, with as few changes as possible.')

export const noRepeatsToFix = def(() => ({
	toast: [t('The queue has no repeat warnings to fix')],
}))

export const repeatsUnfixable = def(() => ({
	toast: [t('Neither reordering nor swapping teams clears a repeat warning in this queue')],
}))

export const repeatsFixed = def((before: number, after: number, edits: number, layers: number) => ({
	toast: [
		t('Repeat warnings reduced from {before} to {after}', { before, after }),
		{
			description: t('{edits, plural, one {# edit} other {# edits}} to {layers, plural, one {# layer} other {# layers}}', {
				edits,
				layers,
			}),
		},
	],
}))

export const fixRepeatsFailed = def(() => ({
	toast: [t('Failed to fix repeats')],
}))

export const queueChangedDuringFix = def(() => ({
	toast: [t('The queue changed during the search for a fix. Try again.')],
}))

export const addLayers = def('Add Layers')

export const genVote = def('Gen Vote')

export const reset = def('Reset')

export const saving = def('Saving...')

export const startEditing = def('Start Editing')

export const toggleForceSave = def('Toggle force save')

export const toggleForceSaveHint = def('Toggle Force save (Save even if others are still editing)')

export const forceSaveHint = def('Save changes, even if others are still editing')

export const saveHint = def('Save changes to the queue')

export const finishEditingHint = def('Finish editing the queue')

export const poolConfiguration = def('Pool Configuration')

export const upNext = def('Up Next')

// -------- what set the next layer --------
// The heading names the mechanism; the attributions below finish the sentence "Disabled by ..." / "set by ...".

export const inGameVoteRunning = def('In-Game Vote Running')

export const inGameVoteBlurb = def('The Squad server is running its own vote, which decides the next layer.')

export const currentlyVotingBetween = def('Currently voting between {choices}.', (choices: string) => ({ choices }))

export const slmUpdatesDisabled = def('SLM Updates Disabled')

export const slmUpdatesDisabledBy = def((reason: Rendered) =>
	rt('SLM is not syncing the queue to the squad server. Disabled by {reason}.', { reason }),
)

export const currentNextLayerIs = def((layer: Rendered) => rt('Current next layer on the server is {layer}.', { layer }))

export const disabledByInferredVote = def('in-game voting, most likely: the server stopped having a next layer set')

export const disabledByIngameVote = def('an in-game vote on the Squad server')

export const disabledByIngameAdmin = def('an admin in game')

export const disabledByUnrecorded = def('someone (not recorded)')

export const disabledByUnnamedUser = def('a user')

export const disabledBySlm = def('SLM')

// what the enable button does, which differs when the server is mid-vote
export const clickHere = def('Click Here')

// `button` is the clickHere control
export const enableUpdatesCta = def((button: Rendered, alsoStopsIngameVote: boolean) =>
	rt('{button} to enable SLM Updates{alsoStopsIngameVote, select, yes { and turn off in-game voting on the server} other {}}.', {
		button,
		alsoStopsIngameVote: alsoStopsIngameVote ? 'yes' : 'no',
	}),
)

// headings of the add-layers dialog's Summary tab on a phone
export const addPosition = def('Position')
export const addTags = def('Tags')

// -------- undo and redo --------

// the tooltip of the undo or redo button, naming the edit it reverses or repeats
export const undoTooltip = def(
	'{direction, select, undo {Undo} other {Redo}}: {kind, select, add {add layers} move {move layer} swap_factions {swap factions} edit_layer {change layer} add_tag {add tag} remove_tag {remove tag} add_note {add note} edit_note {edit note} delete_note {delete note} clone {duplicate layer} configure_vote {configure vote} delete {delete layer} clear {clear queue} reset_to_saved {discard edits} other {edit}}',
	(direction: 'undo' | 'redo', kind: string) => ({ direction, kind: kind.replaceAll('-', '_') }),
)

export const undoableDone = def((kind: 'delete' | 'clear' | 'reset-to-saved') => ({
	toast: [t('{kind, select, delete {Layer deleted} clear {Queue cleared} other {Edits discarded}}', { kind })],
}))

// Warns in-game admins when the server's next layer leaves the queue. Sent whether or not warnOnNextLayerChange is on.
export const nextLayerOverridden = def(
	'{named, select, yes {{setBy} set {setLayer} as the next layer outside SLM.} other {{setLayer} was set as the next layer outside SLM.}} SLM set the next layer back to {queueLayer}, the head of its queue. Queue a layer in SLM to play it next.',
	(setLayerId: L.LayerId, queueLayerId: L.LayerId, setBy: string | undefined) => ({
		named: setBy ? 'yes' : 'no',
		setBy,
		setLayer: DH.toFullLayerNameFromId(setLayerId),
		queueLayer: DH.toFullLayerNameFromId(queueLayerId),
	}),
)

export const matchStartedOffQueue = def(
	'This match started on {playingLayer}, not on {expectedLayer}, the next layer the server last reported. The server replaced its next layer without logging the change.',
	(playingLayerId: L.LayerId, expectedLayerId: L.LayerId) => ({
		playingLayer: DH.toFullLayerNameFromId(playingLayerId),
		expectedLayer: DH.toFullLayerNameFromId(expectedLayerId),
	}),
)

export const nextLayerRefused = def(
	'SLM cannot set the next layer to {queueLayer}, the head of its queue. The server kept {serverLayer}.',
	(queueLayerId: L.LayerId, serverLayerId: L.LayerId) => ({
		queueLayer: DH.toFullLayerNameFromId(queueLayerId),
		serverLayer: DH.toFullLayerNameFromId(serverLayerId),
	}),
)
