// @vitest-environment happy-dom

// The feed's rows are one set of inert templates rendered three ways: serialized on the server, walked to dom on
// the client, and mounted as react children by the short per-player and per-squad feeds. Nothing enforces that but
// this: the dom walker covers only the props the templates use and throws on anything else, and neither renderer
// exercises the app-event branches on any path a type check reaches.
//
// So: every app event type, through both non-react renderers.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { APP_EVENT_TYPE, type AppEventType } from '$root/drizzle/enums'
import type * as AppEvents from '@/models/app-events.models'
import type * as CHAT from '@/models/chat.models'
import type * as SM from '@/models/squad.models'

import type * as RC from './render-context'
import { Row } from './rows'
import { renderStatic } from './static-render'

const MATCH_ID = 1

const player = (eos: string, username: string): SM.Player => ({
	ids: { eos, username, steam: '76561198000000000' },
	teamId: 1 as SM.TeamId,
	squadId: 1,
	isLeader: false,
	isAdmin: false,
	role: '',
})

const CTX: RC.RenderCtx = {
	scopeId: 'test',
	stores: {} as never,
	outletKey: 'default',
	zIndexBase: 0,
	displayTeamsNormalized: true,
	showTeamlessChat: true,
	placeholderUndrawn: true,
	matchById: () => undefined,
	latestMatch: undefined,
	currentMatch: undefined,
	groupColor: () => null,
	userLabel: () => 'Some Admin',
	pluginName: () => 'Some Plugin',
}

// the payload each type needs beyond the envelope, kept to the fields its template actually reads
const FILTER_NODE_PROBLEM = {
	type: 'unmapped-column',
	ownerFilterId: 'f1',
	part: 'filter',
	path: [],
	msg: { $msg: 'string', original: 'The column {column} is not in the layer data', args: { column: 'Biome' } },
}

