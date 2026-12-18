import { describe, expect, test } from 'vitest'

import * as AINC from './admin-incidents.models'
import type * as AppEvents from './app-events.models'

const GREY: AppEvents.Actor = { type: 'slm-user', userId: 1n }
const SAM: AppEvents.Actor = { type: 'ingame-user', playerId: 'sam-eos' }
const MINUTE = 60_000

let nextId = 0
function warn(fields: Partial<AppEvents.PlayerWarned> & { time: number }): AppEvents.PlayerWarned {
	return {
		id: `e${nextId++}`,
		type: 'SLM_PLAYER_WARNED',
		actor: GREY,
		serverId: 'main',
		matchId: 1,
		causeId: null,
		instanceId: null,
		message: 'text',
		targets: ['fenwick'],
		scope: { type: 'players' },
		counted: true,
		...fields,
	}
}

const NONE = new Set<string>()

// folds events into incidents the way the rebuild does
function fold(events: AppEvents.AppEvent[], uncountedReasons: ReadonlySet<string> = NONE): AINC.NewIncident[] {
	const open = new Map<string, AINC.NewIncident>()
	const done: AINC.NewIncident[] = []
	for (const c of events.flatMap((e) => AINC.contributions(e, uncountedReasons))) {
		const key = `${c.playerId} ${c.kind}`
		const current = open.get(key)
		if (current && AINC.joins(current, c)) {
			open.set(key, AINC.join(current, c))
			continue
		}
		if (current) done.push(current)
		open.set(key, AINC.start(c))
	}
	return [...done, ...open.values()].sort((a, b) => a.startTime - b.startTime)
}

describe('incident grouping', () => {
	test('two admins warning with one shorthand in quick succession are one incident', () => {
		const [incident, ...rest] = fold([
			warn({ time: 0, reasonLabel: 'teamkilling' }),
			warn({ time: 30_000, reasonLabel: 'teamkilling', actor: SAM }),
			warn({ time: 90_000, reasonLabel: 'teamkilling' }),
		])
		expect(rest).toEqual([])
		expect(incident).toMatchObject({ kind: 'warn', actionCount: 3, reasons: { teamkilling: 3 } })
		expect(incident.actorUserIds).toEqual(['1'])
		expect(incident.actorPlayerIds).toEqual(['sam-eos'])
	})

	test('different shorthands in one burst share the incident, each counted', () => {
		const [incident] = fold([warn({ time: 0, reasonLabel: 'teamkilling' }), warn({ time: MINUTE, reasonLabel: 'griefing' })])
		expect(incident.reasons).toEqual({ teamkilling: 1, griefing: 1 })
	})

	test('the window is chained from the latest warn, and a new match starts over', () => {
		const incidents = fold([
			warn({ time: 0, reasonLabel: 'a' }),
			warn({ time: 2 * MINUTE, reasonLabel: 'a' }),
			warn({ time: 4 * MINUTE, reasonLabel: 'a' }),
			warn({ time: 7 * MINUTE, reasonLabel: 'a' }),
			warn({ time: 7.5 * MINUTE, reasonLabel: 'a', matchId: 2 }),
		])
		expect(incidents.map((i) => i.actionCount)).toEqual([3, 1, 1])
	})

	test('freeform warns are never grouped', () => {
		const incidents = fold([warn({ time: 0 }), warn({ time: 1000 })])
		expect(incidents.map((i) => [i.kind, i.actionCount])).toEqual([
			['message', 1],
			['message', 1],
		])
	})

	test('a squad warn is a warn for the leader and a squad-warn for the members', () => {
		const contributions = AINC.contributions(
			warn({
				time: 0,
				reasonLabel: 'squad name',
				targets: ['lead', 'member'],
				scope: { type: 'squad', teamId: 1, squadId: 2, squadName: 'ARMOR', leaderId: 'lead' },
			}),
			NONE,
		)
		expect(contributions.map((c) => [c.playerId, c.kind])).toEqual([
			['lead', 'warn'],
			['member', 'squad-warn'],
		])
	})

	test('warns to admins and old warns to several players without a shorthand count for nobody', () => {
		expect(AINC.contributions(warn({ time: 0, reasonLabel: 'x', scope: { type: 'admins' } }), NONE)).toEqual([])
		expect(AINC.contributions(warn({ time: 0, targets: ['a', 'b'], scope: undefined }), NONE)).toEqual([])
	})

	test('an old warn to several players with a shorthand reads as a squad warn', () => {
		const kinds = AINC.contributions(warn({ time: 0, reasonLabel: 'x', targets: ['a', 'b'], scope: undefined }), NONE).map((c) => c.kind)
		expect(kinds).toEqual(['squad-warn', 'squad-warn'])
	})
})

describe('counting', () => {
	test("a plugin's action makes an incident, which counts only when the plugin flagged it counted", () => {
		const plugin: AppEvents.Actor = { type: 'plugin', pluginId: 'afk-kicker' }
		const [uncounted, counted] = fold([
			warn({ time: 0, reasonLabel: 'afk', actor: plugin, counted: false }),
			warn({ time: 3 * MINUTE, reasonLabel: 'afk', actor: plugin }),
		])
		expect(uncounted).toMatchObject({ counted: false, actorPluginIds: ['afk-kicker'] })
		expect(AINC.isCounted(uncounted)).toBe(false)
		expect(AINC.isCounted(counted)).toBe(true)
	})

	test('an action with a shorthand that does not count is uncounted, and does not join a counted burst', () => {
		const incidents = fold([warn({ time: 0, reasonLabel: 'teamkilling' }), warn({ time: 30_000, reasonLabel: 'afk' })], new Set(['afk']))
		expect(incidents.map((i) => [i.counted, i.reasons])).toEqual([
			[true, { teamkilling: 1 }],
			[false, { afk: 1 }],
		])
	})
})
