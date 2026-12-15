// static-render calls these components directly, so the react compiler must not inject its memo-cache hook
'use no memo'

// The inline pieces a feed row is made of -- a player, a squad, a team, a layer, a timestamp -- as inert jsx:
// no hooks, no handlers, every interaction an attribute the delegated handlers read (see render-context.ts).
//
// These are the single implementation, rendered three ways: mounted directly where a react tree wants one
// piece (player-display.tsx and friends), rendered to strings client-side for the activity feed, and rendered
// to strings on the server for history results.

import { formatInTimeZone } from 'date-fns-tz'
import React from 'react'

import { PlayerName } from '@/components/player-name'
import * as Typo from '@/components/typography'
import { withThrown } from '@/lib/error'
import * as Obj from '@/lib/object-utils'
import * as TZ from '@/lib/time-zones'
import { isNullOrUndef } from '@/lib/type-guards'
import { cn } from '@/lib/utils'
import * as HistoryMsgs from '@/messages/history.messages'
import * as I18n from '@/messages/i18n'
import * as L_Msgs from '@/messages/layer.messages'
import * as SM_Msgs from '@/messages/squad.messages'
import * as DH from '@/models/display-helpers.models'
import { WINDOW_ID } from '@/models/draggable-windows.models'
import * as KIT from '@/models/kit-icons.models'
import * as LQY from '@/models/layer-queries.models'
import * as L from '@/models/layer.models'
import * as MH from '@/models/match-history.models'
import * as SM from '@/models/squad.models'

import { formatDateTime } from './format'
import { Icon } from './icons'
import * as RC from './render-context'

// -------- time --------

// `HH:mm` in local time, by hand: this runs once per row and date-fns' formatter is not worth it for two fields.
// The full timestamp the tooltip shows is not built here at all -- the epoch rides on the element and the tooltip
// formats it when it opens (see TIP_TIME_ATTR).
function shortTime(time: number) {
	const at = new Date(time)
	const hours = at.getHours()
	const minutes = at.getMinutes()
	return `${hours < 10 ? '0' : ''}${hours}:${minutes < 10 ? '0' : ''}${minutes}`
}

export function EventTime(props: { time: number }) {
	const zone = RC.currentTimeZone()
	let text: string
	if (zone) text = RC.usingFullTimestamps() ? TZ.formatDateTime(props.time, zone) : formatInTimeZone(props.time, zone, 'HH:mm')
	else text = RC.usingFullTimestamps() ? formatDateTime(props.time) : shortTime(props.time)
	return (
		<>
			<button
				type="button"
				className="shrink-0"
				data-state="closed"
				{...{ [RC.TIP_TIME_ATTR]: props.time, [RC.TIP_TIME_ZONE_ATTR]: zone }}
			>
				<span dir="ltr" className="text-muted-foreground font-mono text-xs whitespace-nowrap">
					{text}
				</span>
			</button>
			<RowMatchId />
		</>
	)
}

// Which match a row came from, drawn only where the ambient says the feed spans matches -- so a dashboard
// feed of one match is unchanged. Beside the time rather than inside its button, and here rather than in
// EventLine because a chat row builds its own line and skips that. See RC.setRowMatchId for why it is not a
// prop. A click copies the id and pins its tooltip, which is how its layer link is reached (see interactions.ts).
function RowMatchId() {
	const matchId = RC.currentRowMatchId()
	if (matchId === undefined) return null
	return (
		<button
			type="button"
			className="inline-flex shrink-0 items-center gap-1 text-muted-foreground/60 hover:text-foreground transition-colors"
			title={I18n.ambient.text(HistoryMsgs.copyMatchId())}
			data-state="closed"
			{...{ [RC.TIP_MATCH_ATTR]: matchId }}
		>
			<span className="font-mono text-2xs ltr-isolate">#{matchId}</span>
			<Icon name="Copy" className="h-3 w-3" />
		</button>
	)
}

// -------- layers --------

export function MapLayerDisplay(props: { layer: string; extraStyles?: Record<string, string | undefined>; className?: string }) {
	const styles = props.extraStyles ?? {}
	let segments = L.parseLayerStringSegment(props.layer)
	if (segments) segments = L.applyBackwardsCompatMappings(segments)
	if (!segments || segments.Gamemode === 'Training') return segments?.Map ?? props.layer
	const collection = segments.Collection ? L.StaticLayerComponents.collectionAbbreviations[segments.Collection] : null
	return (
		<span className={cn(styles.Layer, styles.Size, props.className)}>
			<span className={styles.Map}>{segments.Map}</span>
			{segments.Gamemode && (
				<>
					_<span className={styles.Gamemode}>{segments.Gamemode}</span>
				</>
			)}
			{segments.LayerVersion && (
				<>
					_<span className={styles.Layer}>{L.layerVersionNameSegment(segments.LayerVersion)}</span>
				</>
			)}
			{segments.Collection && collection !== null && (
				<>
					_<span className={styles.Collection}>{collection}</span>
				</>
			)}
		</span>
	)
}

