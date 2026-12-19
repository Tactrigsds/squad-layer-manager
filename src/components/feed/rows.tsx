// static-render calls these components directly, so the react compiler must not inject its memo-cache hook
'use no memo'

// Every activity feed row that isn't an app event, as inert jsx. App events are the exception and stay in
// live react (see server-event.tsx): they are a fraction of a percent of the feed, and they query, expand and
// attribute in ways an inert template cannot.
//
// Nothing here may use hooks or handlers: the same component renders to strings on the server (history
// results) and on the client (the activity feed inserts the strings; see render.ts), and interactivity is
// all attributes the delegated handlers read.

import * as dateFns from 'date-fns'
import { toZonedTime } from 'date-fns-tz'
import React from 'react'

import { withThrown } from '@/lib/error'
import * as TZ from '@/lib/time-zones'
import { assertNever } from '@/lib/type-guards'
import * as CHAT_Msgs from '@/messages/chat.messages'
import * as I18n from '@/messages/i18n'
import * as MH_Msgs from '@/messages/match-history.messages'
import * as UI_Msgs from '@/messages/ui.messages'
import type * as CHAT from '@/models/chat.models'
import * as DSTR from '@/models/destruction.models'
import * as DH from '@/models/display-helpers.models'
import * as LC from '@/models/layer-columns.models'
import * as L from '@/models/layer.models'
import * as SE from '@/models/server-events.models'
import * as VEH from '@/models/vehicles.models'

import { AppEventRow } from './app-event-rows'
import * as Atoms from './atoms'
import { Icon } from './icons'
import * as RC from './render-context'

const tr = I18n.ambient
const trChat = tr.withTags({ label: (chunks) => chunks })

const CHANNEL_STYLES = {
	ChatAll: { color: '#eeeeee', gradientColor: 'rgba(255, 255, 255, 0.08)' },
	ChatTeam: { color: '#5b8def', gradientColor: 'rgba(91, 141, 239, 0.12)' },
	ChatSquad: { color: '#5fb76a', gradientColor: 'rgba(95, 183, 106, 0.12)' },
	ChatAdmin: { color: 'hsl(var(--admin))', gradientColor: 'hsl(var(--admin) / 0.14)' },
	Broadcast: { color: '#e8c24a', gradientColor: 'rgba(232, 194, 74, 0.12)' },
} as const

const MESSAGE_ROW_CLASS =
	'flex gap-1.5 py-[3px] pe-1.5 text-xs text-text w-full min-w-0 border-e-2 bg-linear-to-l rtl:bg-linear-to-r from-(--row-tint) to-transparent items-baseline'

function messageRowStyle(style: { color: string; gradientColor: string }): React.CSSProperties {
	return { borderInlineEndColor: style.color, '--row-tint': style.gradientColor } as React.CSSProperties
}

function ChatMessage(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'CHAT_MESSAGE' | 'ADMIN_BROADCAST' }> }) {
	const { ctx, event } = props
	// the live feed suppresses chat from a player not yet on a team (a transient pre-roster state); a results
	// context has to show every event its query matched, teamless or not
	if (event.type === 'CHAT_MESSAGE' && event.player.teamId === null && !ctx.showTeamlessChat) return null
	const match = ctx.matchById(event.matchId)

	const channelStyle = (() => {
		if (event.type === 'ADMIN_BROADCAST') return CHANNEL_STYLES.Broadcast
		const base = CHANNEL_STYLES[event.channel.type]
		if (event.channel.type !== 'ChatTeam' || !match) return base
		const teamColor = DH.getTeamColor(event.channel.teamId, match.ordinal, ctx.displayTeamsNormalized)
		const r = parseInt(teamColor.slice(1, 3), 16)
		const g = parseInt(teamColor.slice(3, 5), 16)
		const b = parseInt(teamColor.slice(5, 7), 16)
		return { color: teamColor, gradientColor: `rgba(${r}, ${g}, ${b}, 0.1)` }
	})()

	const channelLabel = ((): React.ReactNode => {
		if (event.type === 'ADMIN_BROADCAST') {
			return (
				<span style={{ color: channelStyle.color }} title={tr.text(CHAT_Msgs.chatChannelBroadcastHint())}>
					{tr.text(CHAT_Msgs.chatChannelBroadcast())}
				</span>
			)
		}
		switch (event.channel.type) {
			case 'ChatAll':
				return (
					<span style={{ color: channelStyle.color }} title={tr.text(CHAT_Msgs.chatChannelAllHint())}>
						{tr.text(CHAT_Msgs.chatChannelAll())}
					</span>
				)
			case 'ChatTeam':
				return (
					<span className="inline-flex gap-0">
						(
						<span style={{ color: channelStyle.color }} className="flex items-baseline flex-nowrap whitespace-nowrap gap-1">
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.channel.teamId} />
						</span>
						)
					</span>
				)
			case 'ChatSquad':
				return (
					<span className="inline-flex gap-0">
						(
						<span className="flex items-baseline flex-nowrap whitespace-nowrap gap-1" style={{ color: channelStyle.color }}>
							<Atoms.SquadDisplay
								ctx={ctx}
								squad={{
									squadId: event.channel.squadId,
									squadName: '',
									teamId: event.channel.teamId,
									uniqueId: event.channel.uniqueId,
								}}
								matchId={event.matchId!}
								showName={false}
								showTeam={false}
							/>
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.channel.teamId} />
						</span>
						)
					</span>
				)
			case 'ChatAdmin':
				return (
					<span style={{ color: channelStyle.color }} title={tr.text(CHAT_Msgs.chatChannelAdminHint())}>
						{tr.text(CHAT_Msgs.chatChannelAdmin())}
					</span>
				)
			default:
				return assertNever(event.channel)
		}
	})()

	const fromDisplay = ((): React.ReactNode => {
		if (event.type === 'ADMIN_BROADCAST') {
			if (event.player) return <Atoms.PlayerDisplay ctx={ctx} player={event.player} matchId={event.matchId} />
			if (event.from === 'RCON') return <span className="text-[#ef7c7a]">{tr.text(CHAT_Msgs.broadcastFromRcon())}</span>
			if (event.from === 'unknown') return <span className="text-warn/60">{tr.text(CHAT_Msgs.broadcastFromUnknown())}</span>
			return null
		}
		return (
			<Atoms.PlayerDisplay
				ctx={ctx}
				player={event.player}
				matchId={event.matchId}
				showTeam={['ChatAdmin', 'ChatAll'].includes(event.channel.type)}
			/>
		)
	})()

	return (
		<div className={MESSAGE_ROW_CLASS} style={messageRowStyle(channelStyle)}>
			<Atoms.EventTime time={event.time} />
			<div className="grow min-w-0 wrap-anywhere">
				{trChat.richText(
					UI_Msgs.labelValue(
						<>
							{channelLabel}
							{fromDisplay}
						</>,
						event.message,
					),
				)}
			</div>
		</div>
	)
}