const PAYLOADS: Partial<Record<AppEventType, Record<string, unknown>>> = {
	SLM_API_TOKEN_CHANGED: { action: 'access-changed', name: 'deploy script', displayPrefix: 'slm_pat_abcd1234' },
	SLM_OAUTH_GRANT_CHANGED: { action: 'access-changed', clientName: 'Claude Code', displayPrefix: 'slm_oat_abcd1234' },
	SLM_PLAYER_WARNED: { message: 'stop that', targets: ['eos1'] },
	SLM_SQUAD_DISBANDED: { teamId: 1, squadId: 1, squadName: 'Squad 1', members: ['eos1'] },
	SLM_PLAYER_REMOVED_FROM_SQUAD: { targets: ['eos1'] },
	SLM_TEAM_CHANGE_FORCED: { targets: ['eos1'] },
	SLM_PLAYER_KILLED: { targets: ['eos1'] },
	SLM_SQUAD_RENAMED: { teamId: 1, squadId: 1, squadName: 'Squad 1' },
	SLM_COMMANDER_DEMOTED: { target: 'eos1' },
	SLM_FOG_OF_WAR_TOGGLED: { enabled: true },
	SLM_RCON_COMMAND_RUN: { command: 'AdminListDisconnectedPlayers' },
	SLM_MATCH_ENDED: {},
	SLM_VOTE_STARTED: { vote: { kind: 'simple', voteId: 'v', choices: ['yes', 'no'] }, choiceCount: 2 },
	SLM_VOTE_ENDED: {
		vote: {
			kind: 'layer',
			winnerLayerId: 'GD-RAAS-V1:USA-CA:RGF-CA',
			tally: [{ layerId: 'GD-RAAS-V1:USA-CA:RGF-CA', votes: 2 }],
		},
		reason: 'vote-timeout',
		totalVotes: 2,
	},
	SLM_VOTE_ABORTED: { vote: { kind: 'layer' } },
	// a real net change, so the expandable per-change lines render rather than the bare summary
	SLM_QUEUE_UPDATED: {
		trigger: 'user-edit',
		ops: [],
		prevList: [],
		list: [{ type: 'single-list-item', itemId: 'i1', layerId: 'GD-RAAS-V1:USA-CA:RGF-CA', source: { type: 'manual', userId: 1n } }],
		save: { force: true, overrodeEditors: [2n] },
	},
	SLM_SETTINGS_UPDATED: { changes: [] },
	SLM_SERVER_REGISTRY_CHANGED: { action: 'added', serverId: 's1' },
	SLM_FILTER_CHANGED: { action: 'created', filterId: 'f1', filterName: 'f' },
	SLM_FILTER_BROKEN: { filterId: 'f1', filterName: 'f', errors: [FILTER_NODE_PROBLEM] },
	SLM_FILTER_CONTRIBUTOR_CHANGED: { action: 'added', filterId: 'f1', filterName: 'f' },
	SLM_USER_ACCOUNT_CHANGED: { action: 'created', targetUserId: 1n },
	SLM_PLAYER_FLAGS_UPDATED: { playerId: 'eos1', added: [], removed: [] },
	SLM_PLAYER_NOTE_ADDED: { playerId: 'eos1', note: 'mic spam' },
	SLM_APP_STARTED: {},
	SLM_APP_RESTARTED: {},
	SLM_ANNOUNCEMENT_SENT: { message: 'restarting soon', expiresAt: 0 },
	SLM_PERMISSION_DENIED: { procedure: 'squadServer.endMatch', failures: ['squad-server:end-match'] },
	SLM_BACKUP_CREATED: { filename: 'b.db', sizeBytes: 1 },
	SLM_MAP_SET: { layerId: 'GD-RAAS-V1:USA-CA:RGF-CA', reason: 'override', overrode: { type: 'rcon' } },
	SLM_PLUGIN_EVENT: { pluginId: 'p', name: 'thing', message: 'a thing happened', payload: {} },
	SLM_PLUGIN_DATA_PURGED: { pluginId: 'p', tables: [] },
	SLM_PLUGIN_SETTINGS_UPDATED: { pluginId: 'p', changes: [{ path: 'config.enabledServers', from: [], to: ['s'] }] },
	SLM_SCHEDULED_JOB_SUCCESS: { pluginId: 'p', jobId: 'j', key: '@0', scheduledFor: 0, manual: true, attempt: 1 },
	SLM_SCHEDULED_JOB_FAILED: { pluginId: 'p', jobId: 'j', key: '@0', scheduledFor: 0, manual: false, attempt: 3, error: 'boom' },
	SLM_SCHEDULED_JOB_CANCELLED: { pluginId: 'p', jobId: 'j', key: '@0', scheduledFor: 0, manual: false, attempt: 1 },
	// more targets than the inline limit, so the collapsed <details> branch renders instead
	SLM_PLAYER_KICKED: { targets: ['eos1', 'eos2', 'eos3', 'eos4', 'eos5'] },
	SLM_TIMEOUT_CANCELLED: { target: 'eos1' },
	SLM_BROADCAST_SENT: { message: 'hello' },
	SLM_MATCH_LAYERS_RECONCILED: { layerDataHash: 'h', matchesUpdated: 0, resolved: [], unresolvedRemaining: 0 },
	SLM_TEAMSWAPS_UPDATED: {
		trigger: 'saved',
		prevSwaps: new Map(),
		swaps: new Map([['eos1', { toTeam: 'A', source: { discordId: 2n, origin: 'gui' } }]]),
	},
	SLM_SWITCH_REQUESTS_FULFILLED: { targets: ['eos1'] },
	SLM_LAYER_REQUEST_ADDED: { itemId: 'i', description: 'd' },
	SLM_LAYER_REQUEST_REMOVED: { itemIds: ['i'], descriptions: ['d'] },
	SLM_LAYER_REQUEST_CONSUMED: { itemIds: ['i'], descriptions: ['d'], layerId: 'GD-RAAS-V1:USA-CA:RGF-CA' },
	SLM_LAYER_GENERATED_WITHOUT_FILTERS: {
		layerIds: ['GD-RAAS-V1:USA-CA:RGF-CA'],
		vote: false,
		queueItemId: 'q',
		skipped: [{ constraintId: 'pool', constraintType: 'filter-entity', filterId: 'f1', filterName: 'f', errors: [FILTER_NODE_PROBLEM] }],
	},
	SLM_LAYER_GENERATOR_FAILED: { pluginId: 'p', reason: 'timeout', queueItemId: 'q' },
}

