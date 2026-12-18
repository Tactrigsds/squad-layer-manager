import { describe, expect, it } from 'vitest'

import type * as AppEvents from '@/models/app-events.models'
import * as CHAT from '@/models/chat.models'
import type * as L from '@/models/layer.models'
import type * as SE from '@/models/server-events.models'
import * as SM from '@/models/squad.models'

function makePlayer(eos: string, opts: Partial<SM.Player> = {}): SM.Player {
	return {
		ids: { eos, playerController: `ctrl_${eos}`, username: eos },
		teamId: 1,
		squadId: null,
		isLeader: false,
		isAdmin: false,
		adminGroups: [],
		role: 'Rifleman_01',
		...opts,
	}
}

function makeSquad(squadId: number, teamId: SM.TeamId, creatorEos: string, uniqueId: number): SM.UniqueSquad {
	return { squadId, teamId, creator: creatorEos, uniqueId, squadName: `Squad ${squadId}`, locked: false }
}

function warnAppEvent(targets: SM.PlayerId[], message = 'stop'): CHAT.AppFeedEvent {
	return {
		type: 'APP_EVENT',
		appEvent: {
			type: 'SLM_PLAYER_WARNED',
			id: 'app-1',
			time: 100,
			actor: { type: 'slm-user', userId: 1n },
			serverId: 's1',
			matchId: 1,
			causeId: null,
			instanceId: null,
			message,
			targets,
			counted: true,
		} satisfies AppEvents.PlayerWarned,
	}
}

function warnServerEvent(player: SM.PlayerId, reason: string, id: number, source?: SE.PlayerWarned['source']): SE.PlayerWarned {
	return { type: 'PLAYER_WARNED', id, time: 100 + id, matchId: 1, reason, player, source }
}

describe('chat.models application-event collapse', () => {
	function seededState(players: SM.Player[]): CHAT.ChatState {
		const state = CHAT.getInitialChatState()
		state.interpolatedState.players = SM.toLiveTeams({ players, squads: [] }).players
		return state
	}

	it('collapses an attributed warn into its app-event entry', () => {
		const state = seededState([makePlayer('eos-1')])
		CHAT.handleEvent(state, warnAppEvent(['eos-1']))
		CHAT.handleEvent(state, warnServerEvent('eos-1', 'stop', 1, { type: 'event', id: 'app-1' }))

		expect(state.eventBuffer).toHaveLength(1)
		const entry = state.eventBuffer[0]
		expect(entry.type).toBe('APP_EVENT')
		if (entry.type !== 'APP_EVENT') throw new Error('unreachable')
		expect(entry.collapsed).toHaveLength(1)
		expect(entry.targetPlayers.map((p) => p.ids.eos)).toEqual(['eos-1'])
	})

	it('aggregates multiple warns under one entry', () => {
		const state = seededState([makePlayer('eos-1'), makePlayer('eos-2')])
		CHAT.handleEvent(state, warnAppEvent(['eos-1', 'eos-2']))
		CHAT.handleEvent(state, warnServerEvent('eos-1', 'stop', 1, { type: 'event', id: 'app-1' }))
		CHAT.handleEvent(state, warnServerEvent('eos-2', 'stop', 2, { type: 'event', id: 'app-1' }))

		expect(state.eventBuffer).toHaveLength(1)
		const entry = state.eventBuffer[0]
		if (entry.type !== 'APP_EVENT') throw new Error('expected APP_EVENT')
		expect(entry.collapsed).toHaveLength(2)
	})

	it('renders a warn standalone when it has no app-event source', () => {
		const state = seededState([makePlayer('eos-1')])
		CHAT.handleEvent(state, warnServerEvent('eos-1', 'stop', 1))

		expect(state.eventBuffer).toHaveLength(1)
		expect(state.eventBuffer[0].type).toBe('PLAYER_WARNED')
	})

	it('falls back to standalone when the referenced app event is not buffered', () => {
		const state = seededState([makePlayer('eos-1')])
		CHAT.handleEvent(state, warnServerEvent('eos-1', 'stop', 1, { type: 'event', id: 'missing' }))

		expect(state.eventBuffer).toHaveLength(1)
		expect(state.eventBuffer[0].type).toBe('PLAYER_WARNED')
	})

	it('collapses a non-warn attributed event (PLAYER_CHANGED_TEAM) into its app entry', () => {
		const state = seededState([makePlayer('eos-1')])
		const appEvent: CHAT.AppFeedEvent = {
			type: 'APP_EVENT',
			appEvent: {
				type: 'SLM_TEAM_CHANGE_FORCED',
				id: 'app-1',
				time: 100,
				actor: { type: 'slm-user', userId: 1n },
				serverId: 's1',
				matchId: 1,
				causeId: null,
				instanceId: null,
				targets: ['eos-1'],
			} satisfies AppEvents.TeamChangeForced,
		}
		CHAT.handleEvent(state, appEvent)
		const changed: SE.PlayerChangedTeam = {
			type: 'PLAYER_CHANGED_TEAM',
			id: 1,
			time: 101,
			matchId: 1,
			player: 'eos-1',
			newTeamId: 2,
			source: { type: 'event', id: 'app-1' },
		}
		CHAT.handleEvent(state, changed)

		expect(state.eventBuffer).toHaveLength(1)
		const entry = state.eventBuffer[0]
		if (entry.type !== 'APP_EVENT') throw new Error('expected APP_EVENT')
		expect(entry.collapsed).toHaveLength(1)
		expect(entry.targetPlayers.map((p) => p.ids.eos)).toEqual(['eos-1'])
	})

	// a queue save renders the next layer itself, so its MAP_SET server event must fold into the SLM_QUEUE_UPDATED rather
	// than trailing it as a redundant "Next layer set to X" line
	it('collapses a queue-driven MAP_SET into its SLM_QUEUE_UPDATED entry', () => {
		const state = seededState([makePlayer('eos-1')])
		const queueUpdated: CHAT.AppFeedEvent = {
			type: 'APP_EVENT',
			appEvent: {
				type: 'SLM_QUEUE_UPDATED',
				id: 'app-q',
				time: 100,
				actor: { type: 'slm-user', userId: 1n },
				serverId: 's1',
				matchId: 1,
				causeId: null,
				instanceId: null,
				trigger: 'user-edit',
				ops: [],
				prevList: [],
				list: [],
			} satisfies AppEvents.QueueUpdated,
		}
		CHAT.handleEvent(state, queueUpdated)
		const mapSet: SE.MapSet = {
			type: 'MAP_SET',
			id: 1,
			time: 101,
			matchId: 1,
			layerId: 'l1' as L.LayerId,
			source: { type: 'event', id: 'app-q' },
		}
		CHAT.handleEvent(state, mapSet)

		expect(state.eventBuffer).toHaveLength(1)
		const entry = state.eventBuffer[0]
		if (entry.type !== 'APP_EVENT') throw new Error('expected APP_EVENT')
		expect(entry.collapsed).toHaveLength(1)
	})

	it('enriches a SQUAD_DISBANDED app event with its members as targetPlayers', () => {
		const state = seededState([makePlayer('eos-1'), makePlayer('eos-2')])
		const appEvent: CHAT.AppFeedEvent = {
			type: 'APP_EVENT',
			appEvent: {
				type: 'SLM_SQUAD_DISBANDED',
				id: 'app-1',
				time: 100,
				actor: { type: 'system' },
				serverId: 's1',
				matchId: 1,
				causeId: null,
				instanceId: null,
				teamId: 1,
				squadId: 3,
				squadName: 'Alpha',
				members: ['eos-1', 'eos-2'],
			} satisfies AppEvents.SquadDisbanded,
		}
		CHAT.handleEvent(state, appEvent)

		const entry = state.eventBuffer[0]
		if (entry.type !== 'APP_EVENT') throw new Error('expected APP_EVENT')
		expect(entry.targetPlayers.map((p) => p.ids.eos)).toEqual(['eos-1', 'eos-2'])
	})

	it('resolves actorPlayer for an in-game-user actor (external queue sync)', () => {
		const state = seededState([makePlayer('eos-1')])
		const appEvent: CHAT.AppFeedEvent = {
			type: 'APP_EVENT',
			appEvent: {
				type: 'SLM_QUEUE_UPDATED',
				id: 'app-q',
				time: 100,
				actor: { type: 'ingame-user', playerId: 'eos-1' },
				serverId: 's1',
				matchId: 1,
				causeId: null,
				instanceId: null,
				trigger: 'external-layer-change',
				ops: [],
				prevList: [],
				list: [],
			} satisfies AppEvents.QueueUpdated,
		}
		CHAT.handleEvent(state, appEvent)
		const entry = state.eventBuffer[0]
		if (entry.type !== 'APP_EVENT') throw new Error('expected APP_EVENT')
		expect(entry.actorPlayer?.ids.eos).toBe('eos-1')
	})

	it('names a target who has left the server, rather than dropping them', () => {
		const state = seededState([])
		// the player took part in the match and has since disconnected -- which is what a kick does to its own target
		state.interpolatedState.recentPlayers = new Map([['eos-gone', { ids: { eos: 'eos-gone', username: 'Gone' }, isAdmin: false }]])
		const appEvent: CHAT.AppFeedEvent = {
			type: 'APP_EVENT',
			appEvent: {
				type: 'SLM_PLAYER_KICKED',
				id: 'app-k',
				time: 100,
				actor: { type: 'ingame-user', playerId: 'eos-gone' },
				serverId: 's1',
				matchId: 1,
				causeId: null,
				instanceId: null,
				targets: ['eos-gone'],
				counted: true,
			} satisfies AppEvents.PlayerKicked,
		}
		CHAT.handleEvent(state, appEvent)
		const entry = state.eventBuffer[0]
		if (entry.type !== 'APP_EVENT') throw new Error('expected APP_EVENT')
		expect(entry.targetPlayers.map((p) => p.ids.username)).toEqual(['Gone'])
		expect(entry.actorPlayer?.ids.username).toBe('Gone')
	})
})