// how many players a row names inline before it folds them into an expandable list
const INLINE_PLAYER_LIMIT = 4

// A run of alike events from one actor (see CHAT.Burst). Warns name their few targets inline. Every other burst
// sums up its members in one line and lists them, each as its own row, inside a <details>.
function Burst(props: { ctx: RC.RenderCtx; event: CHAT.Burst }) {
	const { ctx, event } = props
	if (event.kind === 'PLAYER_WARNED') return <WarnBurst ctx={ctx} event={event} />

	const count = event.events.length
	const first = event.events[0]
	const attacker = <Atoms.PlayerDisplay ctx={ctx} showTeam player={first.attacker!} matchId={event.matchId} />
	const weapon = (() => {
		const name = 'damageSource' in first ? first.damageSource : first.weapon
		return name ? <span className="text-muted-foreground/70">{tr.text(CHAT_Msgs.withWeapon(name))}</span> : undefined
	})()
	const teamkill = first.variant === 'teamkill'
	const tone = teamkill ? 'text-danger' : 'text-foreground'

	const [icon, summary] = (() => {
		switch (event.kind) {
			case 'PLAYER_WOUNDED':
			case 'PLAYER_DIED': {
				const died = event.kind === 'PLAYER_DIED'
				return [
					<Icon key="icon" name={died ? 'Skull' : 'HeartPulse'} className={`h-4 w-4 shrink-0 ${tone}`} />,
					tr.richText(CHAT_Msgs.playersHarmed(attacker, died, teamkill, count, weapon)),
				] as const
			}
			case 'VEHICLE_DAMAGED': {
				let damage = 0
				for (const hit of event.events) damage += hit.damage
				return [
					<Icon key="icon" name="Crosshair" className={`h-4 w-4 shrink-0 ${teamkill ? tone : 'text-muted-foreground'}`} />,
					tr.richText(
						CHAT_Msgs.targetHitRepeatedly(
							attacker,
							<TargetDisplay ctx={ctx} event={event.events[0]} />,
							count,
							Math.round(damage),
							weapon,
						),
					),
				] as const
			}
			case 'FOB_RADIO_DAMAGED': {
				let damage = 0
				for (const hit of event.events) damage += hit.damage ?? 0
				return [
					<Icon key="icon" name="RadioTower" className={`h-4 w-4 shrink-0 ${teamkill ? tone : 'text-warn'}`} />,
					tr.richText(
						CHAT_Msgs.targetHitRepeatedly(
							attacker,
							<TargetDisplay ctx={ctx} event={event.events[0]} />,
							count,
							Math.round(damage),
							weapon,
						),
					),
				] as const
			}
			case 'VEHICLE_DESTROYED':
			case 'DEPLOYABLE_DESTROYED': {
				const vehicles = event.kind === 'VEHICLE_DESTROYED'
				return [
					<Icon key="icon" name={vehicles ? 'Bomb' : 'Package'} className={`h-4 w-4 shrink-0 ${tone}`} />,
					tr.richText(CHAT_Msgs.targetsDestroyed(attacker, vehicles, count, teamkill, weapon)),
				] as const
			}
			default:
				return assertNever(event)
		}
	})()

	return (
		<Details time={event.time} icon={icon} summary={summary}>
			<div className="ps-6 pt-1 flex flex-col">
				{event.events.map((member) => (
					<Row key={member.id} ctx={ctx} event={member} />
				))}
			</div>
		</Details>
	)
}

function WarnBurst(props: { ctx: RC.RenderCtx; event: Extract<CHAT.Burst, { kind: 'PLAYER_WARNED' }> }) {
	const { ctx, event } = props
	const count = event.events.length
	const reason = event.events[0].reason
	const iconElt = <Icon name="AlertTriangle" className="h-4 w-4 text-warn shrink-0" />

	if (count <= INLINE_PLAYER_LIMIT) {
		const warnees = I18n.nodeList(
			event.events.map((warn) => <Atoms.PlayerDisplay key={warn.id} ctx={ctx} showTeam player={warn.player} matchId={event.matchId} />),
			tr.locale,
		)
		return (
			<Atoms.EventLine time={event.time} icon={iconElt}>
				{tr.richText(CHAT_Msgs.playersWarned(warnees, reason))}
			</Atoms.EventLine>
		)
	}

	return (
		<Details time={event.time} icon={iconElt} summary={tr.richText(CHAT_Msgs.playerCountWarned(count, reason))}>
			<div className="ps-6 pt-1 flex flex-col gap-0.5">
				{event.events.map((warn) => (
					<Atoms.PlayerDisplay key={warn.id} ctx={ctx} showTeam player={warn.player} matchId={event.matchId} />
				))}
			</div>
		</Details>
	)
}

