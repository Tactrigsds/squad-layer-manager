import * as SB from '@/models/sandbox.models'

import type { Emulator, EmuPlayer } from './index.ts'
import { makePlayer } from './index.ts'
import type { EmuSquad } from './world.ts'

// Runs the verbs defined in @/models/sandbox.models against a live emulator. Everything that drives a sandbox
// world goes through here: the dev repl, `pnpm emuctl`, and the app's sandbox router.

const DEFAULT_VOTE_LAYERS = ['Fallujah_Skirmish_v2', 'Mutaha_Skirmish_v1', 'Chora_Skirmish_v1']
const DEFAULT_VOTE_FACTIONS = ['BAF', 'MEI', 'VDV', 'TLF']

export type SandboxHost = {
	emu: Emulator
	// GUI/CLI-facing name -> player. The world keys players by eos id; a scenario names them.
	players: Map<string, EmuPlayer>
	// the dev host registers new players with its BattleMetrics stub so the app's lookups resolve rather than 404
	onPlayerJoined?: (player: EmuPlayer) => void
	// the emulated admin list, when the host keeps one. Absent means no gating and no editing.
	adminList?: {
		list: SB.EmulatedAdminList
		// the Admins.cfg the app reads, as the host hands it out
		render: () => string
		isAdmin: (name: string) => boolean
		setPlayerGroups: (name: string, groups: string[]) => void
		defineGroup: (group: string, permissions: string[]) => void
		deleteGroup: (group: string) => void
		groupNames: () => string[]
	}
}

export function nextDefaultName(host: SandboxHost): string {
	for (let i = 0; ; i++) {
		const candidate = SB.defaultPlayerName(i)
		if (!host.players.has(candidate)) return candidate
	}
}

// The shape the control window renders. Admin status is derived rather than stored: the checkbox and the group
// picker are two views of the same membership, so there is nothing to keep in sync.
export function describe(host: SandboxHost): SB.SandboxState {
	const adminList = host.adminList
	return {
		code: 'ok' as const,
		groups: adminList ? [...adminList.list.groups.entries()].map(([name, permissions]) => ({ name, permissions: [...permissions] })) : [],
		adminsCfg: adminList?.render() ?? '',
		nextDefaultName: nextDefaultName(host),
		squads: host.emu.world.squads.map((s) => ({
			teamId: s.teamId,
			squadId: s.squadId,
			name: s.name,
			size: host.emu.world.squadMembers(s).length,
		})),
		players: [...host.players.entries()].map(([name, p]) => ({
			name,
			eosId: p.eos,
			steamId: p.steam,
			teamId: p.teamId ?? null,
			squadId: p.squadId ?? null,
			isLeader: p.isLeader,
			partyId: p.partyId,
			groups: [...(adminList?.list.memberships.get(name) ?? [])],
			isAdmin: adminList?.isAdmin(name) ?? false,
		})),
	}
}

// teamId defaults to alternating by join order, which keeps an unscripted roster even
export function joinPlayer(host: SandboxHost, name: string, teamId?: 1 | 2): EmuPlayer {
	if (host.players.has(name)) throw new Error(`${name} is already connected`)
	if (host.players.size >= SB.MAX_PLAYERS) throw new Error(`the server is full (${SB.MAX_PLAYERS} players)`)
	const player = host.emu.world.connectPlayer(
		makePlayer({ name, teamId: teamId ?? (host.players.size % 2 === 0 ? 1 : 2) }, host.emu.world.idSalt),
	)
	host.players.set(name, player)
	host.onPlayerJoined?.(player)
	return player
}

function requireAdminList(host: SandboxHost): NonNullable<SandboxHost['adminList']> {
	if (!host.adminList) throw new Error('this host has no emulated admin list to edit')
	return host.adminList
}

function requirePlayer(host: SandboxHost, name: string): EmuPlayer {
	const player = host.players.get(name)
	if (!player) throw new Error(`no player named '${name}' -- 'players' lists them, 'join ${name}' connects them`)
	return player
}