describe('mergeAppEvents', () => {
	const appEvent = (id: string, time: number): AppEvents.AppEvent =>
		({
			type: 'SLM_MATCH_ENDED',
			id,
			time,
			actor: { type: 'system' },
			serverId: 's1',
			matchId: 1,
			causeId: null,
			instanceId: null,
		}) satisfies AppEvents.MatchEnded

	const idsOf = (events: (SE.Event | CHAT.AppFeedEvent)[]) => events.map((e) => (e.type === 'APP_EVENT' ? e.appEvent.id : e.id))

	it('places each app event before the first server event it precedes in time', () => {
		const merged = CHAT.mergeAppEvents(
			[warnServerEvent('eos-1', 'a', 1), warnServerEvent('eos-1', 'b', 2)],
			[appEvent('app-1', 100), appEvent('app-2', 102)],
		)
		// warns are at time 101 and 102; app events sort before a server event of the same time
		expect(idsOf(merged)).toEqual(['app-1', 1, 'app-2', 2])
	})

	it('keeps server events in the order given, not in time order', () => {
		// recorded times are log timestamps and can run backwards relative to insertion order
		const out = warnServerEvent('eos-1', 'a', 1)
		const first = { ...warnServerEvent('eos-1', 'b', 2), time: 1 }
		expect(idsOf(CHAT.mergeAppEvents([out, first], []))).toEqual([1, 2])
	})

	it('places an app event before a server event attributed to it even when it is timestamped later', () => {
		const attributed = { ...warnServerEvent('eos-1', 'a', 1, { type: 'event', id: 'app-late' }), time: 1 }
		const merged = CHAT.mergeAppEvents([attributed], [appEvent('app-late', 500)])
		expect(idsOf(merged)).toEqual(['app-late', 1])
	})

	it('appends app events with no server event left to precede', () => {
		expect(idsOf(CHAT.mergeAppEvents([warnServerEvent('eos-1', 'a', 1)], [appEvent('app-1', 900)]))).toEqual([1, 'app-1'])
	})
})

