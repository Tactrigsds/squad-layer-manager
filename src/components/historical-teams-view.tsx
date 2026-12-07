import * as Icons from 'lucide-react'
import React from 'react'

import { PlayerDisplay } from '@/components/player-display'
import { SquadDisplay } from '@/components/squad-display'
import { StatsSortOptions } from '@/components/stats-sort-options'
import { statMetricLabel } from '@/components/stats-sort-options.helpers'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import * as HistoricalTeamsPrt from '@/frame-partials/historical-teams.partial'
import type * as SquadServerFrame from '@/frames/squad-server.frame'
import * as Str from '@/lib/string-utils'
import { useDebounced } from '@/lib/use-debounce'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as CHAT_Msgs from '@/messages/chat.messages'
import * as MsgFmt from '@/messages/format'
import * as SM_Msgs from '@/messages/squad.messages'
import * as CHAT from '@/models/chat.models'
import type * as MH from '@/models/match-history.models'
import * as ClientOnlySettings from '@/systems/client-only-settings.client'
import { tr } from '@/systems/messages.client'
import * as SettingsClient from '@/systems/settings.client'

import { type HistoricalMember, type HistoricalSquadGroup, Sel, type SortedHistoricalTeam } from './historical-teams-view.helpers'

export type Stores = SquadServerFrame.KeyProp & HistoricalTeamsPrt.KeyProp

export default function HistoricalTeamsView(props: { stores: Stores; match: MH.MatchDetails; events: CHAT.EventEnriched[] }) {
	const teams = Zus.useStore(
		props.stores.historicalTeams,
		ClientOnlySettings.Store,
		SettingsClient.PublicSettingsStore,
		Sel.sortedTeams(props.events, props.match.layerId, props.match.ordinal),
	)
	const matchId = props.match.historyEntryId

	return (
		<ScrollArea className="h-full">
			<div className="pe-4 @container">
				<HistoricalTeamsControls stores={props.stores} />
				<div className="grid grid-cols-1 @[560px]:grid-cols-2 gap-x-6 gap-y-4 items-start">
					{teams.map((team) => (
						<TeamColumn key={team.display.label} team={team} matchId={matchId} stores={props.stores} />
					))}
				</div>
			</div>
		</ScrollArea>
	)
}

const SEARCH_DEBOUNCE_MS = 150

function HistoricalTeamsHelp() {
	const settings = Zus.useStore(SettingsClient.PublicSettingsStore, Sel.attributionSettings)
	return (
		<Tooltip help>
			<TooltipTrigger asChild>
				<button type="button" className="fd-btn fd-btn-ghost fd-btn-ico fd-btn-sm ms-auto" aria-label={tr.text(SM_Msgs.help())}>
					<Icons.CircleHelp />
				</button>
			</TooltipTrigger>
			<TooltipContent className="max-w-xs space-y-1.5">
				<p>{tr.text(CHAT_Msgs.historicalTeamsHelpTeam())}</p>
				<p>{tr.text(CHAT_Msgs.historicalTeamsHelpCounted())}</p>
				<ul className="list-disc ps-4">
					{settings.minTimeOnTeamMinutes > 0 && (
						<li>{tr.text(CHAT_Msgs.historicalTeamsHelpMinTime(settings.minTimeOnTeamMinutes))}</li>
					)}
					{settings.minTeamTimeShare > 0.5 && <li>{tr.text(CHAT_Msgs.historicalTeamsHelpMinShare(settings.minTeamTimeShare))}</li>}
					<li>{tr.text(CHAT_Msgs.historicalTeamsHelpSquad())}</li>
					<li>{tr.text(CHAT_Msgs.historicalTeamsHelpCombat())}</li>
				</ul>
				<p>{tr.text(CHAT_Msgs.historicalTeamsHelpFlagged())}</p>
			</TooltipContent>
		</Tooltip>
	)
}