// -------- teams --------

const TEAM_NAME_COLOR = '--team-name-color'
const trTeamName = I18n.ambient.withTags({
	team: (chunks) => (
		<span className="font-semibold" style={{ color: `var(${TEAM_NAME_COLOR})` }}>
			{chunks}
		</span>
	),
})

export function TeamIndicator(props: { team: MH.NormedTeamId | SM.TeamId }) {
	return (
		<span className="font-mono text" style={{ color: DH.TEAM_COLORS[`team${props.team}`] }}>
			({props.team})
		</span>
	)
}

export type TeamFactionProps = {
	className?: string
	parity: number
	layer: L.UnvalidatedLayer | L.LayerId
	team: SM.TeamId
	includeUnits?: boolean
	showAltTeamIndicator?: boolean
	leadWithTeamName?: boolean
	/** drops the word "current" from a leading team name. For a header too narrow to spend six characters on it. */
	hideCurrentWord?: boolean
	extraStyles?: Record<keyof L.KnownLayer, string | undefined>
	/** whether teams read as A/B rather than 1/2; resolved by the caller from the global setting */
	normalized: boolean
}

export function TeamFactionDisplay(props: TeamFactionProps) {
	const displayTeamsNormalized = props.normalized
	const [partialLayer, error] = withThrown(() => L.toLayer(props.layer))

	if (error || !partialLayer) {
		const layerId = typeof props.layer === 'object' ? props.layer.id : props.layer
		return (
			<span
				className="inline-block whitespace-nowrap text-destructive cursor-help"
				{...{
					[RC.TIP_HEADING_ATTR]: I18n.ambient.text(SM_Msgs.failedToParseLayer()),
					[RC.TIP_ATTR]: error instanceof Error ? error.message : 'Unknown error',
				}}
			>
				{String(layerId)}
			</span>
		)
	}

	const allianceProp = props.team === 1 ? 'Alliance_1' : 'Alliance_2'
	const factionProp = props.team === 1 ? 'Faction_1' : 'Faction_2'
	const unitProp = props.team === 1 ? 'Unit_1' : 'Unit_2'

	const faction = partialLayer[factionProp]
	if (!faction) return null

	const unit = partialLayer[unitProp]
	const shortUnit = unit !== undefined ? DH.toShortUnit(unit) : undefined

	const attrs = [
		{ color: [DH.TEAM_COLORS.team1, DH.TEAM_COLORS.team2][props.team - 1], id: props.team },
		{
			color: [DH.TEAM_COLORS.teamA, DH.TEAM_COLORS.teamB][(props.parity + props.team - 1) % 2],
			id: MH.getNormedTeamId(props.team, props.parity),
		},
	] as { color: string; id: MH.NormedTeamId | SM.TeamId }[]
	if (displayTeamsNormalized) attrs.reverse()

	const factionElt = (
		<span className={cn(props.extraStyles?.[allianceProp], props.extraStyles?.[factionProp])}>
			{props.leadWithTeamName ? trTeamName.richText(L_Msgs.teamName(attrs[0].id, faction, !props.hideCurrentWord)) : faction}
		</span>
	)

	return (
		<span className={cn('inline-block whitespace-nowrap', props.className)}>
			<span
				title={I18n.ambient.text(L_Msgs.teamName(attrs[0].id))}
				style={props.leadWithTeamName ? ({ [TEAM_NAME_COLOR]: attrs[0].color } as React.CSSProperties) : { color: attrs[0].color }}
				className={props.leadWithTeamName ? 'font-normal text-muted-foreground' : 'font-semibold'}
			>
				{factionElt}
				{props.includeUnits && shortUnit && <span className={props.extraStyles?.[unitProp]}> {shortUnit}</span>}
				{props.showAltTeamIndicator && <TeamIndicator team={attrs[1].id} />}
			</span>
		</span>
	)
}