describe('burst grouping', () => {
	function bufferOf(players: SM.Player[], events: SE.Event[]): CHAT.ChatState {
		const state = CHAT.getInitialChatState()
		state.interpolatedState.players = SM.toLiveTeams({ players, squads: [] }).players
		for (const event of events) CHAT.handleEvent(state, event)
		return state
	}
	const rcon = { type: 'rcon' } as const
	const admin = (eos: string): SE.PlayerWarned['source'] => ({ type: 'player', playerIds: { eos, username: eos, steam: eos } })
	const warnAt = (player: SM.PlayerId, reason: string, id: number, time: number): SE.PlayerWarned => ({
		...warnServerEvent(player, reason, id, rcon),
		time,
	})
	const vehicle = (instanceId: number): SE.TargetActor => ({ className: 'BP_BTR82A', instanceId, targetType: 'IFV' })
	const hit = (id: number, time: number, attacker: SM.Player, instanceId: number): CHAT.EventEnriched => ({
		type: 'VEHICLE_DAMAGED',
		id,
		time,
		matchId: 1,
		vehicle: vehicle(instanceId),
		teamId: 2,
		damage: 40,
		damageType: null,
		weapon: 'BP_RPG7',
		variant: 'normal',
		attacker,
	})
	const wound = (id: number, victim: SM.Player, attacker: SM.Player, variant: SE.PlayerWoundedOrDiedVariant): CHAT.EventEnriched => ({
		type: 'PLAYER_WOUNDED',
		id,
		time: 100 + id,
		matchId: 1,
		damage: 100,
		damageSource: 'BP_Mortar',
		variant,
		victim,
		attacker,
	})
	const types = (entries: CHAT.EventEnriched[]) => entries.map((e) => e.type)
	function onlyBurst(entries: CHAT.EventEnriched[]): CHAT.Burst {
		expect(entries).toHaveLength(1)
		if (entries[0].type !== 'BURST') throw new Error(`expected BURST, got ${entries[0].type}`)
		return entries[0]
	}

	it('keeps warns raw in the buffer', () => {
		const state = bufferOf(
			[makePlayer('eos-1'), makePlayer('eos-2')],
			[warnServerEvent('eos-1', 'stop', 1, rcon), warnServerEvent('eos-2', 'stop', 2, rcon)],
		)
		expect(types(state.eventBuffer)).toEqual(['PLAYER_WARNED', 'PLAYER_WARNED'])
	})

	it('folds same-text same-source warns into one burst, identified and timed by its first member', () => {
		const players = [makePlayer('eos-1'), makePlayer('eos-2'), makePlayer('eos-3')]
		const state = bufferOf(
			players,
			[1, 2, 3].map((id) => warnServerEvent(`eos-${id}`, 'stop', id, rcon)),
		)
		const burst = onlyBurst(CHAT.groupBursts(state.eventBuffer))
		expect(burst.kind).toBe('PLAYER_WARNED')
		expect(burst.events.map((e) => e.id)).toEqual([1, 2, 3])
		expect(burst.id).toBe(1)
		expect(burst.time).toBe(101)
		expect([...CHAT.iterContainedEventIds(burst)]).toEqual([1, 1, 2, 3])
	})

	it('keeps warns with different text or from different sources separate', () => {
		const state = bufferOf(
			[makePlayer('eos-1'), makePlayer('eos-2'), makePlayer('eos-3')],
			[
				warnServerEvent('eos-1', 'stop', 1, admin('adminA')),
				warnServerEvent('eos-2', 'stop', 2, admin('adminB')),
				warnServerEvent('eos-3', 'go', 3, admin('adminA')),
			],
		)
		expect(types(CHAT.groupBursts(state.eventBuffer))).toEqual(['PLAYER_WARNED', 'PLAYER_WARNED', 'PLAYER_WARNED'])
	})

	it('measures the window from the latest member', () => {
		const players = [makePlayer('eos-1'), makePlayer('eos-2'), makePlayer('eos-3'), makePlayer('eos-4')]
		const window = CHAT.BURST_WINDOW_MS
		const state = bufferOf(players, [
			warnAt('eos-1', 'stop', 1, 1000),
			warnAt('eos-2', 'stop', 2, 1000 + window),
			warnAt('eos-3', 'stop', 3, 1000 + 2 * window),
			warnAt('eos-4', 'stop', 4, 1000 + 3 * window + 1),
		])
		const grouped = CHAT.groupBursts(state.eventBuffer)
		expect(types(grouped)).toEqual(['BURST', 'PLAYER_WARNED'])
		expect(grouped[1].id).toBe(4)
	})

	it('folds across an interleaving entry, keeping the burst where its first member was', () => {
		const chat: SE.ChatMessage = {
			type: 'CHAT_MESSAGE',
			id: 2,
			time: 102,
			matchId: 1,
			player: 'eos-1',
			message: 'hi',
			channel: { type: 'ChatAll' },
		}
		const state = bufferOf(
			[makePlayer('eos-1'), makePlayer('eos-2')],
			[warnServerEvent('eos-1', 'stop', 1, rcon), chat, warnServerEvent('eos-2', 'stop', 3, rcon)],
		)
		expect(types(CHAT.groupBursts(state.eventBuffer))).toEqual(['BURST', 'CHAT_MESSAGE'])
	})

	it("folds one attacker's hits on one vehicle, apart from their hits on another", () => {
		const gunner = makePlayer('gunner')
		const grouped = CHAT.groupBursts([hit(1, 100, gunner, 7), hit(2, 200, gunner, 7), hit(3, 300, gunner, 8), hit(4, 400, gunner, 7)])
		expect(types(grouped)).toEqual(['BURST', 'VEHICLE_DAMAGED'])
		const burst = grouped[0]
		if (burst.type !== 'BURST') throw new Error('expected BURST')
		expect(burst.events.map((e) => e.id)).toEqual([1, 2, 4])
	})

	it("folds one attacker's hits on a FOB radio, apart from the hit that bottoms it out", () => {
		const sapper = makePlayer('sapper')
		const radioHit = (id: number, bottomedOut: boolean): CHAT.EventEnriched => ({
			type: 'FOB_RADIO_DAMAGED',
			id,
			time: 100 * id,
			matchId: 1,
			radio: { className: 'BP_FOBRadio_RGF', instanceId: 9, targetType: 'RADIO' },
			teamId: 2,
			damageType: null,
			weapon: 'BP_RPG7',
			variant: 'normal',
			damage: 50,
			health: 100,
			bottomedOut,
			attacker: sapper,
		})
		const grouped = CHAT.groupBursts([radioHit(1, false), radioHit(2, false), radioHit(3, true), radioHit(4, false)])
		expect(types(grouped)).toEqual(['BURST', 'FOB_RADIO_DAMAGED'])
		const burst = grouped[0]
		if (burst.type !== 'BURST') throw new Error('expected BURST')
		expect(burst.events.map((e) => e.id)).toEqual([1, 2, 4])
	})

	it("folds one attacker's wounds of a kind, but never suicides", () => {
		const mortar = makePlayer('mortar')
		const grouped = CHAT.groupBursts([
			wound(1, makePlayer('a'), mortar, 'normal'),
			wound(2, makePlayer('b'), mortar, 'normal'),
			wound(3, makePlayer('c'), mortar, 'teamkill'),
			wound(4, mortar, mortar, 'suicide'),
			wound(5, mortar, mortar, 'suicide'),
		])
		expect(types(grouped)).toEqual(['BURST', 'PLAYER_WOUNDED', 'PLAYER_WOUNDED', 'PLAYER_WOUNDED'])
	})

	it('replaces a burst with a new entry as members join a live feed, leaving earlier results untouched', () => {
		const gunner = makePlayer('gunner')
		const state = CHAT.getInitialChatState()
		const filter = CHAT.createBufferFilter({ groupBursts: true })
		const keepAll = () => true

		state.eventBuffer.push(hit(1, 100, gunner, 7), hit(2, 200, gunner, 7))
		const first = filter(state, keepAll, [])
		const firstBurst = onlyBurst(first)
		expect(firstBurst.events).toHaveLength(2)

		state.eventBuffer.push(hit(3, 300, gunner, 7))
		const second = filter(state, keepAll, [])
		expect(second).not.toBe(first)
		expect(onlyBurst(second)).not.toBe(firstBurst)
		expect(onlyBurst(second).events).toHaveLength(3)
		expect(firstBurst.events).toHaveLength(2)

		expect(filter(state, keepAll, [])).toBe(second)
	})
})

