import * as Rx from '@/lib/rxjs'
import * as AppEvents from '@/models/app-events.models'
import type * as CS from '@/models/context-shared.models'
import type * as SQS from '@/models/squad-server.models'
import * as MatchHistory from '@/systems/match-history.server'
import type * as PluginsSys from '@/systems/plugins.server'
import * as SquadServerActions from '@/systems/squad-server-actions.server'

/**
 * Records a SLM_PLUGIN_EVENT in the audit log and this server's activity feed, attributed to the plugin.
 * `name` identifies the kind of event within the plugin, and is what a client-side renderer registers
 * against (see slm/plugin/events); `message` is the line admins read without one.
 *
 * This is the only way in. Writing a core event type would let a plugin forge a SLM_MATCH_ENDED, or a warn
 * it never sent.
 */
export async function emit(ctx: PluginsSys.ServerCtx<any>, name: string, payload: unknown, message: string) {
	await SquadServerActions.emitAppEvent(
		ctx,
		AppEvents.create<AppEvents.PluginEvent>({
			type: 'SLM_PLUGIN_EVENT',
			actor: { type: 'plugin', pluginId: ctx.plugin.id },
			serverId: ctx.serverId,
			// the feed replays by matchId, so an event without one is live-only: it disappears on reload
			matchId: (await MatchHistory.getCurrentMatch(ctx))?.historyEntryId ?? null,
			causeId: null,
			pluginId: ctx.plugin.id,
			name,
			payload,
			message,
		}),
	)
}

/**
 * Every app event recorded against this server, as it is recorded: queue saves, votes, matches ended, other
 * plugins' events. Hot and unbuffered, so a subscriber sees only what happens after it subscribes. Wrap it in
 * `durableSub`.
 *
 * `AppEvent` is open: a version your range accepts may add event types. Switch over `type` with a default branch, not
 * assertNever().
 */
export function events$(ctx: SQS.Ctx & CS.ServerId): Rx.Observable<AppEvents.AppEvent> {
	return ctx.server.appEvent$.pipe(Rx.map(([_otel, event]) => event))
}

export type { AppEvent } from '@/models/app-events.models'