function HistoricalTeamsControls(props: { stores: HistoricalTeamsPrt.KeyProp }) {
	const stores = props.stores
	const sort = Zus.useStore(stores.historicalTeams, HistoricalTeamsPrt.Sel.sort)
	const countedOnly = Zus.useStore(stores.historicalTeams, HistoricalTeamsPrt.Sel.countedOnly)
	const countedOnlyId = React.useId()
	const [open, setOpen] = React.useState(false)
	// read once: the input is uncontrolled, so the store only seeds it
	const [initialSearch] = React.useState(() => Zus.getState(stores.historicalTeams, HistoricalTeamsPrt.Sel.search))
	const onSearchChange = React.useCallback((query: string) => HistoricalTeamsPrt.Actions.setSearch(stores, query), [stores])
	const setSearch = useDebounced({ delay: SEARCH_DEBOUNCE_MS, onChange: onSearchChange })
	const extraKeys = [
		{ key: 'name' as const, label: tr.text(CHAT_Msgs.historicalSortName()) },
		{ key: 'time' as const, label: tr.text(CHAT_Msgs.historicalSortTime()) },
	]
	const sorted = sort.key !== 'default'
	const keyLabel = (key: Exclude<CHAT.HistoricalTeamsSort['key'], 'default'>) =>
		extraKeys.find((k) => k.key === key)?.label ?? tr.text(statMetricLabel(key as CHAT.StatMetric))
	return (
		<div className="flex flex-wrap items-center gap-1.5 px-1 pb-2">
			<Input
				containerClassName="min-w-0 flex-[0_1_180px]"
				placeholder={tr.text(SM_Msgs.searchPlayers())}
				defaultValue={initialSearch}
				onChange={(e) => setSearch(e.target.value)}
			/>
			<div className="flex items-center gap-1.5" title={tr.text(CHAT_Msgs.countedOnlyHint())}>
				<Checkbox
					id={countedOnlyId}
					checked={countedOnly}
					onCheckedChange={(checked) => HistoricalTeamsPrt.Actions.setCountedOnly(stores, checked)}
				/>
				<Label htmlFor={countedOnlyId} className="fd-lbl-plain">
					{tr.text(CHAT_Msgs.countedOnly())}
				</Label>
			</div>
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger asChild>
					<Button size="sm" variant="outline" className={cn('min-w-0', sorted && 'text-primary')}>
						<Icons.ArrowUpDown />
						<span className="truncate">
							{sort.key !== 'default'
								? tr.text(SM_Msgs.statsSortLabel(sort.scope, keyLabel(sort.key)))
								: tr.text(CHAT_Msgs.historicalSortButton())}
						</span>
						{sorted && <span className="font-mono">{sort.desc ? '↓' : '↑'}</span>}
					</Button>
				</PopoverTrigger>
				<PopoverContent align="start" className="w-auto max-w-80 p-1">
					<StatsSortOptions
						scope={sorted ? sort.scope : null}
						sortKey={sorted ? sort.key : 'kills'}
						desc={sort.desc}
						extraKeys={extraKeys}
						onPick={(pick) => HistoricalTeamsPrt.Actions.setSort(stores, pick)}
						onClear={() => {
							HistoricalTeamsPrt.Actions.setSort(stores, CHAT.DEFAULT_HISTORICAL_TEAMS_SORT)
							setOpen(false)
						}}
					/>
				</PopoverContent>
			</Popover>
			<HistoricalTeamsHelp />
		</div>
	)
}

function TeamColumn(props: { team: SortedHistoricalTeam; matchId: number; stores: SquadServerFrame.KeyProp }) {
	const team = props.team
	return (
		<section aria-label={team.display.label} className="min-w-0">
			<h3 className="flex items-center gap-2 text-sm font-semibold border-b pb-1 mb-1.5">
				<span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: team.display.color }} />
				<span className="truncate">{team.display.label}</span>
				<span className="ms-auto text-xs font-normal text-muted-foreground whitespace-nowrap">
					{tr.text(SM_Msgs.squadRowCount(team.shownCount, team.playerCount))}
				</span>
			</h3>
			{team.shownCount === 0 ? (
				<p className="px-2 text-xs text-muted-foreground">{tr.text(CHAT_Msgs.noHistoricalPlayersMatch())}</p>
			) : team.layout.kind === 'squads' ? (
				<ul className="flex flex-col gap-1.5">
					{team.layout.squads.map((group) => (
						<li key={group.squad?.uniqueId ?? 'unassigned'}>
							<SquadHeading group={group} matchId={props.matchId} stores={props.stores} />
							<ul className="flex flex-col">
								{group.members.map((member) => (
									<MemberRow key={member.player.ids.eos} member={member} matchId={props.matchId} stores={props.stores} />
								))}
							</ul>
						</li>
					))}
				</ul>
			) : (
				<ul className="flex flex-col">
					{team.layout.members.map((member) => (
						<MemberRow key={member.player.ids.eos} member={member} matchId={props.matchId} stores={props.stores} showSquad />
					))}
				</ul>
			)}
		</section>
	)
}

