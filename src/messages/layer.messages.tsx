// see settings.messages.tsx on why a messages module with a react target keeps React in scope
import * as React from 'react'

import { def, rt, t } from '@/models/messages.models'

// what the layer table copies, named in the receipt (see Clipboard.copy)
export const setNextCommandsNoun = def((count: number) =>
	t('{count, plural, one {AdminSetNextLayer command} other {# AdminSetNextLayer commands}}', { count }),
)

export const layerIdsNoun = def((count: number) => t('{count, plural, one {layer ID} other {# layer IDs}}', { count }))

export const historyEntryIdsNoun = def((count: number) =>
	t('{count, plural, one {history entry ID} other {# history entry IDs}}', { count }),
)

// -------- the layer table --------

// names the layer actions where they share a menu with actions on something else, e.g. a match history row
export const layerGroup = def('Layer')

export const showDetails = def('Show details')

export const showScores = def('Show scores')

export const copySub = def('Copy...')

export const copyLayerId = def('Copy layer id')

export const copyHistoryEntryId = def('Copy history entry id')

// the sort direction badge on a numeric column header, where the sort is by magnitude
export const sortByMagnitude = def('|x|')

export const layerIndicatorsColumn = def('Layer Indicators')

export const focusLayer = def('Focus Layer')

export const focusLayerShortcut = def('Ctrl+Click')

export const columnPicker = def('Column')

export const toggleColumns = def('Toggle Columns')

export const showSelected = def('Show Selected')

export const resetSelectedLayers = def('Reset Selected Layers')

export const selectedCount = def('{count} selected', (count: number) => ({ count }))

export const randomize = def('Randomize')

export const randomizeHint = def('Randomize layer selection (weighted to preferable layers)')

export const rawLayerPlaceholder = def('Ex: Narva_RAAS_v1 RGF USMC or a layer id')

export const layerFound = def('Layer exists in the database')

// the count is emphasised, which is part of the sentence; the readout styles `strong` itself
export const matchedLayers = def((count: string) => rt('<strong>{count}</strong> matched layers', { count }))

export const noLayersMatched = def('No layers matched')

// -------- the layer table's summary of its results --------

export const tableView = def('Layer table view')

export const resultsView = def('Results')

export const summaryView = def('Summary')

export const distinctValues = def('{count, plural, one {# value} other {# values}}', (count: number) => ({ count }))

export const moreValues = def('{count} more', (count: string) => ({ count }))

export const showAllValues = def('Show all {count}', (count: string) => ({ count }))

export const showFewerValues = def('Show fewer')

export const noValue = def('None')

export const countingValues = def('Counting values')

export const valueRange = def('{min} to {max}', (min: string, max: string) => ({ min, max }))

export const rangeInResults = def('In these results')

export const rangeTrackCaption = def('The track spans every layer. The highlighted part is these results.')

export const noRangeInResults = def('No layer in these results has a value in this column.')

export const readingRange = def('Reading the range of these results')

export const summaryFilters = def('Filters')

export const summaryColumns = def('Columns')

export const summaryScoreRanges = def('Score ranges')

export const summaryFilterColumn = def('Filter')

export const summaryAppliedAsColumn = def('Applied as')

export const summaryMatchesColumn = def('Results that match')

export const summaryRemovesColumn = def('Layers it removes')

export const filterAppliedRegular = def('Applied')

export const filterAppliedInverted = def('Inverted')

export const filterAppliedIndicator = def('Indicator')

export const filterAppliedOff = def('Off')

export const summaryMatchCount = def('{count} ({percent}%)', (count: string, percent: string) => ({ count, percent }))

export const appliedAsHintLabel = def('What each filter state means')

export const appliedAsHintRegular = def('The results hold only layers that match the filter.')

export const appliedAsHintInverted = def('The results hold only layers that do not match the filter.')

export const appliedAsHintIndicator = def('The filter leaves the results alone, and marks each layer in the table by whether it matches.')

export const appliedAsHintOff = def('The filter neither narrows the results nor marks layers in the table.')

export const removesHintLabel = def('How layers removed are counted')

export const removesHintDefinition = def('The number of extra layers that would appear if only this filter were turned off.')

export const removesHintOverlap = def(
	'A layer that several filters exclude is counted for none of them, because turning off one of those filters alone does not bring the layer back. The counts can therefore add up to less than the filters remove together.',
)

export const removesHintOrder = def('The order of the filters does not affect the counts.')

export const initializingDatabase = def('Initializing layer database...')

export const downloadingLayers = def('Downloading layers from server, this may take a few minutes...')

export const loadFailed = def('Error loading layers:')

export const loadFailedUnknown = def('Unknown error')

// -------- the layer info panel --------

export const copySetNextCommand = def('Copy AdminSetNextLayer command')