// an expandable entry. Native <details>, so no state has to live anywhere for it.
function Details(props: { time: number; icon: React.ReactNode; summary: React.ReactNode; children: React.ReactNode }) {
	return (
		<details className="py-1 text-xs text-muted-foreground w-full min-w-0">
			<summary className="flex gap-2 items-baseline cursor-pointer">
				<Atoms.EventTime time={props.time} />
				{props.icon}
				<span className="grow min-w-0 wrap-anywhere">{props.summary}</span>
			</summary>
			{props.children}
		</details>
	)
}

// the day a match started, relative to today where that reads better than a date. The date itself goes through
// Intl, which formats any locale by its tag, where date-fns would need each locale's module loaded.
function matchDay(time: number): string {
	const zone = RC.currentTimeZone() ?? TZ.local()
	const day = toZonedTime(time, zone)
	const today = toZonedTime(Date.now(), zone)
	if (dateFns.isSameDay(day, today)) return tr.text(MH_Msgs.today())
	if (dateFns.isSameDay(day, dateFns.subDays(today, 1))) return tr.text(MH_Msgs.yesterday())
	return new Intl.DateTimeFormat(I18n.getAmbientLocale(), {
		timeZone: zone,
		month: 'short',
		day: 'numeric',
		year: dateFns.isSameYear(day, today) ? undefined : 'numeric',
	}).format(time)
}

function NewGame(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'NEW_GAME' }> }) {
	const { ctx, event } = props
	const match = ctx.matchById(event.matchId)
	if (!match) return null
	const layer = (
		<Atoms.ShortLayerName
			normalized={ctx.displayTeamsNormalized}
			layerId={match.layerId}
			teamParity={match.ordinal % 2}
			historyEntryId={match.historyEntryId}
			className="text-xs"
		/>
	)
	let label: string
	switch (event.source) {
		case 'new-game-detected':
		case 'server-roll':
			label = tr.text(CHAT_Msgs.newGameStarted())
			break
		case 'slm-started':
			label = tr.text(CHAT_Msgs.newGameOnAppStart())
			break
		case 'rcon-reconnected':
			label = tr.text(CHAT_Msgs.newGameOnRconReconnect())
			break
		default:
			assertNever(event.source)
	}
	const icon = <Icon name="Play" className="h-4 w-4 text-ok shrink-0" />

	// a queue item's history reads as a run of matches, so each match heads the events that happened during it. The
	// match that played the item also gets its start as a row of its own, since that start is part of the item's story.
	if (ctx.focusItemId !== undefined) {
		return (
			<>
				<h3 className="flex w-full items-center gap-2 pt-3 pb-1 text-xs font-semibold text-muted-foreground after:h-px after:flex-1 after:bg-border">
					<span className="min-w-0">{tr.richText(CHAT_Msgs.matchHeading(match.historyEntryId, layer, matchDay(event.time)))}</span>
				</h3>
				{match.lqItemId === ctx.focusItemId && (
					<Atoms.EventLine time={event.time} icon={icon} className="py-0.5">
						{label}
					</Atoms.EventLine>
				)}
			</>
		)
	}
	// a results scope has no current match to count from
	if (!ctx.currentMatch) return null
	const which = match.ordinal === ctx.currentMatch.ordinal ? tr.text(CHAT_Msgs.currentMatch()) : match.ordinal - ctx.currentMatch.ordinal

	return (
		<div className="border-t border-green-500 pt-0.5 mt-1 w-full">
			<Atoms.EventLine time={event.time} icon={icon} className="py-0.5">
				{tr.richText(CHAT_Msgs.newGameLine(label, which, layer))}
			</Atoms.EventLine>
		</div>
	)
}

function RoundEnded(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'ROUND_ENDED' }> }) {
	const { ctx, event } = props
	const match = ctx.matchById(event.matchId)
	if (match?.status !== 'post-game') return null
	const winnerTickets =
		match.outcome.type === 'team1' ? match.outcome.team1Tickets : match.outcome.type === 'team2' ? match.outcome.team2Tickets : 0
	const loserTickets =
		match.outcome.type === 'team1' ? match.outcome.team2Tickets : match.outcome.type === 'team2' ? match.outcome.team1Tickets : 0
	const winnerId = match.outcome.type === 'team1' ? 1 : match.outcome.type === 'team2' ? 2 : null
	const loserId = winnerId === 1 ? 2 : 1

	let actionElt: React.ReactNode = null
	if (event.action) {
		const source = event.action.source
		let sourceName: React.ReactNode
		if (source.type === 'player') {
			sourceName = (
				<span>
					{tr.richText(
						CHAT_Msgs.roundEndBy(
							event.actorPlayer ? (
								<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.actorPlayer} matchId={event.matchId} />
							) : (
								<b>{source.playerIds.username}</b>
							),
						),
					)}
				</span>
			)
		} else if (source.type === 'rcon') {
			sourceName = <span>{tr.richText(CHAT_Msgs.roundEndVia(<b>{tr.text(CHAT_Msgs.rconTool())}</b>))}</span>
		} else {
			// an SLM action: the app event it links to is its own entry in the feed and names the admin
			sourceName = <span>{tr.richText(CHAT_Msgs.roundEndVia(<b>{tr.text(CHAT_Msgs.slmTool())}</b>))}</span>
		}
		const nextLayerText =
			event.action.type === 'AdminChangeLayer' ? (
				<span>
					{tr.richText(
						CHAT_Msgs.roundEndSwitchingTo(<Atoms.NextLayerName ctx={ctx} matchId={event.matchId} layerId={event.action.layerId} />),
					)}
				</span>
			) : null
		actionElt = (
			<span className="text-xs font-semibold">
				{tr.richText(CHAT_Msgs.roundEndAction(event.action.type, sourceName, nextLayerText))}
			</span>
		)
	}

	const layerElt = () => <Atoms.MapLayerDisplay layer={L.toLayer(match.layerId).Layer!} className="text-xs font-semibold" />
	return (
		<Atoms.EventLine
			time={event.time}
			icon={<Icon name="Flag" className="h-4 w-4 text-info shrink-0" />}
			className="[&_strong]:font-semibold"
		>
			{winnerId === null
				? tr.richText(CHAT_Msgs.roundEndedDraw(layerElt(), <span className="text-warn">{tr.text(CHAT_Msgs.draw())}</span>))
				: tr.richText(
						CHAT_Msgs.roundEndedWinner(
							layerElt(),
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={winnerId} />,
							winnerTickets,
							loserTickets,
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={loserId} />,
						),
					)}
			{actionElt && <> {actionElt}</>}
		</Atoms.EventLine>
	)
}

