import * as Zus from '@/lib/zustand'
import type { TerminalShell } from '@/models/server-console.models'

export type ChartsTab = 'teams' | 'scoreline' | 'population'
export const CHARTS_TABS: readonly ChartsTab[] = ['teams', 'scoreline', 'population']
// what the scoreline chart plots over the match; 'lead' is team 1's kills minus team 2's
export type ScorelineMetric = 'kills' | 'deaths' | 'lead' | 'tickets'
export const SCORELINE_METRICS: readonly ScorelineMetric[] = ['tickets', 'kills', 'deaths', 'lead']
// how much the population chart spans: the displayed match, or the last 6 hours, day or week of matches
export type PopulationRange = 'match' | '6h' | '24h' | '7d'
export const POPULATION_RANGES: readonly PopulationRange[] = ['match', '6h', '24h', '7d']
// what the population chart splits the players by, active and idle or team, or its figures over the range instead
export type PopulationSplit = 'activity' | 'teams' | 'stats'
export const POPULATION_SPLITS: readonly PopulationSplit[] = ['activity', 'teams', 'stats']
// how tall the population chart's y axis is: the server's player cap, or fitted to the players drawn
export type PopulationScale = 'max' | 'fitted'
export const POPULATION_SCALES: readonly PopulationScale[] = ['max', 'fitted']
// the parts of the population chart its legend can hide
export type PopulationMark = 'active' | 'idle' | 'queue' | 'matchStart' | 'roundEnd'
const NO_POPULATION_MARKS: readonly PopulationMark[] = []
// mirrors the primary panel codes in models/user-presence.ts (kept as a literal union so this module stays dependency-free)
export type PrimaryPanelTab = 'VIEWING_QUEUE' | 'VIEWING_TEAMS'
// the phone dashboard's screens; the single-column layout folds `matches`, `queue` and `teams` onto its layers screen
export type DashboardTab = 'matches' | 'queue' | 'teams' | 'charts' | 'activity'
export const DASHBOARD_TABS: readonly DashboardTab[] = ['matches', 'queue', 'teams', 'charts', 'activity']

export type ClientOnlySettingsStore = {
	displayTeamsNormalized: boolean
	chartsTab: ChartsTab
	// the Charts panel shows every chart at once instead of one behind tabs
	chartsShowAll: boolean
	scorelineMetric: ScorelineMetric
	populationRange: PopulationRange
	populationSplit: PopulationSplit
	populationScale: PopulationScale
	populationHidden: PopulationMark[]
	primaryPanelTab: PrimaryPanelTab
	// where a bare visit to the dashboard lands; the tab itself lives in the url (see squad-server.client's useDashboardTab)
	dashboardTab: DashboardTab
	// commands the admin pinned to the top of the commands page, in the order they pinned them. Held as CommandIds
	// rather than command strings so a pin survives an admin renaming the command; ids for commands that no longer
	// exist are ignored on read rather than pruned, since a downgrade shouldn't silently drop them.
	pinnedCommands: string[]
	// hides every plugin's slots, decorations, event renderers and styles, to tell a plugin's effect on a page from the app's
	pluginUiDisabled: boolean
	christmasCheerDisabled: boolean
	// the shell the server console writes terminal commands for. null picks one from the browser's platform
	terminalShell: TerminalShell | null
}

export const Store = Zus.createStore<ClientOnlySettingsStore>()(
	Zus.persist<ClientOnlySettingsStore>(
		() => ({
			displayTeamsNormalized: true,
			chartsTab: 'teams',
			chartsShowAll: false,
			scorelineMetric: 'tickets',
			populationRange: 'match',
			populationSplit: 'activity',
			populationScale: 'max',
			populationHidden: [],
			primaryPanelTab: 'VIEWING_QUEUE',
			dashboardTab: 'queue',
			pinnedCommands: [],
			pluginUiDisabled: false,
			christmasCheerDisabled: false,
			terminalShell: null,
		}),
		{
			name: 'settings:v1',
			storage: Zus.createJSONStorage(() => localStorage),
			version: 1,
			// version 0 stored the old default, kills, for everyone, so the new default replaces it
			migrate: (persisted, version) => {
				const state = persisted as ClientOnlySettingsStore
				if (version < 1 && state.scorelineMetric === 'kills') return { ...state, scorelineMetric: 'tickets' }
				return state
			},
		},
	),
)