describe('warn target summary grouping', () => {
	function summaryFor(players: SM.Player[], squads: SM.UniqueSquad[], targets: SM.PlayerId[]): CHAT.WarnSummary {
		const state = CHAT.getInitialChatState()
		state.interpolatedState.players = SM.toLiveTeams({ players, squads: [] }).players
		state.interpolatedState.squads = SM.toLiveTeams({ players: [], squads }).squads
		CHAT.handleEvent(state, warnAppEvent(targets))
		const entry = state.eventBuffer[0]
		if (entry.type !== 'APP_EVENT') throw new Error('expected APP_EVENT')
		return entry.warnSummary
	}

	it('everyone: all players warned', () => {
		const players = [makePlayer('a'), makePlayer('b')]
		expect(summaryFor(players, [], ['a', 'b'])).toEqual({ type: 'everyone' })
	})

	it('all-admins: exactly the admin set warned', () => {
		const players = [makePlayer('a', { isAdmin: true }), makePlayer('b', { isAdmin: true }), makePlayer('c')]
		expect(summaryFor(players, [], ['a', 'b'])).toEqual({ type: 'all-admins' })
	})

	it('teams: an entire team warned', () => {
		const players = [
			makePlayer('a', { teamId: 1 }),
			makePlayer('b', { teamId: 1 }),
			makePlayer('c', { teamId: 2 }),
			makePlayer('d', { teamId: 2 }),
		]
		expect(summaryFor(players, [], ['a', 'b'])).toEqual({ type: 'teams', teamIds: [1] })
	})

	it('squads: a full squad plus loose players (not a full team)', () => {
		const players = [
			makePlayer('a', { teamId: 1, squadId: 1 }),
			makePlayer('b', { teamId: 1, squadId: 1 }),
			makePlayer('c', { teamId: 1 }), // loose, warned
			makePlayer('e', { teamId: 1 }), // loose, NOT warned -> team 1 isn't fully warned
			makePlayer('d', { teamId: 2 }),
		]
		const squads = [makeSquad(1, 1, 'a', 101)]
		const summary = summaryFor(players, squads, ['a', 'b', 'c'])
		expect(summary.type).toBe('squads')
		if (summary.type !== 'squads') throw new Error('unreachable')
		expect(summary.squads.map((s) => s.uniqueId)).toEqual([101])
		expect(summary.otherPlayerCount).toBe(1)
	})

	it('players: an ad-hoc subset with no full group', () => {
		const players = [
			makePlayer('a', { teamId: 1, squadId: 1 }),
			makePlayer('b', { teamId: 1, squadId: 1 }),
			makePlayer('c', { teamId: 1 }),
		]
		const squads = [makeSquad(1, 1, 'a', 101)]
		expect(summaryFor(players, squads, ['a', 'c'])).toEqual({ type: 'players' })
	})

	it('squads outrank everyone: a squad that happens to be the whole server is still named', () => {
		const players = [makePlayer('a', { teamId: 1, squadId: 1 }), makePlayer('b', { teamId: 1, squadId: 1 })]
		const squads = [makeSquad(1, 1, 'a', 101)]
		const summary = summaryFor(players, squads, ['a', 'b'])
		expect(summary.type).toBe('squads')
		if (summary.type !== 'squads') throw new Error('unreachable')
		expect(summary.squads.map((s) => s.uniqueId)).toEqual([101])
		expect(summary.otherPlayerCount).toBe(0)
	})

	it('squads outrank teams: a squad that happens to be a whole team is still named', () => {
		const players = [
			makePlayer('a', { teamId: 1, squadId: 1 }),
			makePlayer('b', { teamId: 1, squadId: 1 }),
			makePlayer('c', { teamId: 2 }),
		]
		const squads = [makeSquad(1, 1, 'a', 101)]
		expect(summaryFor(players, squads, ['a', 'b']).type).toBe('squads')
	})

	// past the preempt limit the squad list is longer and less useful than the broader description
	it('everyone outranks squads once too many squads are named', () => {
		const players = [
			makePlayer('a', { teamId: 1, squadId: 1 }),
			makePlayer('b', { teamId: 1, squadId: 2 }),
			makePlayer('c', { teamId: 2, squadId: 3 }),
		]
		const squads = [makeSquad(1, 1, 'a', 101), makeSquad(2, 1, 'b', 102), makeSquad(3, 2, 'c', 103)]
		expect(summaryFor(players, squads, ['a', 'b', 'c'])).toEqual({ type: 'everyone' })
	})

	// the squads must account for every target, so a broader set that merely contains one keeps the broader summary
	it('everyone outranks squads when loose players are also warned', () => {
		const players = [
			makePlayer('a', { teamId: 1, squadId: 1 }),
			makePlayer('b', { teamId: 1, squadId: 1 }),
			makePlayer('c', { teamId: 2 }),
		]
		const squads = [makeSquad(1, 1, 'a', 101)]
		expect(summaryFor(players, squads, ['a', 'b', 'c'])).toEqual({ type: 'everyone' })
	})
})