function WoundedOrDied(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'PLAYER_WOUNDED' | 'PLAYER_DIED' }> }) {
	const { ctx, event } = props
	const iconElt = (() => {
		if (event.type === 'PLAYER_DIED') {
			switch (event.variant) {
				case 'suicide':
					return <Icon name="Skull" className="h-4 w-4 text-warn shrink-0" />
				case 'teamkill':
					return <Icon name="Skull" className="h-4 w-4 text-danger shrink-0" />
				case 'normal':
					return <Icon name="Skull" className="h-4 w-4 text-foreground shrink-0" />
			}
		}
		switch (event.variant) {
			case 'suicide':
				return <Icon name="HeartPulse" className="h-4 w-4 text-warn shrink-0" />
			case 'teamkill':
				return <Icon name="HeartPulse" className="h-4 w-4 text-danger shrink-0" />
			case 'normal':
				return null
		}
	})()

	if (event.type === 'PLAYER_DIED' && event.deathVariant === 'diedOfWounds') {
		const tone = event.variant === 'teamkill' ? 'text-danger' : event.variant === 'suicide' ? 'text-warn' : 'text-foreground'
		const showSquad = event.variant !== 'normal'
		return (
			<Atoms.EventLine
				time={event.time}
				icon={
					<span className="cursor-help shrink-0" {...{ [RC.TIP_ATTR]: tr.text(CHAT_Msgs.diedOfWoundsTip()) }}>
						<Icon name="Droplet" className={`h-4 w-4 ${tone}`} />
					</span>
				}
			>
				{event.attacker
					? tr.richText(
							CHAT_Msgs.playerDiedOfWounds(
								<Atoms.PlayerDisplay ctx={ctx} showTeam showSquad={showSquad} player={event.victim} matchId={event.matchId} />,
								event.variant,
								<Atoms.PlayerDisplay ctx={ctx} showTeam showSquad={showSquad} player={event.attacker} matchId={event.matchId} />,
							),
						)
					: tr.richText(
							CHAT_Msgs.playerDiedOfWoundsByUnknown(
								<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.victim} matchId={event.matchId} />,
							),
						)}
			</Atoms.EventLine>
		)
	}

	const weaponSuffix = event.damageSource ? (
		<span className="text-muted-foreground/70">{tr.text(CHAT_Msgs.withWeapon(event.damageSource))}</span>
	) : undefined

	const message = (() => {
		const attacker = event.attacker
		if (!attacker) {
			return tr.richText(
				CHAT_Msgs.playerHarmedByUnknown(
					<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.victim} matchId={event.matchId} />,
					event.type === 'PLAYER_WOUNDED',
					weaponSuffix,
				),
			)
		}
		switch (event.variant) {
			case 'suicide':
				return tr.richText(
					CHAT_Msgs.playerSuicide(
						<Atoms.PlayerDisplay ctx={ctx} showTeam showSquad player={event.victim} matchId={event.matchId} />,
						event.type === 'PLAYER_WOUNDED',
						weaponSuffix,
					),
				)
			case 'teamkill':
				return tr.richText(
					CHAT_Msgs.playerTeamkilled(
						<Atoms.PlayerDisplay ctx={ctx} showTeam showSquad player={event.victim} matchId={event.matchId} />,
						<Atoms.PlayerDisplay ctx={ctx} showTeam showSquad player={attacker} matchId={event.matchId} />,
						weaponSuffix,
					),
				)
			case 'normal':
				return tr.richText(
					CHAT_Msgs.playerDowned(
						<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.victim} matchId={event.matchId} />,
						event.type === 'PLAYER_WOUNDED',
						<Atoms.PlayerDisplay ctx={ctx} showTeam player={attacker} matchId={event.matchId} />,
						weaponSuffix,
					),
				)
			default:
				return assertNever(event.variant)
		}
	})()

	return (
		<Atoms.EventLine time={event.time} icon={iconElt}>
			{message}
		</Atoms.EventLine>
	)
}