export const openInPopoutWindow = def('Open in popout window')

export const layerNotFound = def('This layer does not exist.')

export const openInSquadCalc = def('Open in SquadCalc')

export const detailsTab = def('Details')

export const scoresTab = def('Scores')

export const scoresUnavailable = def('Scores are not available for this layer')

export const noDetails = def('No details available')

export const noScores = def('No scores available')

// -------- one team's details --------

// A team named for a reader rather than for a slot. Which scheme applies is the caller's: 'A'/'B' are normalized
// across the swap, 1/2 are the raw slot (see docs/developers/architecture.md). The faction rides in parentheses where the
// layer is known, since a slot name alone does not say who the reader is looking at. `isCurrent` qualifies it as
// the faction of the match in progress, which a surface spanning several matches has to say out loud.
//
// The rich surface tags the two pieces that name the team, the slot and the faction, leaving the parenthetical
// glue between them untagged. Which words those are is the message's; what a caller does with them is not. The
// slot rides in an arg called `slot` because a tag and an arg of the same name would collide in ICU's namespace.

export const teamName = def((team: 'A' | 'B' | 1 | 2, faction?: string | null, isCurrent?: boolean) => {
	const args = { slot: String(team), faction, hasFaction: faction ? 'yes' : 'no', isCurrent: isCurrent ? 'yes' : 'no' }
	return {
		text: t(
			'{slot, select, A {Team A} B {Team B} 1 {Team 1} other {Team 2}}{hasFaction, select, yes { ({isCurrent, select, yes {current } other {}}{faction})} other {}}',
			args,
		),
		richText: rt(
			'<team>{slot, select, A {Team A} B {Team B} 1 {Team 1} other {Team 2}}</team>{hasFaction, select, yes { ({isCurrent, select, yes {current } other {}}<team>{faction}</team>)} other {}}',
			args,
		),
	}
})

export const team1 = def('Team 1')

export const team2 = def('Team 2')

export const team1Vehicles = def('Team 1 Vehicles')

export const team2Vehicles = def('Team 2 Vehicles')

export const startingTickets = def('Starting Tickets:')

// the faction line under a team heading: `<team> (<role>) - <faction> (<unit type>)`
export const teamFactionLine = def((team: string, role: string | undefined, faction: string, unitType: string) =>
	rt('<strong>{team}{hasRole, select, yes { ({role})} other {}}</strong> - {faction} ({unitType})', {
		team,
		role,
		hasRole: role ? 'yes' : 'no',
		faction,
		unitType,
	}),
)

// the same heading in the score grid, where the unit is named rather than typed
export const teamScoreHeading = def((team: string, role: string | undefined, faction: string, unit: string) =>
	rt('<strong>{team}{hasRole, select, yes { ({role})} other {}}</strong> - {faction} {unit}', {
		team,
		role,
		hasRole: role ? 'yes' : 'no',
		faction,
		unit,
	}),
)

export const unknownUnit = def('Unknown')

export const vehicleDelayRespawn = def('Delay/Respawn (in minutes)')

export const vehicleTicketValue = def('Tickets lost when the enemy destroys this vehicle')

export const vehicleType = def('Vehicle Type')

export const vehicleName = def('Name')

// -------- the score bars --------

export const logarithmicScale = def('(logarithmic scale)')

export const balanceDifferential = def('Balance Differential')

// value carries its own sign where the bar has one cutoff per side
export const poolCutoff = def('Pool Cutoff ({value})', (value: string) => ({ value }))

// The number is coloured by which team the difference favours, which no single class on the container can
// express, so the caller renders it and the message positions it.
export const scoreDiff = def((value: React.ReactNode) => rt('(diff: {value})', { value }))

export const scoreUnavailable = def('N/A')

// -------- the layer config summary --------

export const commanderLabel = def('Commander:')

export const commanderDisabled = def('Disabled')

export const lightingLabel = def('Lighting:')

// -------- unparsed layers --------

export const unparsedLayer = def('This layer is unknown and was not able to be fully parsed:')

export const unknownLayer = def('Layer Was parsed, but is unknown')

// between the two teams in a short layer name
export const versus = def('vs')

export const setByLabel = def('Set By')

// -------- the layer set dialogs --------

export const multiLayerPlaceholder = def('Enter one layer per line (e.g. Narva_RAAS_v1 RGF USMC or a layer id)')

export const addLayers = def('{count, plural, =0 {Add Layers} one {Add # Layer} other {Add # Layers}}', (count: number) => ({ count }))

export const pasteErrorsTitle = def('{count, plural, one {# line cannot be added} other {# lines cannot be added}}', (count: number) => ({
	count,
}))

export const pasteErrorLine = def('Line {lineNumber}', (lineNumber: number) => ({ lineNumber }))