function entry(type: AppEventType): CHAT.EventEnriched {
	const appEvent = {
		id: 'ae1',
		type,
		time: 1_700_000_000_000,
		actor: { type: 'slm-user', userId: 1n },
		serverId: 's1',
		matchId: MATCH_ID,
		causeId: null,
		instanceId: null,
		...PAYLOADS[type],
	} as unknown as AppEvents.AppEvent
	return {
		type: 'APP_EVENT',
		id: 'ae1',
		time: appEvent.time,
		matchId: MATCH_ID,
		appEvent,
		targetPlayers: [player('eos1', 'Target'), player('eos2', 'Other')],
		warnSummary: { type: 'players' },
		collapsed: [],
		targetSquadIds: [],
	}
}

describe('app event rows render on every path', () => {
	// every type, so a new one cannot be added without a template that both renderers accept
	it.each(APP_EVENT_TYPE.options)('%s', (type) => {
		const event = entry(type)
		expect(() => renderToStaticMarkup(createElement(Row, { ctx: CTX, event }))).not.toThrow()
		expect(() => renderStatic(createElement(Row, { ctx: CTX, event }))).not.toThrow()
	})
})

describe('a kick with a timeout renders as a timeout', () => {
	const event = entry('SLM_PLAYER_KICKED')
	const kick = (event as Extract<CHAT.EventEnriched, { type: 'APP_EVENT' }>).appEvent as AppEvents.PlayerKicked
	const timedOut = {
		...event,
		appEvent: { ...kick, targets: ['eos1'], timeout: { timeoutId: 't', durationMs: 60_000, expiresAt: 0 } },
	} as CHAT.EventEnriched

	it('names the duration', () => {
		const html = renderToStaticMarkup(createElement(Row, { ctx: CTX, event: timedOut }))
		expect(html).toContain('timed out')
		expect(() => renderStatic(createElement(Row, { ctx: CTX, event: timedOut }))).not.toThrow()
	})
})

describe('a destroyed vehicle folds a large crew away', () => {
	const destroyed = (crewSize: number) =>
		({
			type: 'VEHICLE_DESTROYED',
			id: 'se1',
			time: 1_700_000_000_000,
			matchId: MATCH_ID,
			vehicle: { className: 'BP_BTR80_Militia', instanceId: '1', targetType: null },
			teamId: null,
			cause: 'weapon',
			damageType: null,
			weapon: null,
			variant: 'normal',
			attacker: player('eos0', 'Attacker'),
			crew: Array.from({ length: crewSize }, (_, i) => player(`eos${i + 1}`, `Crew${i + 1}`)),
		}) as unknown as CHAT.EventEnriched

	it('names a small crew inline', () => {
		const html = renderToStaticMarkup(createElement(Row, { ctx: CTX, event: destroyed(2) }))
		expect(html).not.toContain('<details')
		expect(html).toContain('crew: ')
		expect(() => renderStatic(createElement(Row, { ctx: CTX, event: destroyed(2) }))).not.toThrow()
	})

	it('counts a large crew and lists it on expand', () => {
		const html = renderToStaticMarkup(createElement(Row, { ctx: CTX, event: destroyed(15) }))
		expect(html).toContain('<details')
		expect(html).toContain('crew of 15')
		expect(html).toContain('Crew15')
		expect(() => renderStatic(createElement(Row, { ctx: CTX, event: destroyed(15) }))).not.toThrow()
	})
})

