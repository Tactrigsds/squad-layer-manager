import type * as SquadServerFrame from '@/frames/squad-server.frame'
import * as SM from '@/models/squad.models'
import * as BattlemetricsClient from '@/systems/battlemetrics.client'

import * as Atoms from './feed/atoms'
import * as RC from './feed/render-context'
import { useRenderCtx } from './feed/use-render-ctx'

export interface PlayerDisplayProps {
	player: SM.Player
	showTeam?: boolean
	showSquad?: boolean
	showRole?: boolean
	className?: string
	// only the team display needs it, so a caller showing neither team nor squad can omit it
	matchId?: number
	stores: SquadServerFrame.KeyProp
	// when true, the name doesn't offer a context menu so an enclosing one (e.g. the teams-panel row's bulk-aware
	// menu) handles the right-click instead
	disableContextMenu?: boolean
	showKit?: boolean
}

/**
 * A player's name, with their badges, team and squad.
 *
 * The markup and every interaction on it are Atoms.PlayerDisplay's; this supplies the scope. The activity feed
 * renders the same template to strings without any per-name react at all, which is the point -- a feed names
 * hundreds of players. A ctx subscribes to the match history, settings and users, so a list of names builds one and
 * renders each through PlayerDisplayInCtx, leaving each name only its battlemetrics subscription. That subscription is
 * to this player's colour alone, so a battlemetrics update re-renders only the names it recolours.
 */
export function PlayerDisplay(props: PlayerDisplayProps) {
	const { stores, ...rest } = props
	const ctx = useRenderCtx(stores)
	return <PlayerDisplayInCtx ctx={ctx} {...rest} />
}

export function PlayerDisplayInCtx(props: Omit<PlayerDisplayProps, 'stores'> & { ctx: RC.RenderCtx }) {
	const { ctx, player, showTeam, showSquad, showRole, className, matchId, disableContextMenu, showKit } = props
	const groupColor = BattlemetricsClient.usePlayerGroupColor(SM.PlayerIds.getPlayerId(player.ids), player)
	return (
		<span className="contents" {...{ [RC.SCOPE_ATTR]: ctx.scopeId }}>
			<Atoms.PlayerDisplay
				ctx={ctx}
				player={player}
				showTeam={showTeam}
				showSquad={showSquad}
				showRole={showRole}
				className={className}
				matchId={matchId}
				disableContextMenu={disableContextMenu}
				showKit={showKit}
				groupColor={groupColor}
			/>
		</span>
	)
}
