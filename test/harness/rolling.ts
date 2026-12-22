import { type AppFixture, createAppFixture } from './app-fixture'
import { LAYERS, queue } from './arrange'
import { latestMatch as latestMatchOf } from './inspect'

// The map roll is the trickiest window in the event pipeline: the app enters `syncState: 'rolling'` on the
// TransitionMap log, emits the destination NEW_GAME with the players it carries over once it arrives, then waits
// for the first roster poll timestamped after that to resync the roster (see pending-events.models.ts). Anything
// that happens to a player in between -- connecting, disconnecting, changing team on their own -- is reported by
// that resync as an event flagged `resync`, rather than at the moment it happened, by design.
//
// On the real game server, players are also blocked from self-serve team changes for a few seconds after the
// destination "Bringing World" line, so an organic team change can only be genuine either shortly before a
// roll starts or once the new match has been running a while -- never in the instant right after. The
// scenarios built on this respect that: they never simulate a self-swap landing in the very first post-roll
// poll, since that can't happen on a real server (the automatic side-swap every player gets as part of the
// roll itself is a different thing, and is asserted on separately).
//
// The scenarios live in two files -- server-rolling.test.ts for what the roster does across the window, and
// server-rolling-attribution.test.ts for which match an event is attributed to -- because every step of one
// waits on a roster poll, and one file's worth of them was long enough to set the whole suite's wall time.

// in-game admin for the scenarios that need one to issue a command
export const ROLL_ADMIN_STEAM_ID = '76561198000000009'

export type RollingFixture = AppFixture & {
	// Rolls to whatever the app has already set as the emulator's next layer (via its own AdminSetNextLayer,
	// driven by its queue). Deliberately doesn't override the layer directly: doing so fights the app's own
	// idea of what the next layer should be -- it keeps re-asserting its queue head over RCON every poll to
	// correct the "external" change, which is realistic server behavior but not what these tests are after.
	roll: () => void
	// Runs `fn` with RCON genuinely down, so no ListPlayers poll can complete until it comes back -- whatever
	// `fn` does (roll, connect, disconnect) is guaranteed to still be mid-roll from the app's point of view when
	// it resolves. The settle delay after goOffline mirrors cycleRcon's default downMs: without it the app may
	// not have noticed the drop yet, which is what made an earlier version of this flaky.
	withRconOffline: <T>(fn: () => T) => Promise<T>
	latestMatch: () => { id: number; layerId: string }
	// match creation is purely log-driven (onNewGameDuringRoll), so it can lag slightly behind
	// waitForRosterSync's RCON-based notion of "settled" -- poll rather than read once
	waitForNewMatch: (oldMatchId: number) => Promise<{ id: number; layerId: string }>
	// a NEW_GAME's roster is recorded via playerEventIndex (assocType 'game-participant'), so "was this player
	// carried over into the match" is just a join, no need to touch the superjson-encoded payload
	inNewGameRoster: (matchId: number, eos: string) => boolean
	// `fields` match top-level fields of the stored payload, such as `{ resync: true }`. An absent field reads as null
	countEventsFor: (type: string, eos: string, matchId?: number, fields?: Record<string, string | number | boolean | null>) => number
	// appEventId is only populated when the event's source links back to an app event (an admin/system action);
	// an organic change inferred purely from team polling never carries one. See buildEventRows in
	// squad-server.server.ts.
	latestTeamChangeIsOrganic: (matchId: number, eos: string) => boolean | undefined
}