export const pasteProblemUnknownLayer = def('unknown layer {value}', (value: string) => ({ value }))

export const pasteProblemUnknownFaction = def('unknown faction {value} for team {team}', (value: string, team: number) => ({
	value,
	team,
}))

export const pasteProblemUnknownUnit = def('unknown unit {value} for team {team}', (value: string, team: number) => ({ value, team }))

export const pasteProblemDidYouMean = def('(did you mean {suggestion}?)', (suggestion: string) => ({ suggestion }))

export const pasteProblemMissingFaction = def('no faction for team {team}', (team: number) => ({ team }))

export const pasteProblemUnavailableFaction = def(
	'{faction} is not available to team {team} on this layer',
	(faction: string, team: number) => ({ faction, team }),
)

export const pasteProblemMirrorMatchup = def('{faction} cannot play against itself', (faction: string) => ({ faction }))

export const pasteErrorUnknownLayer = def('this layer cannot be played with these factions and units')

export const validateLayers = def('Validate layers')

export const validateLayersHelp = def(
	'When this is on, SLM adds nothing until every line names a playable layer. Turn it off to add lines that match no known layer as raw layers.',
)

export const pasteErrorModNotInstalled = def('{collection} is not installed on this server', (collection: string) => ({ collection }))

export const editLayerTitle = def('Edit Layer')

export const submit = def('Submit')

// the picker's mode switch and its phone submit button
export const voteMode = def('Vote')
export const setLayerMode = def('Set Layer')
export const submitCount = def('{count, plural, one {Submit · # layer} other {Submit · # layers}}', (count: number) => ({ count }))

export const addMultipleLayers = def('Add Multiple Layers')

// -------- the picker on a phone --------

// the tabs along the bottom of the picker
export const phoneTabFilters = def('Filters')
export const phoneTabResults = def('Results')
export const phoneTabSummary = def('Summary')

export const defaultFilters = def('Default filters')
export const extraFilters = def('Extra filters')
// the noun the extra filter picker counts its selection in: "Selected extra filters (2)"
export const extraFilterNoun = def('extra filter')
export const extraFiltersHint = def('Extra filters narrow this search without changing the default filters.')
// a pinned filter is one the server configures, which the picker always lists
export const pinnedFilter = def('Pinned')

// the three ways a filter can apply, as a segmented control
export const filterOff = def('Off')
export const filterMatch = def('Match')
export const filterExclude = def('Exclude')

// the count is emphasised, which is part of the sentence; the readout styles `strong` itself
export const filtersOnlyCount = def((count: string) => rt('<strong>{count}</strong> layers match these filters', { count }))
export const searchNotCounted = def(
	'Your search is not counted here. With it, {count, plural, one {# layer matches} other {# layers match}}.',
	(count: number) => ({ count }),
)

export const searchLayers = def('Search layers')
export const closeSearch = def('Close search')
export const clearSearch = def('Clear search')
export const advancedSearch = def('Advanced search')
// the desktop picker's toggle that shows Advanced search beside the results
export const advancedSearchToggle = def('Advanced')
export const searchTips = def('Type maps, gamemodes, sizes, factions, alliances, units or filters.')
export const dismissSearchTips = def('Dismiss search tips')
export const recentSearches = def('Recent searches')
export const clearRecentSearches = def('Clear')
// leads the suggestions offered for a search word that matched nothing
export const didYouMean = def('Did you mean')
// the search box reads back a constraint it cannot write, such as a vehicle or a constraint set to !=
export const unwrittenConstraints = def('Some of these constraints cannot be written as search text. Typing a new search clears them.')

export const sortBy = def('Sort by')
export const defaultOrder = def('Default order')
export const randomOrder = def('Random')
export const reroll = def('Reroll')
export const sortAscending = def('Sort ascending')
export const sortDescending = def('Sort descending')
export const sortAscendingByMagnitude = def('Sort ascending by magnitude')
export const sortDescendingByMagnitude = def('Sort descending by magnitude')

export const clearSelection = def('Clear')
export const continueWithLayers = def('{count, plural, one {Continue with # layer} other {Continue with # layers}}', (count: number) => ({
	count,
}))

export const selectedLayers = def('Selected layers')
export const noLayersSelected = def('No layers selected. Pick layers from the results to add them to the queue.')
export const goToResults = def('Go to results')
export const removeSelectedLayer = def('Remove {layer}', (layer: string) => ({ layer }))
export const addAs = def('Add as')
export const voteModeHint = def('Players vote between the selected layers. The vote is added to the queue as one item.')
export const setLayerModeHint = def('Each selected layer is added to the queue as its own item.')

export const showRawInput = def('Show Raw Input')

export const hideRawInput = def('Hide Raw Input')