function teamsDisplayPair(
	layer: L.UnvalidatedLayer | L.LayerId,
	teamParity: number | undefined,
	displayLayersNormalized: boolean,
	extraStyles?: Record<keyof L.KnownLayer, string | undefined>,
	includeUnits = true,
	showTeamIndicators = true,
): [React.ReactNode, React.ReactNode] {
	const parity = teamParity ?? 0
	const [left, right] = MH.getDisplayedTeamOrder(parity, displayLayersNormalized).map((normedTeam) => (
		<TeamFactionDisplay
			key={normedTeam}
			parity={parity}
			includeUnits={includeUnits}
			layer={layer}
			team={MH.getDenormedTeamId(normedTeam, parity)}
			showAltTeamIndicator={showTeamIndicators}
			normalized={displayLayersNormalized}
			extraStyles={extraStyles}
		/>
	))
	return [left, right]
}

export type MatchTeamProps = {
	matchId?: number | null
	teamId: SM.TeamId | MH.NormedTeamId
	includeUnits?: boolean
	showAltTeamIndicator?: boolean
	leadWithTeamName?: boolean
	className?: string
}

export function MatchTeamDisplay(props: MatchTeamProps & { ctx: RC.RenderCtx }) {
	const { ctx } = props
	let match: MH.MatchDetails | undefined
	if (props.matchId === undefined || props.matchId === null) {
		match = ctx.latestMatch
		if (!match?.isCurrentMatch) return null
	} else {
		match = ctx.matchById(props.matchId)
	}
	if (!match) return null
	return (
		<TeamFactionDisplay
			normalized={ctx.displayTeamsNormalized}
			className={props.className}
			parity={match.ordinal}
			team={MH.getDenormedTeamId(props.teamId, match.ordinal)}
			layer={match.layerId}
			includeUnits={props.includeUnits}
			showAltTeamIndicator={props.showAltTeamIndicator}
			leadWithTeamName={props.leadWithTeamName}
		/>
	)
}

// -------- short layer name --------

const BACKFILLED_STYLE = 'text-text-3'

export type ShortLayerNameProps = {
	normalized: boolean
	// false for a layer outside any match, such as one picked into a filter, where which side a team plays on means
	// nothing: the teams show in the layer's own order without side markers, whatever `normalized` says
	teamSides?: boolean
	layerId: L.LayerId
	teamParity?: number
	backfillLayerId?: L.LayerId
	matchDescriptors?: LQY.MatchDescriptor[]
	allowShowInfo?: boolean
	/** the match the layer was played in, which the layer's context menu then also acts on */
	historyEntryId?: number
	tourId?: string
	className?: string
}

export function ShortLayerNameContent(props: ShortLayerNameProps) {
	const partialLayer = Obj.trimUndefined(L.toLayer(props.layerId))
	const backfillLayer = props.backfillLayerId ? L.toLayer(props.backfillLayerId) : undefined

	let violated: Map<keyof L.KnownLayer, LQY.MatchDescriptor> = new Map()
	if (props.matchDescriptors && !isNullOrUndef(props.teamParity)) {
		violated = LQY.resolveRepeatedFieldToDescriptorMap(props.matchDescriptors, props.teamParity)
	}
	const combineStyles = (prop: keyof L.KnownLayer) => {
		const styles: string[] = []
		if (!partialLayer[prop] && !!backfillLayer?.[prop]) styles.push(BACKFILLED_STYLE)
		if (violated.has(prop)) styles.push(Typo.ConstraintViolationDescriptor)
		return styles.length > 0 ? styles.join(' ') : undefined
	}
	const extraStyles = {
		id: undefined,
		Layer: combineStyles('Layer'),
		Size: combineStyles('Size'),
		Map: combineStyles('Map'),
		Gamemode: combineStyles('Gamemode'),
		LayerVersion: combineStyles('LayerVersion'),
		Faction_1: combineStyles('Faction_1'),
		Unit_1: combineStyles('Unit_1'),
		Alliance_1: combineStyles('Alliance_1'),
		Faction_2: combineStyles('Faction_2'),
		Unit_2: combineStyles('Unit_2'),
		Alliance_2: combineStyles('Alliance_2'),
		Collection: combineStyles('Collection'),
	} satisfies Record<keyof L.KnownLayer, string | undefined>

	if (!partialLayer.Layer) return <span className="ltr-isolate">{L.toLayerText(props.layerId)}</span>

	const backfilled = { ...(backfillLayer ?? {}), ...partialLayer }
	const hasFactions = !!backfilled.Faction_1 && !!backfilled.Faction_2
	const [leftTeamElt, rightTeamElt] = hasFactions
		? props.teamSides === false
			? teamsDisplayPair(backfilled, 0, false, extraStyles, true, false)
			: teamsDisplayPair(backfilled, props.teamParity ?? 0, props.normalized, extraStyles)
		: [null, null]

	return (
		<>
			{backfilled.Layer && <MapLayerDisplay layer={backfilled.Layer} extraStyles={extraStyles} />}
			{hasFactions && (
				<>
					<Icon name="Dot" className="inline-block h-4 w-6 self-center align-middle" />
					{/* one flex item, so a narrow container moves both teams down together and only splits them when
					    they do not fit on a line of their own */}
					<span className="inline-flex flex-wrap items-baseline">
						{leftTeamElt}
						<span className="mx-1">{I18n.ambient.text(L_Msgs.versus())}</span>
						{rightTeamElt}
					</span>
				</>
			)}
		</>
	)
}