// A layer set on the server. The SLM-originated ones normally collapse into the app event that caused them (see
// handleEvent), so what reaches here is somebody else's set -- or, on connect, no set at all: `observed` is the
// layer the server already had, which reads as an anonymous set unless it says so.
function MapSet(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'MAP_SET' }> }) {
	const { ctx, event } = props
	const layer = () => <Atoms.NextLayerName ctx={ctx} matchId={event.matchId} layerId={event.layerId} className="text-xs" />
	const iconElt = <Icon name="Map" className="h-4 w-4 text-info shrink-0" />
	if (event.source?.type === 'observed') {
		return (
			<Atoms.EventLine time={event.time} icon={iconElt} className="py-0.5">
				{tr.richText(CHAT_Msgs.observedNextLayer(layer()))}
			</Atoms.EventLine>
		)
	}
	const who: React.ReactNode =
		event.source?.type === 'player' && event.actorPlayer ? (
			<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.actorPlayer} matchId={event.matchId} />
		) : event.source?.type === 'player' ? (
			(event.source.playerIds.username ?? tr.text(CHAT_Msgs.ingameAdmin()))
		) : event.source?.type === 'rcon' ? (
			tr.text(CHAT_Msgs.anotherRconTool())
		) : null
	return (
		<Atoms.EventLine time={event.time} icon={iconElt} className="py-0.5">
			{who ? tr.richText(CHAT_Msgs.nextLayerSetBy(who, layer())) : tr.richText(CHAT_Msgs.nextLayerSet(layer()))}
		</Atoms.EventLine>
	)
}

type DestroyedEvent = Extract<CHAT.EventEnriched, { type: 'VEHICLE_DESTROYED' | 'DEPLOYABLE_DESTROYED' }>
type TargetedEvent = DestroyedEvent | Extract<CHAT.EventEnriched, { type: 'FOB_RADIO_DAMAGED' | 'VEHICLE_DAMAGED' }>

// The owning side's faction, the vehicle's canonical name and its class. The blueprint is the tooltip, since two
// camo copies of one vehicle read the same here.
function TargetDisplay(props: { ctx: RC.RenderCtx; event: TargetedEvent }) {
	const { ctx, event } = props
	const target = SE.targetOf(event)
	const isVehicle = event.type === 'VEHICLE_DESTROYED' || event.type === 'VEHICLE_DAMAGED'
	const name = event.type === 'FOB_RADIO_DAMAGED' ? tr.text(CHAT_Msgs.fobRadio()) : DSTR.prettyClassName(target.className)
	return (
		<span className="whitespace-nowrap">
			{event.teamId !== null && (
				<>
					<Atoms.MatchTeamDisplay ctx={ctx} teamId={event.teamId} matchId={event.matchId} />{' '}
				</>
			)}
			{isVehicle ? (
				<VehicleName className={target.className} targetType={target.targetType} />
			) : (
				<span className="font-semibold cursor-help" {...{ [RC.TIP_ATTR]: target.className }}>
					{name}
				</span>
			)}
		</span>
	)
}

function Destroyed(props: { ctx: RC.RenderCtx; event: DestroyedEvent }) {
	const { ctx, event } = props
	const tone = event.variant === 'teamkill' ? 'text-danger' : event.variant === 'suicide' ? 'text-warn' : 'text-foreground'
	const iconName = (() => {
		if (event.type === 'DEPLOYABLE_DESTROYED') return 'Package' as const
		switch (event.cause) {
			case 'fire':
			case 'ammo':
				return 'Flame' as const
			case 'collision':
				return 'CarFront' as const
			case 'weapon':
				return 'Bomb' as const
			default:
				return assertNever(event.cause)
		}
	})()

	const target = <TargetDisplay ctx={ctx} event={event} />
	const weaponSuffix = event.weapon ? (
		<span className="text-muted-foreground/70">{tr.text(CHAT_Msgs.withWeapon(event.weapon))}</span>
	) : undefined
	const attacker = event.attacker ? <Atoms.PlayerDisplay ctx={ctx} showTeam player={event.attacker} matchId={event.matchId} /> : undefined

	const message = (() => {
		if (!attacker) return tr.richText(CHAT_Msgs.targetDestroyedUnattributed(target, event.cause))
		switch (event.variant) {
			case 'suicide':
				return tr.richText(CHAT_Msgs.targetDestroyedByCrew(target, attacker, event.cause))
			case 'teamkill':
			case 'normal':
			case null:
				return tr.richText(CHAT_Msgs.targetDestroyedBy(target, attacker, event.variant === 'teamkill', weaponSuffix))
			default:
				return assertNever(event.variant)
		}
	})()

	const crew = event.type === 'VEHICLE_DESTROYED' ? event.crew : []
	const icon = <Icon name={iconName} className={`h-4 w-4 shrink-0 ${tone}`} />

	if (crew.length > INLINE_PLAYER_LIMIT) {
		return (
			<Details
				time={event.time}
				icon={icon}
				summary={
					<>
						{message}
						<span className="text-muted-foreground">{tr.text(CHAT_Msgs.destroyedCrewCount(crew.length))}</span>
					</>
				}
			>
				<div className="ps-6 pt-1 flex flex-col gap-0.5">
					{crew.map((player) => (
						<Atoms.PlayerDisplay key={player.ids.eos} ctx={ctx} player={player} matchId={event.matchId} />
					))}
				</div>
			</Details>
		)
	}

	return (
		<Atoms.EventLine time={event.time} icon={icon}>
			{message}
			{crew.length > 0 && (
				<span className="text-muted-foreground">
					{tr.richText(
						CHAT_Msgs.destroyedCrew(
							I18n.nodeList(
								crew.map((player) => (
									<Atoms.PlayerDisplay key={player.ids.eos} ctx={ctx} player={player} matchId={event.matchId} />
								)),
								tr.locale,
							),
						),
					)}
				</span>
			)}
		</Atoms.EventLine>
	)
}