describe('chat.models recent players', () => {
	function connected(player: SM.Player, id: number): SE.PlayerConnected {
		return { type: 'PLAYER_CONNECTED', id, time: 100 + id, matchId: 1, player }
	}
	function disconnected(eos: SM.PlayerId, id: number): SE.PlayerDisconnected {
		return { type: 'PLAYER_DISCONNECTED', id, time: 100 + id, matchId: 1, player: eos }
	}
	function died(victim: SM.PlayerId, attacker: SM.PlayerId, id: number): SE.PlayerDied {
		return {
			type: 'PLAYER_DIED',
			id,
			time: 100 + id,
			matchId: 1,
			victim,
			attacker,
			damage: 100,
			damageSource: 'rifle',
			deathVariant: 'killed',
			variant: 'normal',
		}
	}
	function reset(players: SM.Player[], id: number, source: SE.Reset['source']): SE.Reset {
		return { type: 'RESET', id, time: 100 + id, matchId: 1, source, state: { players, squads: [] } }
	}
	function newGame(id: number): SE.NewGame {
		return { type: 'NEW_GAME', id, time: 100 + id, matchId: 1, source: 'new-game-detected', layerId: 'l1' as L.LayerId }
	}
	const recentIds = (state: CHAT.ChatState) => [...state.interpolatedState.recentPlayers.values()].map((p) => p.ids.eos)

	it('keeps a disconnected player in recentPlayers, but off the live roster', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, connected(makePlayer('b'), 2))
		CHAT.handleEvent(state, disconnected('a', 3))

		expect([...state.interpolatedState.players.values()].map((p) => p.ids.eos)).toEqual(['b'])
		expect(recentIds(state)).toEqual(['a', 'b'])
	})

	it('does not duplicate a player who reconnects', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, disconnected('a', 2))
		CHAT.handleEvent(state, connected(makePlayer('a'), 3))

		expect(recentIds(state)).toEqual(['a'])
	})

	it('keeps a score across a disconnect and reconnect', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, connected(makePlayer('b'), 2))
		CHAT.handleEvent(state, died('b', 'a', 3))
		CHAT.handleEvent(state, disconnected('a', 4))

		expect(state.interpolatedState.playerStats['a'].kills).toBe(1)
		expect(recentIds(state)).toContain('a')

		CHAT.handleEvent(state, connected(makePlayer('a'), 5))
		expect(state.interpolatedState.playerStats['a'].kills).toBe(1)
	})

	// a same-match rcon reconnect reseeds the roster with a RESET. Wiping stats there would cost the match every
	// score built up before the reconnect.
	it('keeps scores across a same-match rcon reconnect', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, connected(makePlayer('b'), 2))
		CHAT.handleEvent(state, died('b', 'a', 3))

		CHAT.handleEvent(state, reset([makePlayer('a'), makePlayer('b'), makePlayer('c')], 4, 'rcon-reconnected'))

		expect(state.interpolatedState.playerStats['a'].kills).toBe(1)
		expect(recentIds(state)).toEqual(['a', 'b', 'c'])
	})

	it('clears recentPlayers and scores at a match boundary', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, connected(makePlayer('b'), 2))
		CHAT.handleEvent(state, died('b', 'a', 3))
		CHAT.handleEvent(state, disconnected('b', 4))

		CHAT.handleEvent(state, newGame(5))

		expect(state.interpolatedState.playerStats).toEqual({})
		// 'b' left before the boundary, so only the surviving roster carries over
		expect(recentIds(state)).toEqual(['a'])
	})
})