describe('bursts render on every path', () => {
	const attacker = player('eos0', 'Attacker')
	const envelope = (id: number) => ({ id, time: 1_700_000_000_000 + id, matchId: MATCH_ID })
	const target = { className: 'BP_BTR80_Militia', instanceId: 1, targetType: null }
	const member: Record<CHAT.BurstKind, (id: number) => object> = {
		PLAYER_WARNED: (id) => ({ type: 'PLAYER_WARNED', ...envelope(id), reason: 'stop', player: player(`eos${id}`, `Warned${id}`) }),
		PLAYER_WOUNDED: (id) => ({
			type: 'PLAYER_WOUNDED',
			...envelope(id),
			damage: 100,
			damageSource: 'BP_Mortar',
			variant: 'normal',
			victim: player(`eos${id}`, `Victim${id}`),
			attacker,
		}),
		PLAYER_DIED: (id) => ({
			type: 'PLAYER_DIED',
			...envelope(id),
			damage: 100,
			deathVariant: 'killed',
			damageSource: 'BP_Mortar',
			variant: 'teamkill',
			victim: player(`eos${id}`, `Victim${id}`),
			attacker,
		}),
		VEHICLE_DAMAGED: (id) => ({
			type: 'VEHICLE_DAMAGED',
			...envelope(id),
			vehicle: target,
			teamId: null,
			damage: 40.4,
			damageType: null,
			weapon: 'BP_RPG7',
			variant: 'normal',
			attacker,
		}),
		VEHICLE_DESTROYED: (id) => ({
			type: 'VEHICLE_DESTROYED',
			...envelope(id),
			vehicle: { ...target, instanceId: id },
			teamId: null,
			cause: 'weapon',
			damageType: null,
			weapon: 'BP_RPG7',
			variant: 'normal',
			crew: [],
			attacker,
		}),
		DEPLOYABLE_DESTROYED: (id) => ({
			type: 'DEPLOYABLE_DESTROYED',
			...envelope(id),
			deployable: { className: 'BP_Ammocrate_PLA', instanceId: id, targetType: 'AMMO_CRATE' },
			teamId: null,
			cause: 'weapon',
			damageType: null,
			weapon: null,
			variant: 'normal',
			attacker,
		}),
		FOB_RADIO_DAMAGED: (id) => ({
			type: 'FOB_RADIO_DAMAGED',
			...envelope(id),
			radio: { className: 'BP_FOBRadio_PLA', instanceId: 1, targetType: 'RADIO' },
			teamId: null,
			damageType: null,
			weapon: 'BP_RPG7',
			variant: 'normal',
			damage: 40.4,
			health: 250,
			bottomedOut: false,
			attacker,
		}),
	}

	it.each(Object.keys(member) as CHAT.BurstKind[])('%s', (kind) => {
		// past the inline limit, so a warn burst renders its collapsed <details> too
		const events = [1, 2, 3, 4, 5].map(member[kind])
		const event = { type: 'BURST', ...envelope(1), kind, events } as unknown as CHAT.EventEnriched
		const html = renderToStaticMarkup(createElement(Row, { ctx: CTX, event }))
		expect(html).toContain('<details')
		expect(html).toContain('5')
		expect(() => renderStatic(createElement(Row, { ctx: CTX, event }))).not.toThrow()
	})
})

describe('vehicle changes render on every path', () => {
	const seat = (n: number) => ({ className: 'BP_BTR80_Militia', instanceId: 1, targetType: null, seat: n, pawn: 'BP_BTR80_Militia' })
	const change = (from: number | null, to: number | null) =>
		({
			type: 'PLAYER_VEHICLE_CHANGED',
			id: 1,
			time: 1_700_000_000_000,
			matchId: MATCH_ID,
			player: player('eos1', 'Driver'),
			from: from === null ? null : seat(from),
			to: to === null ? null : seat(to),
		}) as unknown as CHAT.EventEnriched

	it.each([
		['an enter', null, 0, /got into .* seat 0/],
		['a move', 0, 2, /moved to seat 2 of /],
		['an exit', 1, null, /got out of /],
	] as const)('%s', (_, from, to, text) => {
		const event = change(from, to)
		const html = renderToStaticMarkup(createElement(Row, { ctx: CTX, event }))
		expect(html.replace(/<[^>]+>/g, '')).toMatch(text)
		expect(() => renderStatic(createElement(Row, { ctx: CTX, event }))).not.toThrow()
	})
})