export async function createRollingFixture(opts?: { env?: Record<string, string> }): Promise<RollingFixture> {
	const app = await createAppFixture({
		layerQueue: queue(LAYERS.gorodokRaas, LAYERS.sumariSeed),
		admins: [ROLL_ADMIN_STEAM_ID],
		adminSteamIds: [ROLL_ADMIN_STEAM_ID],
		// the queue generates the layers played after the seeded ones, a Training layer among them now and then, where
		// destroyed vehicles would otherwise go unrecorded and the scenario asserting on them would have nothing to see
		serverSettings: (settings) => {
			settings.skipDestroyedOnTrainingLayers = false
		},
		env: {
			// The archive scenario at the end of server-rolling.test.ts needs a match to be compactable as soon
			// as it is not the newest one. Inert for every test before it: with the scheduled pass an hour out,
			// nothing is compacted until that test drives a pass over the control socket.
			EVENT_ARCHIVE_WINDOW: '1ms',
			EVENT_ARCHIVE_MIN_HOT_MATCHES: '0',
			EVENT_ARCHIVE_INTERVAL: '1h',
			...opts?.env,
		},
	})

	const latestMatch = () => latestMatchOf(app)

	return {
		...app,
		latestMatch,
		roll: () => {
			app.emu.world.endMatch()
			app.emu.world.startNewGame()
		},
		withRconOffline: async (fn) => {
			const port = app.emu.rconPort
			await app.emu.rcon.goOffline()
			try {
				await app.waitForRconConnected(false)
				try {
					return fn()
				} finally {
					// Hold the window open until the app has read what `fn` logged. Bringing RCON back sooner lets the poll
					// that completes the roll beat those lines into the pipeline, which is a different scenario: the app
					// would then see the connect/disconnect against the settled new match rather than mid-roll.
					await app.waitForLogIngested()
				}
			} finally {
				await app.emu.rcon.goOnline(port)
			}
		},
		waitForNewMatch: (oldMatchId) =>
			app.waitFor(
				() => {
					const match = latestMatch()
					return match.id > oldMatchId ? match : undefined
				},
				{ label: 'the roll producing a new match history row' },
			),
		inNewGameRoster: (matchId, eos) => {
			const db = app.readDb()
			try {
				const row = db
					.prepare(
						`SELECT se.id FROM serverEvents se
						 JOIN playerEventIndex pei ON pei.serverEventId = se.id
						 WHERE se.type = 'NEW_GAME' AND se.matchId = ? AND pei.playerId = ?`,
					)
					.get(matchId, eos)
				return !!row
			} finally {
				db.close()
			}
		},
		countEventsFor: (type, eos, matchId, fields = {}) => {
			const db = app.readDb()
			try {
				let sql = `SELECT count(*) as n FROM serverEvents se
					JOIN playerEventIndex pei ON pei.serverEventId = se.id
					WHERE se.type = ? AND pei.playerId = ?`
				const params: (string | number)[] = [type, eos]
				if (matchId !== undefined) {
					sql += ' AND se.matchId = ?'
					params.push(matchId)
				}
				for (const [field, value] of Object.entries(fields)) {
					// superjson keeps the event under `json`, and sqlite reads a JSON boolean back as 0 or 1
					const path = `'$.json.${field}'`
					if (value === null) {
						sql += ` AND json_extract(se.data, ${path}) IS NULL`
					} else {
						sql += ` AND json_extract(se.data, ${path}) = ?`
						params.push(typeof value === 'boolean' ? Number(value) : value)
					}
				}
				return (db.prepare(sql).get(...params) as { n: number }).n
			} finally {
				db.close()
			}
		},
		latestTeamChangeIsOrganic: (matchId, eos) => {
			const db = app.readDb()
			try {
				const row = db
					.prepare(
						`SELECT se.appEventId as appEventId FROM serverEvents se
						 JOIN playerEventIndex pei ON pei.serverEventId = se.id
						 WHERE se.type = 'PLAYER_CHANGED_TEAM' AND se.matchId = ? AND pei.playerId = ?
						 ORDER BY se.id DESC LIMIT 1`,
					)
					.get(matchId, eos) as { appEventId: string | null } | undefined
				return row === undefined ? undefined : row.appEventId === null
			} finally {
				db.close()
			}
		},
	}
}