describe('chat.models recent squads', () => {
	function connected(player: SM.Player, id: number): SE.PlayerConnected {
		return { type: 'PLAYER_CONNECTED', id, time: 100 + id, matchId: 1, player }
	}
	function squadCreated(squad: SM.UniqueSquad, id: number): SE.SquadCreated {
		return { type: 'SQUAD_CREATED', id, time: 100 + id, matchId: 1, squad }
	}
	function squadDisbanded(uniqueId: number, id: number): SE.SquadDisbanded {
		return { type: 'SQUAD_DISBANDED', id, time: 100 + id, matchId: 1, uniqueId }
	}
	function squadRenamed(uniqueId: number, oldSquadName: string, newSquadName: string, id: number): SE.SquadRenamed {
		return { type: 'SQUAD_RENAMED', id, time: 100 + id, matchId: 1, uniqueId, oldSquadName, newSquadName }
	}
	function newGame(id: number): SE.NewGame {
		return { type: 'NEW_GAME', id, time: 100 + id, matchId: 1, source: 'new-game-detected', layerId: 'l1' as L.LayerId }
	}
	function joinedSquad(playerEos: SM.PlayerId, uniqueId: number, id: number): SE.PlayerJoinedSquad {
		return { type: 'PLAYER_JOINED_SQUAD', id, time: 100 + id, matchId: 1, uniqueId, player: playerEos }
	}
	function promoted(playerEos: SM.PlayerId, uniqueId: number, id: number): SE.PlayerPromotedToLeader {
		return { type: 'PLAYER_PROMOTED_TO_LEADER', id, time: 100 + id, matchId: 1, uniqueId, player: playerEos }
	}
	// synthesized SQUAD_CREATED: the create log never landed, so the poll invented the squad. It carries no
	// creation-time membership; the join/promote events reconciled from the same poll establish it instead.
	function synthesizedSquad(squad: SM.UniqueSquad, id: number): SE.SquadCreated {
		return { type: 'SQUAD_CREATED', id, time: 100 + id, matchId: 1, squad, synthesized: true }
	}
	function resetEmpty(id: number): SE.Reset {
		return { type: 'RESET', id, time: 100 + id, matchId: 1, source: 'rcon-reconnected', state: { players: [], squads: [] } }
	}
	const recentUniqueIds = (state: CHAT.ChatState) => [...state.interpolatedState.recentSquads.values()].map((s) => s.uniqueId)
	const byEos = (state: CHAT.ChatState, eos: string) => state.interpolatedState.players.get(eos)!

	function stateWithSquad() {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, squadCreated(makeSquad(1, 1, 'a', 101), 2))
		return state
	}

	it('keeps a disbanded squad in recentSquads, but off the live squad list', () => {
		const state = stateWithSquad()
		CHAT.handleEvent(state, squadDisbanded(101, 3))

		expect(state.interpolatedState.squads).toHaveLength(0)
		expect(recentUniqueIds(state)).toEqual([101])
		const recent = CHAT.InterpolableState.findRecentSquad(state.interpolatedState, 101)
		expect(recent).toMatchObject({ uniqueId: 101, squadId: 1, teamId: 1, creator: 'a', squadName: 'Squad 1' })
	})

	it('tracks a rename, and keeps the new name after the squad disbands', () => {
		const state = stateWithSquad()
		CHAT.handleEvent(state, squadRenamed(101, 'Squad 1', 'Armour', 3))
		expect(recentUniqueIds(state)).toEqual([101])
		expect(CHAT.InterpolableState.findRecentSquad(state.interpolatedState, 101)?.squadName).toBe('Armour')

		CHAT.handleEvent(state, squadDisbanded(101, 4))
		expect(CHAT.InterpolableState.findRecentSquad(state.interpolatedState, 101)?.squadName).toBe('Armour')
	})

	// squad ids get reused, so a later instance must not inherit the earlier one's entry
	it('tracks two instances that reuse the same in-game squad id separately', () => {
		const state = stateWithSquad()
		CHAT.handleEvent(state, squadDisbanded(101, 3))
		CHAT.handleEvent(state, squadCreated(makeSquad(1, 1, 'a', 102), 4))

		expect(recentUniqueIds(state)).toEqual([101, 102])
	})

	// SQUAD_CREATED is parsed from the log stream while the creator's PLAYER_CONNECTED is reconciled from the teams
	// poll, so the create can land before its creator is on the roster. The squad must still be tracked, or every
	// later PLAYER_JOINED_SQUAD referencing it is dropped and its members are stuck as Unassigned.
	it('tracks a squad created before its creator joins the roster, so joins still land', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, squadCreated(makeSquad(1, 1, 'a', 101), 1))
		CHAT.handleEvent(state, connected(makePlayer('a'), 2))
		CHAT.handleEvent(state, connected(makePlayer('b'), 3))
		CHAT.handleEvent(state, joinedSquad('a', 101, 4))
		CHAT.handleEvent(state, joinedSquad('b', 101, 5))

		expect([...state.interpolatedState.squads.values()].map((s) => s.uniqueId)).toEqual([101])
		const byEos = (eos: string) => state.interpolatedState.players.get(eos)
		expect(byEos('a')?.squadId).toBe(1)
		expect(byEos('b')?.squadId).toBe(1)
	})

	// A synthesized squad never resolves its creator through the create event (there's no membership on it); the
	// creator's leadership arrives via the poll's join+promote, which can land after the synthesized create. The
	// squad must be tracked so those land -- this is the reconnect/roll ordering the CI flake exposed.
	it('tracks a synthesized squad and lands its poll-reconciled joins and promote', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, synthesizedSquad(makeSquad(1, 1, 'a', 101), 1))
		CHAT.handleEvent(state, connected(makePlayer('a'), 2))
		CHAT.handleEvent(state, connected(makePlayer('b'), 3))
		CHAT.handleEvent(state, joinedSquad('a', 101, 4))
		CHAT.handleEvent(state, promoted('a', 101, 5))
		CHAT.handleEvent(state, joinedSquad('b', 101, 6))

		expect([...state.interpolatedState.squads.values()].map((s) => s.uniqueId)).toEqual([101])
		expect(byEos(state, 'a')).toMatchObject({ squadId: 1, isLeader: true })
		expect(byEos(state, 'b')).toMatchObject({ squadId: 1, isLeader: false })
	})

	// A same-match rcon reconnect wipes the roster with an empty RESET, taking the squad and its membership with it.
	// The post-reconnect poll re-adds everyone and re-synthesizes the squad (new uniqueId); membership must re-form.
	it('recovers a squad and its members after a RESET wipes them', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, connected(makePlayer('b'), 2))
		CHAT.handleEvent(state, squadCreated(makeSquad(1, 1, 'a', 101), 3))
		CHAT.handleEvent(state, joinedSquad('b', 101, 4))
		expect(byEos(state, 'a')).toMatchObject({ squadId: 1, isLeader: true })

		CHAT.handleEvent(state, resetEmpty(5))
		expect(state.interpolatedState.squads).toHaveLength(0)
		expect(state.interpolatedState.players).toHaveLength(0)

		CHAT.handleEvent(state, connected(makePlayer('a'), 6))
		CHAT.handleEvent(state, connected(makePlayer('b'), 7))
		CHAT.handleEvent(state, synthesizedSquad(makeSquad(1, 1, 'a', 102), 8))
		CHAT.handleEvent(state, joinedSquad('a', 102, 9))
		CHAT.handleEvent(state, promoted('a', 102, 10))
		CHAT.handleEvent(state, joinedSquad('b', 102, 11))

		expect([...state.interpolatedState.squads.values()].map((s) => s.uniqueId)).toEqual([102])
		expect(byEos(state, 'a')).toMatchObject({ squadId: 1, isLeader: true })
		expect(byEos(state, 'b')).toMatchObject({ squadId: 1, isLeader: false })
	})

	it('clears recentSquads at a match boundary', () => {
		const state = stateWithSquad()
		CHAT.handleEvent(state, squadDisbanded(101, 3))
		CHAT.handleEvent(state, newGame(4))

		expect(recentUniqueIds(state)).toEqual([])
	})
})