// A squad is addressed by id or by name, and only among its player's own team: (team, id) is what identifies one,
// and a squad on the other team is not one they could join.
function requireSquad(host: SandboxHost, player: EmuPlayer, ref: string): EmuSquad {
	const teamId = player.teamId
	if (teamId === null) throw new Error(`${player.name} is not on a team yet, so has no squads to join`)
	const onTeam = host.emu.world.squads.filter((s) => s.teamId === teamId)
	const squad = onTeam.find((s) => String(s.squadId) === ref.trim() || s.name === ref.trim())
	if (!squad) {
		const known = onTeam.map((s) => `${s.squadId} '${s.name}'`).join(', ')
		throw new Error(`no squad '${ref}' on team ${teamId}${known ? ` -- there is ${known}` : ' -- it has no squads'}`)
	}
	return squad
}

export async function execute<V extends SB.SandboxVerb>(host: SandboxHost, verb: V, args: unknown): Promise<string> {
	const input = SB.parseVerbArgs(verb, args)
	const world = host.emu.world

	switch (verb) {
		case 'join': {
			const { name } = input as SB.SandboxVerbInput<'join'>
			const player = joinPlayer(host, name)
			return `${name} joined team ${player.teamId} (steam ${player.steam}, eos ${player.eos})`
		}
		case 'leave': {
			const { name } = input as SB.SandboxVerbInput<'leave'>
			world.disconnectPlayer(requirePlayer(host, name))
			host.players.delete(name)
			return `${name} left`
		}
		case 'chat': {
			const { name, message, channel } = input as SB.SandboxVerbInput<'chat'>
			const player = requirePlayer(host, name)
			if (channel === 'ChatAdmin' && host.adminList && !host.adminList.isAdmin(name)) {
				throw new Error(`${name} is not an admin, so cannot speak in admin chat`)
			}
			world.chat(player, channel, message)
			return `[${channel}] ${name}: ${message}`
		}
		case 'admchat': {
			const { name, message } = input as SB.SandboxVerbInput<'admchat'>
			const player = requirePlayer(host, name)
			// a real server does not show admin chat to non-admins, let alone let them speak in it
			if (host.adminList && !host.adminList.isAdmin(name)) {
				throw new Error(`${name} is not an admin, so cannot speak in admin chat`)
			}
			world.chat(player, 'ChatAdmin', message)
			return `[ChatAdmin] ${name}: ${message}`
		}
		case 'bulk-join': {
			const { count } = input as SB.SandboxVerbInput<'bulk-join'>
			const room = SB.MAX_PLAYERS - host.players.size
			if (room <= 0) throw new Error(`the server is full (${SB.MAX_PLAYERS} players)`)
			const names: string[] = []
			// clamp rather than throw partway: joining some and then failing would leave the world changed by a
			// command that reported an error
			for (let i = 0; i < Math.min(count, room); i++) names.push(joinPlayer(host, nextDefaultName(host)).name)
			const short = count > room ? ` (${count - room} refused: server full)` : ''
			return `${names.length} joined${short}: ${names.join(', ')}`
		}
		case 'set-tag': {
			const { name, tag } = input as SB.SandboxVerbInput<'set-tag'>
			requirePlayer(host, name).tag = tag
			return tag ? `${name} now wears ${tag}` : `${name} no longer wears a tag`
		}
		case 'set-player-groups': {
			const { name, groups } = input as SB.SandboxVerbInput<'set-player-groups'>
			requirePlayer(host, name)
			const list = requireAdminList(host)
			const unknown = groups.filter((g) => !list.groupNames().includes(g))
			if (unknown.length > 0) throw new Error(`no such group: ${unknown.join(', ')}`)
			list.setPlayerGroups(name, groups)
			return groups.length > 0 ? `${name} is now in ${groups.join(', ')}` : `${name} is no longer in the admin list`
		}
		case 'define-group': {
			const { group, permissions } = input as SB.SandboxVerbInput<'define-group'>
			requireAdminList(host).defineGroup(group, permissions)
			return `group ${group} grants ${permissions.length > 0 ? permissions.join(', ') : 'nothing'}`
		}
		case 'delete-group': {
			const { group } = input as SB.SandboxVerbInput<'delete-group'>
			const list = requireAdminList(host)
			if (!list.groupNames().includes(group)) throw new Error(`no such group: ${group}`)
			list.deleteGroup(group)
			return `group ${group} removed`
		}
		case 'players': {
			const list = world.playerList()
			if (list.length === 0) return '(nobody connected)'
			return list.map((p) => `  ${p.name}\tteam ${p.teamId ?? '-'}\tsquad ${p.squadId ?? '-'}`).join('\n')
		}
		case 'squad': {
			const { name, squadName } = input as SB.SandboxVerbInput<'squad'>
			const squad = world.createSquad(requirePlayer(host, name), squadName)
			return `${name} created squad ${squad.squadId} '${squadName}' on team ${squad.teamId}`
		}
		case 'squads': {
			const squads = world.squads
			if (squads.length === 0) return '(no squads)'
			return squads
				.map(
					(s) =>
						`  team ${s.teamId}\t${s.squadId}\t${s.name}\t${world
							.squadMembers(s)
							.map((p) => p.name)
							.join(', ')}`,
				)
				.join('\n')
		}
		case 'join-squad': {
			const { name, squad } = input as SB.SandboxVerbInput<'join-squad'>
			const player = requirePlayer(host, name)
			const target = requireSquad(host, player, squad)
			world.joinSquad(player, target)
			return `${name} joined squad ${target.squadId} '${target.name}' on team ${target.teamId}`
		}
		case 'leave-squad': {
			const { name } = input as SB.SandboxVerbInput<'leave-squad'>
			const player = requirePlayer(host, name)
			if (player.squadId === null) throw new Error(`${name} is not in a squad`)
			world.leaveSquad(player)
			return `${name} left their squad`
		}
		case 'set-team': {
			const { name, teamId } = input as SB.SandboxVerbInput<'set-team'>
			const player = requirePlayer(host, name)
			if (player.teamId === teamId) return `${name} is already on team ${teamId}`
			world.setTeam(player, teamId)
			return `${name} moved to team ${teamId}`
		}
		case 'cam': {
			const { name, off } = input as SB.SandboxVerbInput<'cam'>
			const player = requirePlayer(host, name)
			if (off) {
				world.unpossessAdminCam(player)
				return `${name} left admin camera`
			}
			world.possessAdminCam(player)
			return `${name} entered admin camera`
		}
		case 'party': {
			const { name, partyId } = input as SB.SandboxVerbInput<'party'>
			requirePlayer(host, name).partyId = partyId
			return partyId ? `${name} is now in party ${partyId}` : `${name} left their party`
		}
		case 'vehicle': {
			const { name, vehicle } = input as SB.SandboxVerbInput<'vehicle'>
			requirePlayer(host, name).vehicle = vehicle
			return vehicle ? `${name} is now in ${vehicle}` : `${name} is now on foot`
		}
		case 'kill': {
			const { victim, attacker } = input as SB.SandboxVerbInput<'kill'>
			world.killPlayer(requirePlayer(host, victim), attacker ? requirePlayer(host, attacker) : null)
			return attacker ? `${attacker} killed ${victim}` : `a bot killed ${victim}`
		}
		case 'bleed-out': {
			const { victim, attacker, unnamed } = input as SB.SandboxVerbInput<'bleed-out'>
			world.bleedOutPlayer(requirePlayer(host, victim), requirePlayer(host, attacker), undefined, unnamed)
			return `${victim} died after being wounded by ${attacker}`
		}
		case 'revive': {
			const { revived, attacker, reviver } = input as SB.SandboxVerbInput<'revive'>
			const revivedPlayer = requirePlayer(host, revived)
			world.woundPlayer(revivedPlayer, requirePlayer(host, attacker))
			world.revivePlayer(revivedPlayer, requirePlayer(host, reviver))
			return `${reviver} revived ${revived} after ${attacker} wounded them`
		}
		case 'destroy-vehicle': {
			const { attacker, blueprint, crew } = input as SB.SandboxVerbInput<'destroy-vehicle'>
			world.destroyVehicle(
				requirePlayer(host, attacker),
				blueprint,
				crew.map((name) => requirePlayer(host, name)),
			)
			return `${attacker} destroyed ${blueprint}${crew.length > 0 ? ` with ${crew.join(', ')} aboard` : ''}`
		}
		case 'board': {
			const { name, blueprint, seat } = input as SB.SandboxVerbInput<'board'>
			world.board(requirePlayer(host, name), blueprint, seat)
			return `${name} is in seat ${seat} of ${blueprint}`
		}
		case 'get-out': {
			const { name } = input as SB.SandboxVerbInput<'get-out'>
			return world.getOut(requirePlayer(host, name)) ? `${name} got out` : `${name} is not in a vehicle`
		}
		case 'damage-vehicle': {
			const { attacker, blueprint, damage } = input as SB.SandboxVerbInput<'damage-vehicle'>
			const health = world.damageVehicle(requirePlayer(host, attacker), blueprint, damage)
			return health > 0
				? `${attacker} hit ${blueprint} for ${damage}, leaving it at ${health}`
				: `${attacker} destroyed ${blueprint} with a hit for ${damage}`
		}
		case 'destroy-deployable': {
			const { attacker, blueprint } = input as SB.SandboxVerbInput<'destroy-deployable'>
			world.destroyDeployable(requirePlayer(host, attacker), blueprint)
			return `${attacker} destroyed ${blueprint}`
		}
		case 'damage-radio': {
			const { attacker, blueprint, hits } = input as SB.SandboxVerbInput<'damage-radio'>
			world.damageRadio(requirePlayer(host, attacker), blueprint, hits)
			return `${attacker} hit ${blueprint} ${hits} time(s), then took it down to minimum health`
		}
		case 'capture-flag': {
			const { teamId, flagName } = input as SB.SandboxVerbInput<'capture-flag'>
			world.captureFlag(teamId, flagName)
			return `team ${teamId} captured ${flagName}`
		}
		case 'neutralize-flag': {
			const { teamId, flagName } = input as SB.SandboxVerbInput<'neutralize-flag'>
			world.neutralizeFlag(teamId, flagName)
			return `team ${teamId} neutralized ${flagName}`
		}
		case 'gain-tickets': {
			const { teamId, tickets } = input as SB.SandboxVerbInput<'gain-tickets'>
			world.tickets[teamId - 1] += tickets
			return `team ${teamId} gained ${tickets} tickets`
		}
		case 'lose-tickets': {
			const { teamId, tickets } = input as SB.SandboxVerbInput<'lose-tickets'>
			world.tickets[teamId - 1] = Math.max(0, world.tickets[teamId - 1] - tickets)
			return `team ${teamId} lost ${tickets} tickets`
		}
		case 'place-radio': {
			const { teamId } = input as SB.SandboxVerbInput<'place-radio'>
			world.placeRadio(teamId)
			return `team ${teamId} placed a FOB radio`
		}
		case 'end': {
			const { winnerTeamId } = input as SB.SandboxVerbInput<'end'>
			host.emu.endMatchAndRoll(winnerTeamId ? { winnerTeamId } : undefined)
			return winnerTeamId ? `match ended, team ${winnerTeamId} won` : 'match ended'
		}
		case 'queue': {
			const { count } = input as SB.SandboxVerbInput<'queue'>
			world.publicQueue = count
			return `public queue is now ${count}`
		}
		case 'vote': {
			const { kind, choices } = input as SB.SandboxVerbInput<'vote'>
			const resolved = choices.length > 0 ? choices : kind === 'layer' ? DEFAULT_VOTE_LAYERS : DEFAULT_VOTE_FACTIONS
			world.startIngameVote(kind, resolved)
			return `${kind} vote opened between ${resolved.join(', ')}`
		}
		case 'rcon': {
			const { command } = input as SB.SandboxVerbInput<'rcon'>
			return world.handleCommand(command)
		}
		case 'cycle': {
			await host.emu.cycleRcon()
			return 'rcon cycled'
		}
		case 'rotate': {
			host.emu.rotateLog()
			return 'log rotated'
		}
		default: {
			const _exhaustive: never = verb
			throw new Error(`unknown sandbox verb '${verb as string}'`)
		}
	}
}

// The command-line front end: positional tokens, dispatched by name.
export async function executeTokens(host: SandboxHost, tokens: string[]): Promise<string> {
	const [name, ...rest] = tokens
	if (!name) return ''
	if (name === 'help') return SB.usageLines().join('\n')
	if (!(name in SB.SANDBOX_VERBS)) throw new Error(`unknown command '${name}' -- try 'help'`)
	const verb = name as SB.SandboxVerb
	return await execute(host, verb, SB.SANDBOX_VERBS[verb].tokens(rest))
}