// a vehicle's canonical name and class, with its blueprint as the tooltip
function VehicleName(props: { className: string; targetType: string | null }) {
	const [vehicleName] = withThrown(() => VEH.classIndex(L.StaticFactionunitConfigs, L.StaticLayerComponents).get(props.className)?.vehicle)
	const typeCode = props.targetType ? LC.vehicleTypeShortCode(props.targetType) : undefined
	return (
		<span className="whitespace-nowrap">
			<span className="font-semibold cursor-help" {...{ [RC.TIP_ATTR]: props.className }}>
				{vehicleName ?? DSTR.prettyClassName(props.className)}
			</span>
			{typeCode && <span className="text-muted-foreground"> ({typeCode})</span>}
		</span>
	)
}

// The seat's number, with the pawn that seat is as the tooltip: a turret, a periscope, a passenger seat, or the
// vehicle itself
function SeatDisplay(props: { seat: SE.VehicleSeat }) {
	return (
		<span className="cursor-help" {...{ [RC.TIP_ATTR]: props.seat.pawn }}>
			{tr.text(CHAT_Msgs.vehicleSeat(props.seat.seat))}
		</span>
	)
}

function VehicleChanged(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'PLAYER_VEHICLE_CHANGED' }> }) {
	const { ctx, event } = props
	const { from, to } = event
	const player = <Atoms.PlayerDisplay ctx={ctx} showTeam player={event.player} matchId={event.matchId} />
	const vehicleOf = (seat: SE.VehicleSeat) => <VehicleName className={seat.className} targetType={seat.targetType} />
	const [iconName, message] = (() => {
		if (to === null) {
			if (from === null) return [null, null] as const
			return ['LogOut', tr.richText(CHAT_Msgs.vehicleChanged(player, 'exited', vehicleOf(from)))] as const
		}
		const seat = <SeatDisplay seat={to} />
		if (from === null) return ['LogIn', tr.richText(CHAT_Msgs.vehicleChanged(player, 'entered', vehicleOf(to), seat))] as const
		return ['ArrowLeftRight', tr.richText(CHAT_Msgs.vehicleChanged(player, 'moved', vehicleOf(to), seat))] as const
	})()
	if (iconName === null) return null
	return (
		<Atoms.EventLine time={event.time} icon={<Icon name={iconName} className="h-4 w-4 shrink-0 text-muted-foreground" />}>
			{message}
		</Atoms.EventLine>
	)
}

function VehicleDamaged(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'VEHICLE_DAMAGED' }> }) {
	const { ctx, event } = props
	const tone = event.variant === 'teamkill' ? 'text-danger' : event.variant === 'suicide' ? 'text-warn' : 'text-muted-foreground'
	const weaponSuffix = event.weapon ? (
		<span className="text-muted-foreground/70">{tr.text(CHAT_Msgs.withWeapon(event.weapon))}</span>
	) : undefined
	return (
		<Atoms.EventLine time={event.time} icon={<Icon name="Crosshair" className={`h-4 w-4 shrink-0 ${tone}`} />}>
			{tr.richText(
				CHAT_Msgs.vehicleHit(
					<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.attacker} matchId={event.matchId} />,
					<TargetDisplay ctx={ctx} event={event} />,
					Math.round(event.damage),
					weaponSuffix,
				),
			)}
		</Atoms.EventLine>
	)
}

function RadioDamaged(props: { ctx: RC.RenderCtx; event: Extract<CHAT.EventEnriched, { type: 'FOB_RADIO_DAMAGED' }> }) {
	const { ctx, event } = props
	const tone = event.variant === 'teamkill' || event.bottomedOut ? 'text-danger' : 'text-warn'
	const radio = <TargetDisplay ctx={ctx} event={event} />
	const weaponSuffix = event.weapon ? (
		<span className="text-muted-foreground/70">{tr.text(CHAT_Msgs.withWeapon(event.weapon))}</span>
	) : undefined
	const message = event.attacker
		? tr.richText(
				CHAT_Msgs.radioDamagedBy(
					radio,
					event.bottomedOut,
					<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.attacker} matchId={event.matchId} />,
					event.variant === 'teamkill',
					weaponSuffix,
				),
			)
		: tr.richText(CHAT_Msgs.radioDamagedUnattributed(radio, event.bottomedOut))
	return (
		<Atoms.EventLine time={event.time} icon={<Icon name="RadioTower" className={`h-4 w-4 shrink-0 ${tone}`} />}>
			{message}
		</Atoms.EventLine>
	)
}

/**
 * One feed row, or null when the event draws nothing.
 *
 * A results context asks for a placeholder instead of nothing (see RenderCtx.placeholderUndrawn): the live
 * feed leaves roster bookkeeping undrawn on purpose, but a query that matched such an event has to show it,
 * or the result count disagrees with what is on screen.
 */
export function Row({ ctx, event }: { ctx: RC.RenderCtx; event: CHAT.EventEnriched }): React.ReactNode {
	if (event.type === 'APP_EVENT') return <AppEventRow ctx={ctx} event={event} />
	const drawn = drawRow({ ctx, event })
	if (drawn !== null || !ctx.placeholderUndrawn) return drawn
	return <UndrawnRow event={event} />
}