describe('admin camera tracking', () => {
	function seededState(players: SM.Player[]): CHAT.ChatState {
		const state = CHAT.getInitialChatState()
		state.interpolatedState.players = SM.toLiveTeams({ players, squads: [] }).players
		return state
	}

	function possessed(player: SM.PlayerId, id: number): SE.PossessedAdminCamera {
		return { type: 'POSSESSED_ADMIN_CAMERA', id, time: id, matchId: 1, player }
	}
	function unpossessed(player: SM.PlayerId, id: number): SE.UnpossessedAdminCamera {
		return { type: 'UNPOSSESSED_ADMIN_CAMERA', id, time: id, matchId: 1, player }
	}

	it('tracks possess and unpossess', () => {
		const state = seededState([makePlayer('a'), makePlayer('b')])
		CHAT.handleEvent(state, possessed('a', 1))
		CHAT.handleEvent(state, possessed('b', 2))
		expect(state.interpolatedState.adminCamPlayerIds).toEqual(['a', 'b'])

		CHAT.handleEvent(state, unpossessed('a', 3))
		expect(state.interpolatedState.adminCamPlayerIds).toEqual(['b'])
	})

	it('drops a player who disconnects while in admin camera', () => {
		const state = seededState([makePlayer('a')])
		CHAT.handleEvent(state, possessed('a', 1))
		CHAT.handleEvent(state, { type: 'PLAYER_DISCONNECTED', id: 2, time: 2, matchId: 1, player: 'a' })
		expect(state.interpolatedState.adminCamPlayerIds).toEqual([])
	})

	it('assumes nobody is in admin camera after a RESET', () => {
		const state = seededState([makePlayer('a')])
		CHAT.handleEvent(state, possessed('a', 1))
		CHAT.handleEvent(state, {
			type: 'RESET',
			id: 2,
			time: 2,
			matchId: 1,
			source: 'rcon-reconnected',
			state: { players: [makePlayer('a')], squads: [] },
		})
		expect(state.interpolatedState.adminCamPlayerIds).toEqual([])
	})
})

describe('Wire codec', () => {
	// a buffer covering every kind of hoisted field: a bare player, a roster, a squad, a player list plus nested
	// collapsed events, and a type the codec leaves alone
	function enrichedBuffer() {
		const alice = makePlayer('eos-1')
		const bob = makePlayer('eos-2', { teamId: 2 })
		const squad = makeSquad(1, 1, 'eos-1', 10)
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, {
			type: 'RESET',
			id: 1,
			time: 1,
			matchId: 1,
			source: 'server-roll',
			state: { players: [alice, bob], squads: [squad] },
		})
		CHAT.handleEvent(state, { type: 'PLAYER_JOINED_SQUAD', id: 2, time: 2, matchId: 1, player: 'eos-2', uniqueId: 10 })
		CHAT.handleEvent(state, { type: 'TEAMS_POLLED_UPDATE', id: 3, time: 3, matchId: 1 })
		CHAT.handleEvent(state, {
			type: 'PLAYER_DIED',
			id: 4,
			time: 4,
			matchId: 1,
			victim: 'eos-1',
			attacker: 'eos-2',
			damage: 100,
			deathVariant: 'killed',
			damageSource: 'BP_M4',
			variant: 'normal',
		})
		CHAT.handleEvent(state, {
			type: 'PLAYER_WOUNDED',
			id: 5,
			time: 5,
			matchId: 1,
			victim: 'eos-2',
			attacker: 'eos-1',
			damage: 50,
			damageSource: null,
			variant: 'teamkill',
		})
		CHAT.handleEvent(state, warnAppEvent(['eos-1', 'eos-2']))
		CHAT.handleEvent(state, warnServerEvent('eos-1', 'stop', 6, { type: 'event', id: 'app-1' }))
		return state.eventBuffer
	}

	it('round-trips an enriched buffer unchanged', () => {
		const buffer = enrichedBuffer()
		expect(CHAT.Wire.decode(CHAT.Wire.encode(buffer))).toEqual(buffer)
	})

	it('collapses repeated players and squads and restores them as one object', () => {
		const buffer = enrichedBuffer()
		const batch = CHAT.Wire.encode(buffer)
		// ten embedded players across the buffer, and three objects: identity is what dedupes, so bob costs a second
		// entry from the moment joining a squad copies him
		expect(batch.players).toHaveLength(3)
		expect(batch.squads).toHaveLength(1)

		const decoded = CHAT.Wire.decode(batch)
		const died = decoded.find((e) => e.type === 'PLAYER_DIED')!
		const wounded = decoded.find((e) => e.type === 'PLAYER_WOUNDED')!
		expect(died.victim).toBe(wounded.attacker)
		expect(died.attacker).toBe(wounded.victim)
	})

	it('leaves an event with nothing to hoist untouched', () => {
		const buffer = enrichedBuffer()
		const polled = buffer.find((e) => e.type === 'TEAMS_POLLED_UPDATE')!
		expect(CHAT.Wire.encode(buffer).events).toContain(polled)
	})
})

describe('copy-on-write batches', () => {
	function seededState(players: SM.Player[]): CHAT.ChatState {
		const state = CHAT.getInitialChatState()
		const teams = SM.toLiveTeams({ players, squads: [makeSquad(1, 1, 'a', 10)] })
		state.interpolatedState.players = teams.players
		state.interpolatedState.squads = teams.squads
		for (const player of players) CHAT.InterpolableState.recordRecentPlayer(state.interpolatedState, player)
		return state
	}

	// the way the client applies a batch: a fresh copy-on-write state, then every event in it
	function applyBatch(state: CHAT.ChatState, events: CHAT.Event[]) {
		const before = state.interpolatedState
		state.interpolatedState = CHAT.InterpolableState.beginBatch(before)
		for (const event of events) CHAT.handleEvent(state, event)
		return before
	}

	function chat(player: SM.PlayerId, id: number): SE.ChatMessage {
		return { type: 'CHAT_MESSAGE', id, time: 100 + id, matchId: 1, player, message: 'hi', channel: { type: 'ChatAll' } }
	}
	function died(victim: SM.PlayerId, attacker: SM.PlayerId, id: number): SE.PlayerDied {
		return {
			type: 'PLAYER_DIED',
			id,
			time: 100 + id,
			matchId: 1,
			victim,
			attacker,
			damage: 100,
			damageSource: 'rifle',
			deathVariant: 'killed',
			variant: 'normal',
		}
	}
	function changedTeam(player: SM.PlayerId, id: number): SE.PlayerChangedTeam {
		return { type: 'PLAYER_CHANGED_TEAM', id, time: 100 + id, matchId: 1, player, newTeamId: 2 }
	}

	it('keeps every collection when a batch writes none of them', () => {
		const state = seededState([makePlayer('a'), makePlayer('b')])
		const before = applyBatch(state, [chat('a', 1), chat('b', 2)])
		const after = state.interpolatedState

		expect(after).not.toBe(before)
		expect(after.players).toBe(before.players)
		expect(after.squads).toBe(before.squads)
		expect(after.recentPlayers).toBe(before.recentPlayers)
		expect(after.recentSquads).toBe(before.recentSquads)
		expect(after.playerStats).toBe(before.playerStats)
		expect(after.adminCamPlayerIds).toBe(before.adminCamPlayerIds)
	})

	it('copies only the collections a batch writes, and leaves the previous state as it was', () => {
		const state = seededState([makePlayer('a'), makePlayer('b')])
		const before = applyBatch(state, [died('b', 'a', 1), died('a', 'b', 2)])
		const after = state.interpolatedState

		expect(after.playerStats).not.toBe(before.playerStats)
		expect(after.playerStats['a']).toEqual({ kills: 1, wounds: 0, deaths: 1, teamkills: 0 })
		expect(before.playerStats).toEqual({})
		expect(after.players).toBe(before.players)
		expect(after.recentPlayers).toBe(before.recentPlayers)
	})

	it('copies a collection once per batch however often the batch writes it', () => {
		const state = seededState([makePlayer('a'), makePlayer('b')])
		const before = applyBatch(state, [changedTeam('a', 1)])
		const afterFirst = state.interpolatedState.players
		CHAT.handleEvent(state, changedTeam('b', 2))

		expect(state.interpolatedState.players).toBe(afterFirst)
		expect(before.players.get('a')!.teamId).toBe(1)
		expect(before.players.get('b')!.teamId).toBe(1)
		expect(state.interpolatedState.players.get('b')!.teamId).toBe(2)
	})

	it('keeps the roster when a reconcile reports nothing new about a known player', () => {
		const a = makePlayer('a')
		const state = seededState([a])
		const before = applyBatch(state, [{ type: 'PLAYER_RECONCILED', id: 1, time: 101, matchId: 1, player: { ...a } }])

		expect(state.interpolatedState.players).toBe(before.players)
	})
})