function SquadHeading(props: { group: HistoricalSquadGroup; matchId: number; stores: SquadServerFrame.KeyProp }) {
	const { squad, score } = props.group
	const kd = Str.formatRatio(score.kills, score.deaths)
	return (
		<div className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
			{squad ? (
				<SquadDisplay squad={squad} matchId={props.matchId} showMenu={false} stores={props.stores} className="min-w-0" />
			) : (
				<span className="font-bold">{tr.text(CHAT_Msgs.unassignedSquad())}</span>
			)}
			{squad && (
				<span className="ms-auto font-mono whitespace-nowrap" title={tr.text(CHAT_Msgs.squadScoreHint(kd))}>
					{score.kills}/{score.wounds}/{score.deaths}
					<span className="ms-1.5">{kd}</span>
				</span>
			)}
		</div>
	)
}

function MemberRow(props: { member: HistoricalMember; matchId: number; stores: SquadServerFrame.KeyProp; showSquad?: boolean }) {
	const member = props.member
	return (
		<li className={cn('flex flex-wrap items-center gap-x-1.5 text-sm ps-2 min-w-0', !member.eligible && 'opacity-60')}>
			{props.showSquad && (
				<span
					className="min-w-[2ch] shrink-0 text-end font-mono text-xs text-muted-foreground"
					title={member.squad?.squadName ?? tr.text(CHAT_Msgs.unassignedSquad())}
				>
					{member.squad?.squadId ?? '-'}
				</span>
			)}
			{/* the context menu's actions target the live server, where this roster's players may no longer be */}
			<PlayerDisplay
				player={member.player}
				matchId={props.matchId}
				stores={props.stores}
				className="min-w-0 flex-[1_1_5rem] truncate"
				disableContextMenu
			/>
			<span className="ms-auto font-mono text-xs whitespace-nowrap" title={tr.text(CHAT_Msgs.scorelineHint())}>
				{member.stats.kills}/{member.stats.wounds}/{member.stats.deaths}
			</span>
			{member.stats.teamkills > 0 && (
				<span
					className="font-mono text-xs tabular-nums text-destructive font-semibold whitespace-nowrap"
					title={tr.text(SM_Msgs.teamKillsHint())}
				>
					{tr.text(SM_Msgs.teamKillsCount(member.stats.teamkills))}
				</span>
			)}
			<span
				className="text-xs text-muted-foreground tabular-nums whitespace-nowrap"
				title={tr.text(CHAT_Msgs.timeOnTeam(MsgFmt.formatIntervalCompact(member.timeMs)))}
			>
				{MsgFmt.formatIntervalCompact(member.timeMs)}
			</span>
			{/* only stints worth naming: the compact format rounds anything shorter up to "1m", which overstates a
			 few seconds spent on the wrong side while the roster settled */}
			{member.otherTeamMs >= 60_000 && (
				<Tooltip>
					<TooltipTrigger asChild>
						<Icons.ArrowLeftRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
					</TooltipTrigger>
					<TooltipContent>{tr.text(CHAT_Msgs.alsoOnOtherTeam(MsgFmt.formatIntervalCompact(member.otherTeamMs)))}</TooltipContent>
				</Tooltip>
			)}
			{!member.eligible && (
				<Tooltip>
					<TooltipTrigger asChild>
						<Icons.TriangleAlert className="h-3.5 w-3.5 shrink-0 text-warn" />
					</TooltipTrigger>
					<TooltipContent>
						<p>{tr.text(CHAT_Msgs.notInBreakdown())}</p>
						<ul className="list-disc ps-4 text-muted-foreground">
							{member.exclusionReasons.map((reason) => (
								<li key={reason}>{tr.text(CHAT_Msgs.exclusionReasonLabels[reason])}</li>
							))}
						</ul>
					</TooltipContent>
				</Tooltip>
			)}
		</li>
	)
}