// The event as its type and its payload, for the types the feed has no rendering for. A native disclosure, so
// it stays inert: no handler, and it works the same server-rendered, walked to dom, or in a react tree.
function UndrawnRow({ event }: { event: CHAT.EventEnriched }) {
	// a NOOP's placeholder names the event it stands for, and why it drew nothing
	const type = event.type === 'NOOP' ? `${event.originalEvent.type} \u00b7 ${event.cause}` : event.type
	return (
		<Atoms.EventLine time={event.time} icon={<Icon name="Dot" className="h-4 w-4 text-muted-foreground shrink-0" />}>
			<details className="min-w-0">
				<summary className="cursor-pointer font-mono text-2xs text-muted-foreground">{type}</summary>
				<pre className="mt-1 overflow-x-auto rounded bg-muted/40 p-1 text-2xs wrap-anywhere ltr-isolate">
					{JSON.stringify(event, null, 2)}
				</pre>
			</details>
		</Atoms.EventLine>
	)
}

// not a component: Row needs the result to decide whether to stand a placeholder in for it
function drawRow({ ctx, event }: { ctx: RC.RenderCtx; event: CHAT.EventEnriched }): React.ReactNode {
	switch (event.type) {
		case 'CHAT_MESSAGE':
		case 'ADMIN_BROADCAST':
			return <ChatMessage ctx={ctx} event={event} />
		case 'PLAYER_CONNECTED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="UserPlus" className="h-4 w-4 text-ok shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerConnected(
							<Atoms.PlayerDisplay ctx={ctx} player={event.player} matchId={event.matchId} />,
							event.player.teamId ? (
								<Atoms.MatchTeamDisplay ctx={ctx} teamId={event.player.teamId} matchId={event.matchId} />
							) : undefined,
						),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_DISCONNECTED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="UserMinus" className="h-4 w-4 text-danger shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerDisconnected(<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.player} matchId={event.matchId} />),
					)}
				</Atoms.EventLine>
			)
		case 'POSSESSED_ADMIN_CAMERA':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Camera" className="h-4 w-4 text-[#b58cff] shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.enteredAdminCamera(<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.player} matchId={event.matchId} />),
					)}
				</Atoms.EventLine>
			)
		case 'UNPOSSESSED_ADMIN_CAMERA':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="CameraOff" className="h-4 w-4 text-[#b58cff] shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.exitedAdminCamera(<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.player} matchId={event.matchId} />),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_KICKED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="UserX" className="h-4 w-4 text-warn shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerKicked(
							<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.player} matchId={event.matchId} />,
							event.reason ? <span className="text-muted-foreground/70">{event.reason}</span> : undefined,
						),
					)}
				</Atoms.EventLine>
			)
		case 'SQUAD_CREATED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Users" className="h-4 w-4 text-info shrink-0" />}>
					{tr.richText(
						event.creator
							? CHAT_Msgs.squadCreated(
									<Atoms.PlayerDisplay ctx={ctx} player={event.creator} matchId={event.matchId} />,
									<Atoms.SquadDisplay ctx={ctx} squad={event.squad} matchId={event.matchId} showName showTeam={false} />,
									<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.squad.teamId} />,
								)
							: CHAT_Msgs.squadCreatedByUnknown(
									<Atoms.SquadDisplay ctx={ctx} squad={event.squad} matchId={event.matchId} showName showTeam={false} />,
									<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.squad.teamId} />,
								),
					)}
					{event.squad.locked ? <Icon name="Lock" className="h-3 w-3 text-danger inline-block ms-1" /> : null}
				</Atoms.EventLine>
			)
		case 'PLAYER_BANNED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Ban" className="h-4 w-4 text-danger shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerBanned(<Atoms.PlayerDisplay ctx={ctx} player={event.player} matchId={event.matchId} />, event.interval),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_WARNED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="AlertTriangle" className="h-4 w-4 text-warn shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerWarned(
							<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.player} matchId={event.matchId} />,
							event.reason,
						),
					)}
				</Atoms.EventLine>
			)
		case 'BURST':
			return <Burst ctx={ctx} event={event} />
		case 'NEW_GAME':
			return <NewGame ctx={ctx} event={event} />
		case 'ROUND_ENDED':
			return <RoundEnded ctx={ctx} event={event} />
		case 'SQUAD_DETAILS_CHANGED': {
			const locked = event.details.locked
			if (locked === event.prevDetails.locked || locked === undefined) return null
			return (
				<Atoms.EventLine
					time={event.time}
					icon={
						locked ? (
							<Icon name="Lock" className="h-4 w-4 text-warn shrink-0" />
						) : (
							<Icon name="LockOpen" className="h-4 w-4 text-ok shrink-0" />
						)
					}
				>
					{tr.richText(
						CHAT_Msgs.squadLockChanged(
							<Atoms.SquadDisplay ctx={ctx} squad={event.squad} matchId={event.matchId} showName showTeam />,
							locked,
						),
					)}
				</Atoms.EventLine>
			)
		}
		case 'SQUAD_RENAMED':
			return (
				<Atoms.EventLine
					time={event.time}
					icon={<Icon name="Pencil" className="h-4 w-4 text-info shrink-0" />}
					className="[&_strong]:font-medium [&_strong]:text-foreground"
				>
					{tr.richText(
						CHAT_Msgs.squadRenamed(
							<Atoms.SquadDisplay
								ctx={ctx}
								squad={{ ...event.squad, squadName: event.oldSquadName }}
								matchId={event.matchId}
								showName
								showTeam
							/>,
							event.newSquadName,
						),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_CHANGED_TEAM':
			// don't render unassigned, and a player who was previously unassigned is a post-match team swap
			if (event.newTeamId === null || event.prevTeamId === null) return null
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Repeat" className="h-4 w-4 text-[#b58cff] shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerChangedTeam(
							<Atoms.PlayerDisplay ctx={ctx} player={event.player} matchId={event.matchId} />,
							<Atoms.MatchTeamDisplay ctx={ctx} teamId={event.player.teamId!} matchId={event.matchId} />,
						),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_LEFT_SQUAD':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="LogOut" className="h-4 w-4 text-warn shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerLeftSquad(
							<Atoms.PlayerDisplay ctx={ctx} player={event.player} matchId={event.matchId} />,
							<Atoms.SquadDisplay ctx={ctx} squad={event.squad} matchId={event.matchId} showName={false} showTeam />,
							event.wasLeader,
						),
					)}
				</Atoms.EventLine>
			)
		case 'SQUAD_DISBANDED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="UsersRound" className="h-4 w-4 text-[#ef7c7a] shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.squadWasDisbanded(
							<Atoms.SquadDisplay ctx={ctx} squad={event.squad} matchId={event.matchId} showName showTeam />,
						),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_JOINED_SQUAD':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="LogIn" className="h-4 w-4 text-ok shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerJoinedSquad(
							<Atoms.PlayerDisplay ctx={ctx} player={event.player} matchId={event.matchId} />,
							<Atoms.SquadDisplay ctx={ctx} squad={event.squad} matchId={event.matchId} showTeam />,
						),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_PROMOTED_TO_LEADER':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Crown" className="h-4 w-4 text-warn shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerPromotedToLeader(
							<Atoms.PlayerDisplay ctx={ctx} showTeam showSquad player={event.player} matchId={event.matchId} />,
						),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_PROMOTED_TO_COMMANDER':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Star" className="h-4 w-4 text-warn shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerPromotedToCommander(
							<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.player} matchId={event.matchId} />,
						),
					)}
				</Atoms.EventLine>
			)
		case 'PLAYER_DIED':
		case 'PLAYER_WOUNDED':
			return <WoundedOrDied ctx={ctx} event={event} />
		case 'PLAYER_REVIVED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="HeartPulse" className="h-4 w-4 text-ok shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.playerRevived(
							<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.reviver} matchId={event.matchId} />,
							<Atoms.PlayerDisplay ctx={ctx} showTeam player={event.revived} matchId={event.matchId} />,
						),
					)}
				</Atoms.EventLine>
			)
		case 'VEHICLE_DESTROYED':
		case 'DEPLOYABLE_DESTROYED':
			return <Destroyed ctx={ctx} event={event} />
		case 'PLAYER_VEHICLE_CHANGED':
			return <VehicleChanged ctx={ctx} event={event} />
		case 'VEHICLE_DAMAGED':
			return <VehicleDamaged ctx={ctx} event={event} />
		case 'FOB_RADIO_DAMAGED':
			return <RadioDamaged ctx={ctx} event={event} />
		case 'MAP_SET':
			return <MapSet ctx={ctx} event={event} />
		case 'INGAME_VOTE_STARTED':
			if (event.container !== 'Vote_NextLayer') return null
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Vote" className="h-4 w-4 text-warn shrink-0" />}>
					<span>{tr.text(CHAT_Msgs.ingameVoteStarted())}</span>
					{event.choices.length > 0 && (
						<span className="text-muted-foreground">{tr.text(CHAT_Msgs.ingameVoteChoices(event.choices))}</span>
					)}
				</Atoms.EventLine>
			)
		case 'FLAG_CAPTURED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Flag" className="h-4 w-4 text-info shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.flagCaptured(
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.teamId} />,
							<span className="font-semibold">{event.flagName}</span>,
						),
					)}
				</Atoms.EventLine>
			)
		case 'FLAG_CAPTURE_INFERRED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Flag" className="h-4 w-4 text-info shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.flagCaptureInferred(
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.teamId} />,
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.teamId === 1 ? 2 : 1} />,
							event.fromOpponent,
						),
					)}
				</Atoms.EventLine>
			)
		case 'FOB_RADIO_LOST_INFERRED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="RadioTower" className="h-4 w-4 text-muted-foreground shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.fobRadioLostInferred(<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.teamId} />),
					)}
				</Atoms.EventLine>
			)
		case 'FLAG_NEUTRALIZED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Flag" className="h-4 w-4 text-muted-foreground shrink-0" />}>
					{tr.richText(
						CHAT_Msgs.flagNeutralized(
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.teamId} />,
							<span className="font-semibold">{event.flagName}</span>,
							<Atoms.MatchTeamDisplay ctx={ctx} matchId={event.matchId} teamId={event.previousTeamId} />,
						),
					)}
				</Atoms.EventLine>
			)
		case 'RCON_CONNECTED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Plug" className="h-4 w-4 text-ok shrink-0" />}>
					{event.reconnected ? tr.text(CHAT_Msgs.rconReconnected()) : tr.text(CHAT_Msgs.rconFirstConnected())}
				</Atoms.EventLine>
			)
		case 'RCON_DISCONNECTED':
			return (
				<Atoms.EventLine time={event.time} icon={<Icon name="Unplug" className="h-4 w-4 text-danger shrink-0" />}>
					{tr.text(CHAT_Msgs.rconDisconnected())}
				</Atoms.EventLine>
			)
		// drawn by live react, or not drawn at all
		case 'APP_EVENT':
		case 'PLAYER_RECONCILED':
		case 'RESET':
		case 'ROSTER_SYNCED':
		case 'PLAYER_DETAILS_CHANGED':
		case 'TEAMS_POLLED_UPDATE':
		case 'TICKETS_CHANGED':
		case 'QUEUE_CHANGED':
		case 'NOOP':
			return null
		default:
			return assertNever(event)
	}
}