export namespace Sel {
	// a stored tab this build no longer has falls back to the first
	export function chartsTab(s: ClientOnlySettingsStore): ChartsTab {
		return CHARTS_TABS.includes(s.chartsTab) ? s.chartsTab : CHARTS_TABS[0]
	}
	export function chartsShowAll(s: ClientOnlySettingsStore): boolean {
		return s.chartsShowAll ?? false
	}
	export function scorelineMetric(s: ClientOnlySettingsStore): ScorelineMetric {
		return SCORELINE_METRICS.includes(s.scorelineMetric) ? s.scorelineMetric : SCORELINE_METRICS[0]
	}
	export function populationRange(s: ClientOnlySettingsStore): PopulationRange {
		return POPULATION_RANGES.includes(s.populationRange) ? s.populationRange : POPULATION_RANGES[0]
	}
	export function populationSplit(s: ClientOnlySettingsStore): PopulationSplit {
		return POPULATION_SPLITS.includes(s.populationSplit) ? s.populationSplit : POPULATION_SPLITS[0]
	}
	export function populationScale(s: ClientOnlySettingsStore): PopulationScale {
		return POPULATION_SCALES.includes(s.populationScale) ? s.populationScale : POPULATION_SCALES[0]
	}
	export function populationHidden(s: ClientOnlySettingsStore): readonly PopulationMark[] {
		return s.populationHidden ?? NO_POPULATION_MARKS
	}
	export function terminalShell(s: ClientOnlySettingsStore): TerminalShell {
		if (s.terminalShell === 'posix' || s.terminalShell === 'fish' || s.terminalShell === 'powershell') return s.terminalShell
		return navigator.userAgent.includes('Windows') ? 'powershell' : 'posix'
	}
}

export namespace Actions {
	export function setDisplayTeamsNormalized(value: boolean) {
		Store.setState({ displayTeamsNormalized: value })
	}
	export function setPluginUiDisabled(value: boolean) {
		Store.setState({ pluginUiDisabled: value })
	}
	export function setChristmasCheerDisabled(value: boolean) {
		Store.setState({ christmasCheerDisabled: value })
	}
	export function setChartsTab(value: ChartsTab) {
		Store.setState({ chartsTab: value })
	}
	export function toggleChartsShowAll() {
		Store.setState({ chartsShowAll: !Store.getState().chartsShowAll })
	}
	export function setScorelineMetric(value: ScorelineMetric) {
		Store.setState({ scorelineMetric: value })
	}
	export function setPopulationRange(value: PopulationRange) {
		Store.setState({ populationRange: value })
	}
	export function setPopulationSplit(value: PopulationSplit) {
		Store.setState({ populationSplit: value })
	}
	export function setPopulationScale(value: PopulationScale) {
		Store.setState({ populationScale: value })
	}
	export function togglePopulationMark(mark: PopulationMark) {
		const hidden = Sel.populationHidden(Store.getState())
		Store.setState({ populationHidden: hidden.includes(mark) ? hidden.filter((m) => m !== mark) : [...hidden, mark] })
	}
	export function setPrimaryPanelTab(value: PrimaryPanelTab) {
		Store.setState({ primaryPanelTab: value })
	}
	export function setTerminalShell(value: TerminalShell) {
		Store.setState({ terminalShell: value })
	}
	export function setDashboardTab(value: DashboardTab) {
		Store.setState({ dashboardTab: value })
	}
	export function toggleCommandPinned(commandId: string) {
		const pinned = Store.getState().pinnedCommands
		Store.setState({
			pinnedCommands: pinned.includes(commandId) ? pinned.filter((id) => id !== commandId) : [...pinned, commandId],
		})
	}
}

// legacy alias used by components that imported this as GlobalSettingsStore
export { Store as GlobalSettingsStore }