describe('live buffer match pruning', () => {
	function connected(player: SM.Player, id: number, matchId: number): SE.PlayerConnected {
		return { type: 'PLAYER_CONNECTED', id, time: 100 + id, matchId, player }
	}
	function died(victim: SM.PlayerId, attacker: SM.PlayerId, id: number, matchId: number): SE.PlayerDied {
		return {
			type: 'PLAYER_DIED',
			id,
			time: 100 + id,
			matchId,
			victim,
			attacker,
			damage: 100,
			damageSource: 'rifle',
			deathVariant: 'killed',
			variant: 'normal',
		}
	}
	function rconConnected(id: number, matchId: number, reconnected: boolean): SE.RconConnected {
		return { type: 'RCON_CONNECTED', id, time: 100 + id, matchId, reconnected }
	}
	function newGame(id: number, matchId: number): SE.NewGame {
		return { type: 'NEW_GAME', id, time: 100 + id, matchId, source: 'server-roll', layerId: 'l1' as L.LayerId }
	}

	function playedMatch() {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, rconConnected(1, 1, false))
		CHAT.handleEvent(state, connected(makePlayer('a', { teamId: 1 }), 2, 1))
		CHAT.handleEvent(state, connected(makePlayer('b', { teamId: 2 }), 3, 1))
		CHAT.handleEvent(state, died('b', 'a', 4, 1))
		return state
	}

	it('drops the previous match at a NEW_GAME, keeping entries of the new match that came before it', () => {
		const state = playedMatch()
		CHAT.handleEvent(state, rconConnected(5, 2, true))
		const epoch = state.bufferEpoch
		CHAT.handleEvent(state, newGame(6, 2))

		expect(state.eventBuffer.map((e) => e.id)).toEqual([5, 6])
		expect(state.bufferEpoch).toBe(epoch + 1)
		expect(CHAT.lastServerEventId(state.eventBuffer)).toBe(6)
	})

	it('scopes the combat tally and the fresh-connection marker to the new match', () => {
		const state = playedMatch()
		expect(state.freshConnectionMatchId).toBe(1)
		expect(state.combatTally).toEqual({
			matchId: 1,
			stats: { team1: { kills: 1, wounds: 0, deaths: 0 }, team2: { kills: 0, wounds: 0, deaths: 1 } },
		})

		CHAT.handleEvent(state, newGame(5, 2))
		expect(state.freshConnectionMatchId).toBeNull()
		expect(state.combatTally).toBeNull()

		CHAT.handleEvent(state, died('a', 'b', 6, 2))
		expect(state.combatTally?.matchId).toBe(2)
		expect(state.combatTally?.stats.team2.kills).toBe(1)
	})

	it('keeps the fresh-connection marker through the NEW_GAME of the match it found', () => {
		const state = CHAT.getInitialChatState()
		CHAT.handleEvent(state, rconConnected(1, 7, false))
		CHAT.handleEvent(state, newGame(2, 7))
		expect(state.freshConnectionMatchId).toBe(7)
	})
})

describe('createBufferFilter', () => {
	function connected(player: SM.Player, id: number): SE.PlayerConnected {
		return { type: 'PLAYER_CONNECTED', id, time: 100 + id, matchId: 1, player }
	}
	const isEven = (e: CHAT.EventEnriched) => typeof e.id === 'number' && e.id % 2 === 0

	it('scans only what was appended, and keeps its result while nothing new is kept', () => {
		const state = CHAT.getInitialChatState()
		const filter = CHAT.createBufferFilter()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, connected(makePlayer('b'), 2))
		const first = filter(state, isEven, [])
		expect(first.map((e) => e.id)).toEqual([2])

		const seen: unknown[] = []
		CHAT.handleEvent(state, connected(makePlayer('c'), 3))
		const second = filter(
			state,
			(e) => {
				seen.push(e.id)
				return isEven(e)
			},
			[],
		)
		expect(seen).toEqual([3])
		expect(second).toBe(first)

		CHAT.handleEvent(state, connected(makePlayer('d'), 4))
		expect(filter(state, isEven, []).map((e) => e.id)).toEqual([2, 4])
	})

	it('rescans when the buffer changes other than by appending, or when its deps change', () => {
		const state = CHAT.getInitialChatState()
		const filter = CHAT.createBufferFilter()
		CHAT.handleEvent(state, connected(makePlayer('a'), 1))
		CHAT.handleEvent(state, connected(makePlayer('b'), 2))
		expect(filter(state, isEven, ['x']).map((e) => e.id)).toEqual([2])

		expect(filter(state, () => true, ['y']).map((e) => e.id)).toEqual([1, 2])

		state.eventBuffer.shift()
		state.bufferEpoch++
		expect(filter(state, () => true, ['y']).map((e) => e.id)).toEqual([2])
	})
})