// A layer the server held as its next layer during match `matchId`, which it can only play as the match right after.
// Its teams take that match's sides. Not for a layer only queued: the queue's head can play later, or never, when
// SLM is not the one setting the server's next layer. Without the match loaded, the teams show without sides.
export function NextLayerName(props: { ctx: RC.RenderCtx; matchId: number | null; layerId: L.LayerId; className?: string }) {
	const match = props.ctx.matchById(props.matchId)
	return (
		<ShortLayerName
			normalized={props.ctx.displayTeamsNormalized}
			layerId={props.layerId}
			teamParity={match ? (match.ordinal + 1) % 2 : undefined}
			teamSides={match !== undefined}
			className={props.className}
		/>
	)
}

/** Opens the layer info window. The react ShortLayerName wraps the same content in an OpenWindowInteraction. */
export function LayerInfoButton(props: { layerId: L.LayerId; children: React.ReactNode }) {
	return (
		<button
			type="button"
			className="text-start text-primary underline-offset-4 [&:hover_span]:underline"
			{...RC.windowAttrs({ windowId: WINDOW_ID.enum['layer-info'], arg: { layerId: props.layerId }, preload: true })}
		>
			{props.children}
		</button>
	)
}

/**
 * A layer's name, as the feed draws it.
 *
 * Inline rather than a flex box, so a long "Map_Gamemode_v1 . FactionA vs FactionB" breaks where its line ends. Each
 * segment stays intact because it carries its own nowrap. Inside LayerInfoButton the whole name is still one box,
 * since a button cannot be split across lines.
 */
export function ShortLayerName(props: ShortLayerNameProps) {
	const menu = RC.menuAttrs({
		kind: 'layer',
		layerIds: [props.layerId],
		historyEntryIds: props.historyEntryId === undefined ? undefined : [props.historyEntryId],
	})
	const span = (
		<span data-tour={props.tourId} className={props.className} {...menu}>
			<ShortLayerNameContent {...props} />
		</span>
	)
	if ((props.allowShowInfo ?? true) && L.isKnownLayer(props.layerId))
		return <LayerInfoButton layerId={props.layerId}>{span}</LayerInfoButton>
	return span
}

// -------- players and squads --------

export type PlayerDisplayProps = {
	player: SM.Player
	showTeam?: boolean
	showSquad?: boolean
	showRole?: boolean
	className?: string
	matchId?: number | null
	disableContextMenu?: boolean
	// false where the role is drawn beside the name already
	showKit?: boolean
}

// `groupColor` is for a caller that subscribes to the player's colour itself; a row reads it off the ctx instead
export function PlayerDisplay(props: PlayerDisplayProps & { ctx: RC.RenderCtx; groupColor?: string | null }) {
	const { ctx, player } = props
	const playerId = SM.PlayerIds.getPlayerId(player.ids)
	const groupColor = props.groupColor !== undefined ? props.groupColor : ctx.groupColor(playerId, player)

	const showTeam = !!props.showTeam && player.teamId !== null && props.matchId !== undefined && props.matchId !== null
	const showSquad = !!props.showSquad && player.squadId !== null

	return (
		<span className={cn('inline-flex items-baseline', props.className)}>
			{player.isAdmin && (
				<span
					title={I18n.ambient.text(SM_Msgs.adminBadgeHint())}
					className="inline-block"
					{...RC.adminBadgeAttrs({ teamId: player.teamId, matchId: props.matchId })}
				>
					<Icon name="ShieldCheck" className="h-[1em] w-[1em] text-background fill-admin" />
				</span>
			)}
			{player.isCommander && (
				<span title={I18n.ambient.text(SM_Msgs.commanderBadge())}>
					<Icon name="Star" className="h-3 w-3 text-warn fill-warn shrink-0" />
				</span>
			)}
			{(props.showKit ?? true) && <KitIcon role={player.role} className="me-0.5 self-center" />}
			<button
				type="button"
				className="font-bold hover:underline cursor-pointer"
				style={groupColor ? { color: groupColor } : undefined}
				{...RC.colourAttrs(playerId)}
				{...RC.windowAttrs({
					// frame 'attach', not 'require': the window renders what it can without a live server behind it
					windowId: WINDOW_ID.enum['player-details'],
					arg: { playerId },
					frame: 'attach',
					matchId: props.matchId,
					preload: true,
				})}
				{...(props.disableContextMenu ? {} : RC.menuAttrs({ kind: 'player', playerId }, props.matchId))}
			>
				<PlayerName username={player.ids.username ?? ''} tag={SM.PlayerIds.getTag(player.ids)} />
			</button>
			{(showTeam || showSquad) && (
				<span className="inline-flex flex-nowrap">
					({showTeam && <MatchTeamDisplay ctx={ctx} matchId={props.matchId} teamId={player.teamId!} />}
					{showTeam && showSquad && ', '}
					{showSquad && `${player.squadId})`}
					{!showSquad && ')'}
				</span>
			)}
			{props.showRole && player.role && <span className="text-muted-foreground text-xs">[{SM.toDedupedRoleName(player.role)}]</span>}
		</span>
	)
}

/**
 * The icon of the kit `role` draws, or nothing for a role without one. index.css hides it while the server dashboard
 * hides spoilers, so rows rendered once stay correct as spoilers toggle.
 */
export function KitIcon(props: { role: string | undefined; className?: string }) {
	const kit = KIT.kitOf(props.role)
	if (!kit) return null
	const name = SM.toDedupedRoleName(props.role!)
	return <span role="img" aria-label={name} title={name} data-kit={kit} className={props.className} />
}

export type SquadDisplayProps = {
	squad: Pick<SM.Squad, 'squadId' | 'squadName' | 'teamId'> & { uniqueId?: number }
	className?: string
	showName?: boolean
	showTeam?: boolean
	showMenu?: boolean
	matchId: number
}

export function SquadDisplay(props: SquadDisplayProps & { ctx: RC.RenderCtx }) {
	const { ctx, squad } = props
	const showName = props.showName ?? true
	const isDefaultName = squad.squadName === `Squad ${squad.squadId}`
	const label = isDefaultName ? `Squad ${squad.squadId}` : `Squad ${squad.squadId}${showName ? ` "${squad.squadName}"` : ''}`
	const menuAttrs = (props.showMenu ?? true) ? RC.menuAttrs({ kind: 'squad', squad }, props.matchId) : {}

	const squadLabel =
		squad.uniqueId !== undefined ? (
			<button
				type="button"
				className="min-w-0 truncate hover:underline cursor-pointer font-bold"
				{...RC.windowAttrs({
					windowId: WINDOW_ID.enum['squad-details'],
					arg: { uniqueSquadId: squad.uniqueId },
					frame: 'require',
					matchId: props.matchId,
					preload: true,
				})}
				{...menuAttrs}
			>
				{label}
			</button>
		) : (
			<span className="min-w-0 truncate font-bold" {...menuAttrs}>
				{label}
			</span>
		)

	return (
		<span className={cn('inline-flex max-w-full flex-nowrap items-center gap-1', props.className)}>
			{squadLabel}
			{props.showTeam && (
				<span className="inline-flex flex-nowrap">
					(
					<MatchTeamDisplay ctx={ctx} matchId={props.matchId} teamId={squad.teamId} />)
				</span>
			)}
		</span>
	)
}

// -------- the row shell --------

const EVENT_LINE_CLASS = 'flex gap-1.5 py-[3px] text-xs text-text-2 w-full min-w-0 items-baseline'

/**
 * Shared layout for a feed entry: a non-shrinking time + icon gutter, then a text column that wraps.
 *
 * The text column has to stay a block rather than a flex row -- a flex row can't break between its items, which is
 * what pinned entries to a single line and forced the feed to scroll horizontally. Inline atoms keep themselves
 * intact via their own nowrap, so lines break between them rather than through them.
 *
 * wrap-anywhere rather than wrap-break-word: radix sizes the scroll viewport's content as a table, so the feed's
 * width follows its max-content width. Only `anywhere` shrinks an element's min-content contribution, so it's what
 * stops one long username or unbroken message from widening the whole feed.
 */
export function EventLine(props: {
	time: number
	icon: React.ReactNode
	className?: string
	style?: React.CSSProperties
	children: React.ReactNode
}) {
	return (
		<div className={props.className ? cn(EVENT_LINE_CLASS, props.className) : EVENT_LINE_CLASS} style={props.style}>
			<EventTime time={props.time} />
			{props.icon}
			<div className="grow min-w-0 wrap-anywhere">{props.children}</div>
		</div>
	)
}
