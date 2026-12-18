import * as Arr from '@/lib/array-utils'
import * as Obj from '@/lib/object-utils'
import * as Str from '@/lib/string-utils'
import { assertNever } from '@/lib/type-guards'
import * as ZodUtils from '@/lib/zod-utils'
import * as AINC_Msgs from '@/messages/admin-incidents.messages'
import * as AMS_Msgs from '@/messages/admin-message-shorthands.messages'
import * as BB_Msgs from '@/messages/backburner.messages'
import * as CMD_Msgs from '@/messages/command.messages'
import * as MsgFmt from '@/messages/format'
import * as MH_Msgs from '@/messages/match-history.messages'
import * as RBAC_Msgs from '@/messages/rbac.messages'
import * as SS_Msgs from '@/messages/server-state.messages'
import * as SRQ_Msgs from '@/messages/switch-requests.messages'
import * as TSW_Msgs from '@/messages/teamswaps.messages'
import * as USR_Msgs from '@/messages/users.messages'
import * as V_Msgs from '@/messages/vote.messages'
import * as AINC from '@/models/admin-incidents.models'
import * as AMS from '@/models/admin-message-shorthands.models'
import * as BB from '@/models/backburner.models'
import * as BM from '@/models/battlemetrics.models'
import * as CHAT from '@/models/chat.models'
import * as CMDH from '@/models/command-help.models'
import * as CMD from '@/models/command.models.ts'
import type * as CS from '@/models/context-shared.models'
import * as F from '@/models/filter.models'
import type * as LL from '@/models/layer-list.models'
import * as L from '@/models/layer.models'
import * as MH from '@/models/match-history.models'
import type * as Msgs from '@/models/messages.models'
import type * as SR from '@/models/squad-rcon.models'
import * as SM from '@/models/squad.models'
import type * as TSW from '@/models/teamswaps.models'
import type * as USR from '@/models/users.models'
import * as V from '@/models/vote.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context.ts'
import * as Env from '@/server/env'
import { initModule } from '@/server/logger'
import * as AdminIncidents from '@/systems/admin-incidents.server'
import * as Battlemetrics from '@/systems/battlemetrics.server'
import * as CommandPrompts from '@/systems/command-prompts.server'
import * as FilterEntity from '@/systems/filter-entity.server'
import * as HistoryResolve from '@/systems/history-resolve.server'
import * as LayerQueue from '@/systems/layer-queue.server'
import * as MatchHistory from '@/systems/match-history.server'
import * as PluginsSys from '@/systems/plugins.server'
import * as Rbac from '@/systems/rbac.server'
import * as Settings from '@/systems/settings.server'
import * as SquadRcon from '@/systems/squad-rcon.server'
import * as SquadServerActions from '@/systems/squad-server-actions.server'
import * as SquadServer from '@/systems/squad-server.server'
import * as SwitchRequests from '@/systems/switch-requests.server'
import * as Teamswaps from '@/systems/teamswaps.server'
import * as Timeouts from '@/systems/timeouts.server'
import * as Users from '@/systems/users.server'
import * as Vote from '@/systems/vote.server'

const module = initModule('commands')
let log!: CS.Logger

const buildEnv = Env.getEnvBuilder({ ...Env.groups.httpServer })
let ENV!: ReturnType<typeof buildEnv>

export function setup() {
	log = module.getLogger()
	ENV = buildEnv()
}

type HandlerResult = { code: string; msg?: string } | undefined

// The codes a command returns when it failed on SLM's side. Every other error code is a caller's mistake, which the
// command has already warned them about.
const FAULT_CODES = new Set([
	'err:invalid-chat-channel',
	'err:rcon-error',
	'err:rcon',
	'err:plugin-failed',
	'err:unexpected',
	'err:bm-request-failed',
])

// A caller's mistake is routine (an unknown command, an argument that resolved to nobody), so it is logged at info.
// Only a fault is logged at error.
export function logResult(msg: SM.RconEvents.ChatMessage, res: HandlerResult) {
	if (!res || res.code === 'ok') return
	const typed = msg.message.trim()
	if (FAULT_CODES.has(res.code)) log.error({ code: res.code }, 'command "%s" failed: %s', typed, res.msg ?? res.code)
	else log.info({ code: res.code }, 'command "%s" rejected: %s', typed, res.msg ?? res.code)
}

// Core commands plus whatever the active plugins contribute. Core first, so a plugin can never shadow one: the
// first trigger match wins, and the settings schema only polices collisions between the configs it stores.
// The conflict set as last logged. Compared rather than accumulated, so a steady state is logged once instead
// of on every chat message, and an admin fixing or reintroducing one is logged again.
let loggedConflicts = ''

// The active plugins' commands with the config each actually runs under, after the trigger namespace has been
// settled against core and against each other. A command whose triggers were all taken is gone from here: it
// cannot be typed, so it must not be listed either.
function pluginCommandListings(): CMDH.PluginCommandListing[] {
	const declared = PluginsSys.commandDeclarations().map(({ id, decl, stored }) => ({
		id,
		decl,
		config: CMD.pluginCommandConfig(decl, stored, Settings.GLOBAL_SETTINGS.defaultPrefix),
		configured: stored !== undefined,
	}))
	const { kept, conflicts } = CMD.resolvePluginCommandTriggers(Settings.GLOBAL_SETTINGS.commands, declared)
	const signature = conflicts
		.map((c) => `${c.commandId} ${c.trigger} ${c.ownedBy}`)
		.toSorted()
		.join('|')
	if (signature !== loggedConflicts) {
		loggedConflicts = signature
		for (const conflict of conflicts) {
			log.warn(
				"plugin command %s cannot use the trigger %s: %s already has it. Retune it under the plugin's commands in settings.",
				conflict.commandId,
				conflict.trigger,
				conflict.ownedBy,
			)
		}
	}
	return kept
}

function allCommandConfigs(): CMD.AnyCommandConfigs {
	const configs: CMD.AnyCommandConfigs = { ...Settings.GLOBAL_SETTINGS.commands }
	for (const { id, config } of pluginCommandListings()) {
		if (configs[id]) continue
		configs[id] = config
	}
	return configs
}

// What every message from a chat sender is handled against, whether it runs a command or answers a prompt.
const DAY_MS = 24 * 60 * 60 * 1000
const STALK_DAYS = 30
const STALK_RECENT = 3

// The names of the player's current BattleMetrics flags. Null when the integration is off or BattleMetrics cannot be
// reached, so the rest of the summary still goes out.
async function stalkFlagNames(ctx: CS.Ctx & CS.AbortSignal, ids: SM.PlayerIds.IdQuery<'eos'>): Promise<string[] | null> {
	if (!Battlemetrics.isEnabled()) return null
	try {
		const [orgFlags, bmData] = await Promise.all([Battlemetrics.getOrgFlags(ctx), Battlemetrics.fetchSinglePlayerBmData(ctx, ids)])
		if (!bmData) return null
		return orgFlags.filter((f) => bmData.flagIds.includes(f.id)).map((f) => f.name)
	} catch (err) {
		log.warn({ err }, 'could not read the flags for a player summary')
		return null
	}
}

type ChatCtx = {
	ctx: C.Db & C.ManagedServer & Partial<USR.Ctx> & SM.Ctx.Player
	msg: SM.RconEvents.ChatMessage
	// the resolved chat sender (steam id guaranteed)
	sender: SM.Player
	user: USR.GuiOrChatUserId
	reply: (opts: SR.WarnInput) => Promise<void>
	error: <T extends string>(reason: T, msg: string) => Promise<{ code: `err:${T}`; msg: string }>
}

// How this run of the command was reached, so a lookup that fails inside a handler can offer choices the same way
// argument resolution does. `ranges` says where each argument sits in `tokens`, which is what a pick replaces.
type Invocation = {
	cmd: CMD.CommandId
	trigger: CMD.CommandTrigger
	tokens: string[]
	ranges: CMD.ArgTokenRanges
	// the command as the caller typed it, carried through a replay: by then the chat message in hand is their
	// answer, which is not what a notice about the pending command should quote
	typed: string
}

type HandlerCtx = ChatCtx & {
	invocation: Invocation
	// Raises a prompt for an argument this handler resolved itself. Only safe before the handler has changed
	// anything: answering replays the whole command, so a side effect ahead of the prompt would happen twice.
	nearMiss: (argName: string, opts: Omit<NearMissResult, 'code'>) => Promise<HandlerResult>
}

// the sender's own identity, which is what a prompt is keyed by
function chatPlayerId(msg: SM.RconEvents.ChatMessage): SM.PlayerId {
	return SM.PlayerIds.getPlayerId(msg.playerIds)
}

type Exchange = { code: 'ok'; chat: ChatCtx } | { code: 'done'; result: HandlerResult }

// the sender lookup and reply helpers every chat message needs before anything can be decided about it
async function openExchange(baseCtx: C.Db & C.ManagedServer & CS.AbortSignal, msg: SM.RconEvents.ChatMessage): Promise<Exchange> {
	if (!SM.CHAT_CHANNEL_TYPE.safeParse(msg.channelType).success) {
		return { code: 'done', result: { code: 'err:invalid-chat-channel', msg: baseCtx.tr.text(CMD_Msgs.invalidChatChannel()) } }
	}

	async function reply(opts: SR.WarnInput) {
		await SquadRcon.warn(baseCtx, msg.playerIds, opts)
	}
	async function error<T extends string>(reason: T, errorMessage: string) {
		await reply(errorMessage)
		return {
			code: `err:${reason}` as const,
			msg: errorMessage,
		}
	}

	const playerRes = await SquadRcon.getPlayer(baseCtx, msg.playerIds)
	if (playerRes.code === 'err:rcon') {
		return { code: 'done', result: await error('rcon-error', baseCtx.tr.text(CMD_Msgs.rconError())) }
	}
	if (playerRes.code === 'err:player-not-found') {
		return { code: 'done', result: await error('player-not-found', baseCtx.tr.text(CMD_Msgs.playerNotFound())) }
	}
	const sender = playerRes.player
	if (!sender.ids.steam) return { code: 'done', result: { code: 'ok' } }
	// const roles = Rbac.getRolesForIngameUser(ctx, sender.ids as SM.PlayerIds.IdQuery<'steam' | 'eos'>)
	const discordId = Users.findDiscordIdBySteam64Id(baseCtx, BigInt(sender.ids.steam!))

	const user = discordId ? await Users.getUser(baseCtx, discordId) : undefined
	const ctx: ChatCtx['ctx'] = Obj.trimUndefined({ ...baseCtx, user, player: sender })
	return { code: 'ok', chat: { ctx, msg, sender, user: { discordId, steamId: sender.ids.steam, origin: 'chat' }, reply, error } }
}

export async function handleCommand(baseCtx: C.Db & C.ManagedServer & CS.AbortSignal, msg: SM.RconEvents.ChatMessage) {
	const exchange = await openExchange(baseCtx, msg)
	if (exchange.code === 'done') return exchange.result
	const chat = exchange.chat
	const { ctx, sender } = chat

	// Typing another command means this one has been left behind, and a choice nobody remembers making is how a
	// stale prompt turns a bare number into a moderation action. Unrecognised commands count: the caller has still
	// moved on.
	const superseded = CommandPrompts.take(ctx.serverId, chatPlayerId(msg))
	if (superseded) await chat.reply(CMD_Msgs.Prompt.superseded(superseded.typed))

	// the trigger that matched decides the arguments: a plain one takes them as typed, one with an args template
	// pins some of them and feeds the rest through its placeholders (see CMD.parseCommand)
	const parseRes = CMD.parseCommand(msg, allCommandConfigs(), Settings.GLOBAL_SETTINGS.allowedPrefixes)
	if (parseRes.code === 'err:unknown-command') {
		// nothing to say to a non-admin, or under a prefix whose unknown commands we stay quiet about
		if (!sender.isAdmin || !parseRes.msg) return
		return await chat.error('unknown-command', parseRes.msg)
	}

	const { cmd, trigger, tokens } = parseRes

	if (CMD.triggerArgs(trigger) !== undefined) {
		log.info('Command trigger %s ran %s with: %s', CMD.triggerString(trigger), cmd, tokens.join(' '))
	}
	log.info('Command received: %s', cmd)

	return await runCommand(chat, cmd, trigger, tokens, msg.message.trim())
}

// Everything a recognised command does: the gates, the arguments, the handler. Reached a second time when a caller
// answers a prompt, with their picks spliced into `tokens` -- which is why the gates live here and not in
// handleCommand. Permissions and the live roster are checked against the moment the command actually runs.
async function runCommand(
	chat: ChatCtx,
	cmd: string,
	trigger: CMD.CommandTrigger,
	tokens: string[],
	typed: string,
): Promise<HandlerResult> {
	const { ctx, sender, msg } = chat
	const cmdConfig = allCommandConfigs()[cmd]
	if (!cmdConfig) return
	if (!CMD.chatAllowed(cmdConfig.allowedChats, msg.channelType)) {
		if (!sender.isAdmin && Obj.deepEqual(cmdConfig.allowedChats, ['admin'])) {
			// non-admin is trying to use admin command, just ignore them
			return
		}
		return await chat.error('wrong-chat', ctx.tr.text(CMD_Msgs.wrongChat(cmdConfig.allowedChats)))
	}

	if (!cmdConfig.enabled) {
		return await chat.error('command-disabled', ctx.tr.text(CMD_Msgs.commandDisabled(cmd)))
	}

	const pluginCommand = CMD.isPluginCommandId(cmd) ? PluginsSys.commandDeclarations().find((c) => c.id === cmd) : undefined
	if (CMD.isPluginCommandId(cmd) && !pluginCommand) return

	// Authorization sits here, next to the allowed-chat and enabled gates: every declaration states its access, so no
	// command reaches its handler without having said what it requires. What the arguments decide is the handler's.
	// Being in admin chat is not authorization on its own -- that is Squad's admin list, not SLM's roles.
	const access = pluginCommand ? pluginCommand.decl.access : CMD.COMMAND_DECLARATIONS[cmd as CMD.CommandId].access
	const required = RBAC.Access.resolve(access, { serverId: ctx.serverId })
	if (required) {
		const denyRes = await Rbac.tryDenyPermissionsForPlayer(ctx, required)
		if (denyRes) return await chat.error('permission-denied', ctx.tr.text(RBAC_Msgs.permissionDenied(denyRes)))
	}

	// a plugin command takes the words after its trigger as typed: the argument machinery below is driven by
	// declarations the host can see, which a plugin's command has none of
	if (pluginCommand) {
		const res = await PluginsSys.runCommand(ctx, cmd, {
			text: tokens.join(' '),
			args: tokens,
			player: sender,
			userId: chat.user.discordId,
		})
		if (res.code === 'err:plugin-failed') {
			return await chat.error('plugin-failed', ctx.tr.text(CMD_Msgs.pluginCommandFailed(pluginCommand.pluginId)))
		}
		if (res.code === 'err:unknown-command') return
		if (res.msg) await chat.reply(res.msg)
		return { code: 'ok' }
	}

	// Options come out first, and the rest is assigned to the positional arguments. From here on the command is held as
	// its canonical tokens, which put a prompt's picks back over the options and positional words they replace.
	const optionDefs = CMD.commandOptions(cmd as CMD.CommandId)
	let positional = tokens
	let canonical = tokens
	let optionRanges: CMD.ArgTokenRanges = {}
	let options: OptionsResolution = { code: 'ok', values: {}, nearMisses: [] }
	if (optionDefs.length > 0) {
		const parsed = CMD.parseOptions(optionDefs, tokens)
		if (parsed.code !== 'ok') return await chat.error('invalid-option', ctx.tr.text(CMD_Msgs.optionError(parsed)))
		for (const def of optionDefs) {
			if (!def.access || parsed.options[def.name] === undefined) continue
			const optionRequired = RBAC.Access.resolve(def.access, { serverId: ctx.serverId })
			const denyRes = optionRequired && (await Rbac.tryDenyPermissionsForPlayer(ctx, optionRequired))
			if (denyRes) return await chat.error('permission-denied', ctx.tr.text(RBAC_Msgs.permissionDenied(denyRes)))
		}
		options = resolveOptions(ctx, optionDefs, parsed.options)
		if (options.code !== 'ok') return await chat.error('invalid-option', options.msg)
		positional = parsed.positional
		canonical = parsed.canonical
		optionRanges = parsed.ranges
	}

	// a failure that cannot be fixed by picking wins over every near miss, the options' included (see resolveArgDefs)
	const resolved = await resolveArgs(ctx, cmd as CMD.CommandId, cmdConfig, positional, sender, trigger)
	if (resolved.code === 'err') return await chat.error('invalid-args', resolved.msg)
	const ranges = { ...optionRanges, ...CMD.shiftArgTokenRanges(resolved.ranges, canonical.length - positional.length) }
	const nearMisses = [...options.nearMisses, ...(resolved.code === 'err:near-miss' ? resolved.nearMisses : [])]
	if (nearMisses.length > 0) {
		return await raisePrompt(chat, { cmd: cmd as CMD.CommandId, trigger, tokens: canonical, typed, ranges }, nearMisses)
	}
	if (resolved.code !== 'ok') return

	const invocation: Invocation = { cmd: cmd as CMD.CommandId, trigger, tokens: canonical, typed, ranges }
	const h: HandlerCtx = {
		...chat,
		invocation,
		nearMiss: (argName, opts) => raisePrompt(chat, invocation, [{ argName, ...opts }]),
	}

	// TS cannot correlate handlers[cmd] with CommandArgs<typeof cmd> across the union, so the args
	// are cast at this single dispatch point; each handler's signature is still fully typed
	return await handlers[cmd as CMD.CommandId](h, { ...resolved.args, ...options.values } as never)
}

type OptionsResolution = { code: 'ok'; values: Record<string, unknown>; nearMisses: CMD.NearMiss[] } | { code: 'err'; msg: string }

// The typed options as the handler receives them: an absent flag is false, and an absent valued option undefined. Each
// filter entry that named nothing is collected as a near miss beside the arguments' own (see resolveArgDefs).
function resolveOptions(ctx: Msgs.Ctx, defs: readonly CMD.OptionDef[], typed: CMD.OptionTokens): OptionsResolution {
	const values: Record<string, unknown> = {}
	const nearMisses: CMD.NearMiss[] = []
	for (const def of defs) {
		const token = typed[def.name]
		if (def.kind === 'flag') {
			values[def.name] = token === true
			continue
		}
		// parseOptions refuses a valued option typed without its value, so `true` never reaches here
		if (token === undefined || token === true) continue
		switch (def.kind) {
			case 'string':
				values[def.name] = token
				break
			case 'int': {
				const res = CMD.coerceIntArg(`--${def.name}`, token)
				if (res.code !== 'ok') return { code: 'err', msg: res.msg }
				values[def.name] = res.value
				break
			}
			case 'duration': {
				const res = CMD.resolveDurationArg(`--${def.name}`, token)
				if (res.code !== 'ok') return { code: 'err', msg: res.msg }
				values[def.name] = res.value
				break
			}
			case 'filters': {
				const res = F.parseFilterList(ctx.tr, token, filterEntityNames())
				if (res.code === 'ok') {
					values[def.name] = { filters: res.filters, names: res.names }
					break
				}
				for (const miss of res.misses) {
					// nothing close enough to offer: the caller has to retype, as for an argument
					if (miss.choices.length === 0) return { code: 'err', msg: ctx.tr.text(miss.msg) }
					nearMisses.push({
						argName: def.name,
						typed: miss.token,
						cause: miss.code === 'err:unknown-filter' ? 'no-match' : 'ambiguous',
						msg: ctx.tr.text(miss.msg),
						choices: miss.choices.map((choice) => ({ tokens: [choice.entry], label: choice.label })),
						at: { entry: miss.entry },
					})
				}
				break
			}
			default:
				assertNever(def)
		}
	}
	return { code: 'ok', values, nearMisses }
}

function filterEntityNames(): { id: string; name: string }[] {
	return Array.from(FilterEntity.state.filters.values()).map((f) => ({ id: f.id, name: f.name }))
}

// Asks the caller to pick, and holds what to run once they have. The command itself does not run: every near miss
// is raised before anything has been applied, so replaying the whole command later repeats nothing.
async function raisePrompt(chat: ChatCtx, invocation: Invocation, nearMisses: CMD.NearMiss[]): Promise<HandlerResult> {
	const steps = nearMisses.flatMap((near) => {
		const range = invocation.ranges[near.argName]
		// nothing to offer, or an argument that never came from the caller's words and so has nothing to splice a
		// pick over: either way they have to retype, and the resolver's message already says why
		if (near.choices.length === 0 || !range) return []
		const at = CMD.nearMissRange(range, near.at)
		return [{ argName: near.argName, typed: near.typed, range: at, msg: near.msg, choices: near.choices }]
	})
	if (steps.length === 0) return await chat.error('invalid-args', nearMisses[0].msg)

	const session: CommandPrompts.PromptSession = {
		cmd: invocation.cmd,
		trigger: invocation.trigger,
		tokens: invocation.tokens,
		typed: invocation.typed,
		channel: chat.msg.channelType,
		steps,
		picks: steps.map(() => undefined),
		expiresAt: Date.now() + CommandPrompts.TTL_MS,
	}
	CommandPrompts.set(chat.ctx.serverId, chatPlayerId(chat.msg), session)
	log.info('Command %s asked %s for %d choice(s)', invocation.cmd, chat.sender.ids.username, steps.length)
	await askStep(chat, session, 0)
	return { code: 'ok' }
}

async function askStep(chat: ChatCtx, session: CommandPrompts.PromptSession, index: number) {
	const step = session.steps[index]
	await chat.reply(CMD_Msgs.Prompt.question({ msg: step.msg, choices: step.choices, step: index + 1, total: session.steps.length }))
}

// A caller answering the choices they were asked for. Numbers fill the outstanding questions in order, so several
// in one message answer several at once; 0 cancels; the command runs once nothing is left unanswered.
export async function handleChoiceAnswer(baseCtx: C.Db & C.ManagedServer & CS.AbortSignal, msg: SM.RconEvents.ChatMessage) {
	const exchange = await openExchange(baseCtx, msg)
	if (exchange.code === 'done') return exchange.result
	const chat = exchange.chat
	const playerId = chatPlayerId(msg)
	const session = CommandPrompts.take(chat.ctx.serverId, playerId)
	if (!session) return { code: 'ok' as const }

	if (CommandPrompts.expired(session, Date.now())) {
		await chat.reply(CMD_Msgs.Prompt.expired(session.typed))
		return { code: 'ok' as const }
	}

	let picks = session.picks
	for (const answer of CommandPrompts.parseAnswer(msg.message)) {
		const index = CommandPrompts.nextStep({ ...session, picks })
		if (index === undefined) break
		if (answer === 0) {
			await chat.reply(CMD_Msgs.Prompt.cancelled())
			return { code: 'ok' as const }
		}
		const choice = session.steps[index].choices[answer - 1]
		if (!choice) {
			// the session survives a mistyped number: it was solicited, and losing it would mean retyping the command
			CommandPrompts.set(chat.ctx.serverId, playerId, { ...session, picks })
			await chat.reply(CMD_Msgs.Prompt.outOfRange(session.steps[index].choices.length))
			return { code: 'ok' as const }
		}
		picks = picks.with(index, choice)
	}

	const answered = { ...session, picks }
	const remaining = CommandPrompts.nextStep(answered)
	if (remaining !== undefined) {
		CommandPrompts.set(chat.ctx.serverId, playerId, { ...answered, expiresAt: Date.now() + CommandPrompts.TTL_MS })
		await askStep(chat, answered, remaining)
		return { code: 'ok' as const }
	}

	return await runCommand(chat, session.cmd, session.trigger, CommandPrompts.resolvedTokens(answered), session.typed)
}

// resolves a chat team token: 1|2, normalized A|B, or the faction name of the current layer
function resolveTeamToken(currentMatch: MH.MatchDetails, token: string): SM.TeamId | null {
	const teamArg = token.toUpperCase()
	if (teamArg === '1') return 1
	if (teamArg === '2') return 2
	if (teamArg === 'A' || teamArg === 'B') return MH.getDenormedTeamId(teamArg as MH.NormedTeamId, currentMatch.ordinal)
	const layer = L.toLayer(currentMatch.layerId)
	if (layer.Faction_1?.toUpperCase() === teamArg) return 1
	if (layer.Faction_2?.toUpperCase() === teamArg) return 2
	return null
}

// how a team is named back to a caller whose team token didn't resolve, by its faction where the layer has one
function describeTeam(currentMatch: MH.MatchDetails, teamId: SM.TeamId): string {
	const layer = L.toLayer(currentMatch.layerId)
	const faction = teamId === 1 ? layer.Faction_1 : layer.Faction_2
	return faction ? `Team ${teamId} (${faction})` : `Team ${teamId}`
}

type TeamsState = { players: SM.Player[]; squads: SM.Squad[] }

// A failure the caller can fix by picking one of `choices`, as against retyping. `msg` is what they see when
// nothing was close enough, which is why every near miss carries one.
type NearMissResult = { code: 'err:near-miss'; msg: string; typed: string; cause: CMD.NearMiss['cause']; choices: CMD.ArgChoice[] }

function nearMiss(opts: Omit<NearMissResult, 'code'>): NearMissResult {
	return { code: 'err:near-miss', ...opts }
}

// A squad is picked back as "<team>:<squad number>" rather than by name, which is unambiguous whoever picks it.
function squadChoices(tr: Msgs.Translator, teamId: SM.TeamId, squads: SM.Squad[]): CMD.ArgChoice[] {
	return squads.map((squad) => ({
		tokens: [`${teamId}:${squad.squadId}`],
		label: tr.text(CMD_Msgs.squadChoice(squad.squadName, teamId, squad.squadId)),
	}))
}

// resolves a `[team:]squad` token: team falls back to the caller's team; squad by "cmd" alias, in-game number, or
// unique name substring. The first colon always separates the team, so a squad name containing one is reached by a
// piece of the name that doesn't.
function resolveSquadArg(
	tr: Msgs.Translator,
	teamsState: TeamsState,
	currentMatch: MH.MatchDetails,
	sender: SM.Player,
	token: string,
): { code: 'ok'; value: CMD.ResolvedSquadArg } | { code: 'err'; msg: string } | NearMissResult {
	const colon = token.indexOf(':')
	const teamInput = colon === -1 ? undefined : token.slice(0, colon)
	const squadInput = colon === -1 ? token : token.slice(colon + 1)
	if (teamInput === '' || squadInput === '') return { code: 'err', msg: tr.text(CMD_Msgs.malformedSquad(token)) }

	let rawTeamId: SM.TeamId | null = null
	if (!teamInput) {
		if (!sender.teamId) return { code: 'err', msg: tr.text(CMD_Msgs.notOnTeamSpecifyOne()) }
		rawTeamId = sender.teamId
	} else {
		rawTeamId = resolveTeamToken(currentMatch, teamInput)
		if (!rawTeamId) {
			return nearMiss({
				// both teams are always offered, so telling the caller how to name one is a line spent on advice the
				// prompt underneath makes unnecessary
				msg: tr.text(CMD_Msgs.unknownTeam(teamInput)),
				typed: teamInput,
				cause: 'no-match',
				// the squad half is carried through, so picking a team only replaces the team half of the token
				choices: ([1, 2] as const).map((teamId) => ({
					tokens: [`${teamId}:${squadInput}`],
					label: describeTeam(currentMatch, teamId),
				})),
			})
		}
	}
	const teamLabel = teamInput ?? String(rawTeamId)

	const squadsOnTeam = teamsState.squads.filter((s) => s.teamId === rawTeamId)
	const squadNum = parseInt(squadInput)
	let matchedSquad: SM.Squad | null = null
	if (squadInput.toLowerCase() === 'cmd') {
		matchedSquad = squadsOnTeam.find((s) => SM.isCommandSquad(s)) ?? null
		if (!matchedSquad) return { code: 'err', msg: tr.text(CMD_Msgs.noCommandSquad(teamLabel)) }
	} else if (!isNaN(squadNum)) {
		matchedSquad = squadsOnTeam.find((s) => s.squadId === squadNum) ?? null
		if (!matchedSquad) return { code: 'err', msg: tr.text(CMD_Msgs.noSquadNumbered(squadNum, teamLabel)) }
	} else {
		const squadMatchRes = Str.simpleUniqueStringMatch(
			squadsOnTeam.map((s) => s.squadName.toLowerCase()),
			squadInput.toLowerCase(),
		)
		if (squadMatchRes.code === 'err:not-found') {
			return nearMiss({
				msg: tr.text(CMD_Msgs.noSquadMatches(squadInput, teamLabel)),
				typed: squadInput,
				cause: 'no-match',
				choices: squadChoices(
					tr,
					rawTeamId,
					Str.nearestBy(squadInput, squadsOnTeam, (s) => s.squadName, CMD.MAX_CHOICES),
				),
			})
		}
		if (squadMatchRes.code === 'err:multiple-matches') {
			const matched = Str.simpleStringMatch(
				squadsOnTeam.map((s) => s.squadName.toLowerCase()),
				squadInput.toLowerCase(),
			).map((idx) => squadsOnTeam[idx])
			return nearMiss({
				msg: `${squadMatchRes.count} squads match "${squadInput}"`,
				typed: squadInput,
				cause: 'ambiguous',
				choices: squadChoices(tr, rawTeamId, matched.slice(0, CMD.MAX_CHOICES)),
			})
		}
		matchedSquad = squadsOnTeam[squadMatchRes.matched]
	}

	const players = teamsState.players.filter((p) => p.teamId === rawTeamId && p.squadId === matchedSquad.squadId)
	return { code: 'ok', value: { teamId: rawTeamId, teamLabel, squad: matchedSquad, players } }
}

// The players a mistyped token might have meant: the ones it actually matched when it matched too many, the closest
// usernames when it matched none. Picked back as a player id, which resolves to exactly one player.
function playerChoices(players: SM.RecentPlayer[], typed: string, cause: CMD.NearMiss['cause']): CMD.ArgChoice[] {
	const named = players.filter((p) => p.ids.username)
	const picked =
		cause === 'ambiguous'
			? named.filter((p) => Str.normalizeForMatch(p.ids.username!).includes(Str.normalizeForMatch(typed))).slice(0, CMD.MAX_CHOICES)
			: Str.nearestBy(typed, named, (p) => p.ids.username!, CMD.MAX_CHOICES)
	return picked.map((p) => ({ tokens: [p.ids.steam ?? p.ids.eos], label: p.ids.username! }))
}

// central arg resolution: token windows via the declared arg kinds, then per-kind resolution.
// every failure surfaces as a single message the caller sends back to the sender.
//
// A missing argument is reported against the trigger that was typed, not the command's own signature: `/to2h` typed
// bare runs `/timeout` with only `2h`, whose honest complaint names <duration>, which that trigger pins and the
// caller has no way to supply.
async function resolveArgs<Id extends CMD.CommandId>(
	ctx: C.Db & C.ManagedServer,
	cmd: Id,
	cmdConfig: CMD.CommandConfig,
	tokens: string[],
	sender: SM.Player,
	trigger?: CMD.CommandTrigger,
): Promise<
	| { code: 'ok'; args: CMD.CommandArgs<Id>; ranges: CMD.ArgTokenRanges }
	| { code: 'err'; msg: string }
	| { code: 'err:near-miss'; nearMisses: CMD.NearMiss[]; ranges: CMD.ArgTokenRanges }
> {
	const defs = CMD.COMMAND_DECLARATIONS[cmd].args as readonly CMD.ArgDef[]
	const res = await resolveArgDefs(ctx, defs, tokens, sender)
	if (res.code === 'err:missing-arg') {
		return { code: 'err', msg: CMD.formatUsage(cmd, cmdConfig, trigger, Settings.GLOBAL_SETTINGS.requireReasonFor) }
	}
	if (res.code !== 'ok') return res
	return { code: 'ok', args: res.args as CMD.CommandArgs<Id>, ranges: res.ranges }
}

// Every choice-fixable failure is collected rather than the first one reported, so a caller who mistyped two
// arguments answers for both in one exchange. A failure they cannot fix by picking still wins: answering two
// prompts and only then being told the duration is unparseable is worse than being told immediately.
async function resolveArgDefs(
	ctx: C.Db & C.ManagedServer,
	defs: readonly CMD.ArgDef[],
	tokens: string[],
	sender: SM.Player,
): Promise<
	| { code: 'ok'; args: Record<string, unknown>; ranges: CMD.ArgTokenRanges }
	| { code: 'err'; msg: string }
	| { code: 'err:missing-arg'; argName: string }
	| { code: 'err:near-miss'; nearMisses: CMD.NearMiss[]; ranges: CMD.ArgTokenRanges }
> {
	let teamsState: TeamsState | undefined
	let currentMatch: MH.MatchDetails | undefined
	if (defs.some((d) => d.kind === 'player' || d.kind === 'recent-player' || d.kind === 'squad')) {
		const teamsRes = await ctx.squadRcon.teams.get(ctx)
		if (teamsRes.code !== 'ok') return { code: 'err', msg: ctx.tr.text(CMD_Msgs.teamsFetchFailed()) }
		teamsState = teamsRes
	}
	// a team token is read against the current layer's factions and ordinal, which the roster doesn't carry
	if (teamsState || defs.some((d) => d.kind === 'team')) currentMatch = await MatchHistory.getCurrentMatch(ctx)

	const assignRes = CMD.assignArgTokens(defs, tokens)
	if (assignRes.code === 'err:missing-arg') return assignRes

	const out: Record<string, unknown> = {}
	const nearMisses: CMD.NearMiss[] = []
	// a near miss with nothing close enough to offer is not one: the caller has to retype either way, so it takes
	// the hard-error path and its message stands on its own
	const collect = (def: CMD.ArgDef, res: NearMissResult, at?: CMD.NearMissPart): { code: 'err'; msg: string } | undefined => {
		if (res.choices.length === 0) return { code: 'err', msg: res.msg }
		nearMisses.push({ argName: def.name, typed: res.typed, cause: res.cause, msg: res.msg, choices: res.choices, at })
		return undefined
	}
	// one near miss per word that missed, whose pick replaces only that word. `retype` writes a picked suggestion back
	// as the word it replaces.
	const collectWords = (def: CMD.ArgDef, misses: BB.TokenMiss[], retype: (miss: BB.TokenMiss, token: string) => string) => {
		for (const miss of misses) {
			const res = nearMiss({
				msg: ctx.tr.text(miss.msg),
				typed: miss.token,
				cause: miss.code === 'err:unknown-token' ? 'no-match' : 'ambiguous',
				choices: miss.suggestions
					.slice(0, CMD.MAX_CHOICES)
					.map((suggestion) => ({ tokens: [retype(miss, suggestion.token)], label: suggestion.label })),
			})
			const hard = collect(def, res, { word: miss.index })
			if (hard) return hard
		}
		return undefined
	}
	for (const def of defs) {
		const window = assignRes.windows[def.name]
		if (window === undefined) {
			out[def.name] = undefined
			continue
		}
		switch (def.kind) {
			case 'string':
				out[def.name] = window[0]
				break
			case 'int': {
				const res = CMD.coerceIntArg(def.name, window[0])
				if (res.code !== 'ok') return { code: 'err', msg: res.msg }
				out[def.name] = res.value
				break
			}
			case 'duration': {
				const res = CMD.resolveDurationArg(def.name, window[0])
				if (res.code !== 'ok') return { code: 'err', msg: res.msg }
				out[def.name] = res.value
				break
			}
			case 'text':
				out[def.name] = window.join(' ')
				break
			case 'layer-request': {
				const res = BB.resolveRequestTokens({
					tokens: window,
					components: L.StaticLayerComponents,
					filterEntities: filterEntityNames(),
				})
				if (res.code === 'err:unresolved') {
					const hard = collectWords(def, res.misses, (_miss, token) => token)
					if (hard) return hard
					break
				}
				if (res.code !== 'ok') return { code: 'err', msg: ctx.tr.text(res.msg) }
				out[def.name] = res.value
				break
			}
			case 'vote-choices': {
				const res = BB.resolveVoteTokens({ tokens: window, components: L.StaticLayerComponents, filterEntities: filterEntityNames() })
				switch (res.code) {
					case 'err:unresolved': {
						// the corrected word keeps whatever text was typed after its colon
						const hard = collectWords(def, res.misses, (miss, token) => token + window[miss.index].slice(miss.token.length))
						if (hard) return hard
						break
					}
					case 'err:text-on-filter':
						return { code: 'err', msg: ctx.tr.text(V_Msgs.fromChat.textOnFilter(res.token)) }
					case 'err:empty':
						return { code: 'err', msg: ctx.tr.text(V_Msgs.simple.tooFewChoices(V.SimpleVote.MIN_CHOICES)) }
					case 'err:unsupported-field':
						return { code: 'err', msg: ctx.tr.text(V_Msgs.fromChat.unsupportedField(res.token, res.value)) }
					case 'err:mixed-fields':
						return { code: 'err', msg: ctx.tr.text(V_Msgs.fromChat.mixedFields()) }
					case 'ok':
						out[def.name] = { field: res.field, choices: res.choices, filterIds: res.filterIds }
						break
					default:
						assertNever(res)
				}
				break
			}
			case 'player':
			case 'recent-player': {
				let pool: SM.RecentPlayer[] = teamsState!.players
				let res = SM.PlayerIds.fuzzyMatchIdentifierUniquely(pool, (p) => p.ids, window[0])
				// the live roster is tried first so a token that named an online player keeps naming them
				if (def.kind === 'recent-player' && res.code === 'err:not-found') {
					pool = [...ctx.server.chatInterpolatedState.recentPlayers.values()]
					res = SM.PlayerIds.fuzzyMatchIdentifierUniquely(pool, (p) => p.ids, window[0])
				}
				if (res.code !== 'ok') {
					const cause = res.code === 'err:not-found' ? ('no-match' as const) : ('ambiguous' as const)
					const hard = collect(def, {
						code: 'err:near-miss',
						msg:
							res.code === 'err:not-found'
								? `No player matches found for "${window[0]}"`
								: `${res.count} players match "${window[0]}"`,
						typed: window[0],
						cause,
						choices: playerChoices(pool, window[0], cause),
					})
					if (hard) return hard
					break
				}
				out[def.name] = res.matched
				break
			}
			case 'team': {
				const teamId = resolveTeamToken(currentMatch!, window[0])
				if (teamId === null) {
					const hard = collect(def, {
						code: 'err:near-miss',
						msg: ctx.tr.text(CMD_Msgs.unknownTeam(window[0])),
						typed: window[0],
						cause: 'no-match',
						choices: ([1, 2] as const).map((id) => ({ tokens: [String(id)], label: describeTeam(currentMatch!, id) })),
					})
					if (hard) return hard
					break
				}
				out[def.name] = teamId
				break
			}
			case 'squad': {
				const res = resolveSquadArg(ctx.tr, teamsState!, currentMatch!, sender, window[0])
				if (res.code === 'err:near-miss') {
					const hard = collect(def, res)
					if (hard) return hard
					break
				}
				if (res.code !== 'ok') return res
				out[def.name] = res.value
				break
			}
			case 'reason': {
				const res = CMD.resolveReasonArg(Settings.GLOBAL_SETTINGS.adminMessageShorthands, def.action, window)
				if (res.code !== 'ok') {
					const hard = collect(def, { code: 'err:near-miss', msg: res.msg, typed: window[0], cause: 'no-match', choices: res.choices })
					if (hard) return hard
					break
				}
				out[def.name] = res.value
				break
			}
			case 'preset-reason': {
				const res = CMD.resolveReasonToken(Settings.GLOBAL_SETTINGS.adminMessageShorthands, def.action, window[0])
				if (res.code !== 'ok') {
					const hard = collect(def, { code: 'err:near-miss', msg: res.msg, typed: window[0], cause: 'no-match', choices: res.choices })
					if (hard) return hard
					break
				}
				out[def.name] = res.reason
				break
			}
			default:
				def satisfies never
		}
	}
	if (nearMisses.length > 0) return { code: 'err:near-miss', nearMisses, ranges: assignRes.ranges }
	return { code: 'ok', args: out, ranges: assignRes.ranges }
}

function ingameActor(sender: SM.Player): { type: 'ingame-user'; playerId: SM.PlayerId } {
	return { type: 'ingame-user', playerId: SM.PlayerIds.getPlayerId(sender.ids) }
}

// swapping players to the other team is expressed relative to the current match ordinal
function oppositeNormedTeam(currentMatch: MH.MatchDetails, teamId: SM.TeamId): MH.NormedTeamId {
	return MH.getNormedTeamId(teamId, currentMatch.ordinal) === 'A' ? 'B' : 'A'
}

// where a swap command sends its targets: the team the caller named, or the one they are not on
function swapDestination(currentMatch: MH.MatchDetails, fromTeamId: SM.TeamId, toTeam: SM.TeamId | undefined): MH.NormedTeamId {
	return toTeam === undefined ? oppositeNormedTeam(currentMatch, fromTeamId) : MH.getNormedTeamId(toTeam, currentMatch.ordinal)
}

// A named destination makes the swap commands repeatable: a player already queued for that team is done rather than
// in conflict with the queue, which is what a bare already-marked would report.
function queuedTo(ctx: TSW.Ctx, playerId: SM.PlayerId, toTeam: MH.NormedTeamId): boolean {
	return ctx.teamswaps.session.state.savedSwaps.get(playerId)?.toTeam === toTeam
}

// A flag is named by one chat token, so one with whitespace is offered back with it stripped out: matching folds
// whitespace away on both sides (Str.normalizeForMatch), so "SuspectedCheater" still finds "Suspected Cheater".
function flagChoices(flags: BM.PlayerFlag[]): CMD.ArgChoice[] {
	return flags.map((flag) => ({ tokens: [flag.name.replace(/\s+/g, '')], label: flag.name }))
}

// shared by the two flag commands, which name a flag the same way
async function resolveFlagArg(
	h: HandlerCtx,
	flags: BM.PlayerFlag[],
	typed: string,
): Promise<{ code: 'ok'; flag: BM.PlayerFlag } | { code: 'asked'; result: HandlerResult }> {
	const names = flags.map((f) => f.name)
	const res = Str.simpleUniqueStringMatch(names, typed)
	if (res.code === 'ok') return { code: 'ok', flag: flags[res.matched] }
	const asked =
		res.code === 'err:not-found'
			? await h.nearMiss('flag', {
					msg: h.ctx.tr.text(CMD_Msgs.noFlagMatches(typed)),
					typed,
					cause: 'no-match',
					choices: flagChoices(Str.nearestBy(typed, flags, (f) => f.name, CMD.MAX_CHOICES)),
				})
			: await h.nearMiss('flag', {
					msg: h.ctx.tr.text(CMD_Msgs.ambiguousFlag(res.count, typed)),
					typed,
					cause: 'ambiguous',
					choices: flagChoices(
						Str.simpleStringMatch(names, typed)
							.slice(0, CMD.MAX_CHOICES)
							.map((i) => flags[i]),
					),
				})
	return { code: 'asked', result: asked }
}

// exhaustive by construction: a new CommandId without a handler is a compile error
const handlers: { [Id in CMD.CommandId]: (h: HandlerCtx, args: CMD.CommandArgs<Id>) => Promise<HandlerResult> } = {
	help: async (h, args) => {
		const configs = Settings.GLOBAL_SETTINGS.commands
		const isAdmin = h.sender.isAdmin
		const allows = await Rbac.getPlayerAccessCheck(h.ctx)
		// only Squad's in-game admins can type in admin chat
		const reachableChats: CMD.ChatGroup[] = isAdmin ? ['admin', 'public'] : ['public']
		const caller: CMDH.HelpCaller = {
			isAdmin,
			mayRun: (access, config) => {
				if (!config.allowedChats.some((chat) => reachableChats.includes(chat))) return false
				const required = RBAC.Access.resolve(access, { serverId: h.ctx.serverId })
				return !required || allows(required)
			},
		}
		const listing = CMDH.resolveHelpListing(configs, args.section, pluginCommandListings(), caller)
		switch (listing.code) {
			case 'err:unknown-section':
				return await h.nearMiss('section', {
					msg: h.ctx.tr.text(listing.msg),
					typed: args.section!,
					cause: 'no-match',
					choices: listing.choices,
				})
			case 'err:no-such-page':
				return await h.error('no-such-page', h.ctx.tr.text(listing.msg))
			case 'overview':
			case 'ok':
			case 'page':
				await h.reply(CMD_Msgs.help(`${ENV.ORIGIN}/commands`, configs, listing))
				return { code: 'ok' }
			default:
				assertNever(listing)
		}
	},

	startVote: async (h, args) => {
		const head = LayerQueue.getSavedQueue(h.ctx)[0]
		if (!head) return await h.error('vote-error', h.ctx.tr.text(V_Msgs.start.itemNotFound()))
		const res = await Vote.startVote(h.ctx, {
			kind: 'layer',
			itemId: head.itemId,
			voterType: args.internal ? 'internal' : 'public',
			duration: args.duration,
			initiator: h.user,
		})
		return await reportStartVote(h, res)
	},
	abortVote: async (h) => {
		const voteId = V.runningVoteId(h.ctx.vote)
		if (!voteId) return await h.error('no-vote-in-progress', h.ctx.tr.text(V_Msgs.noVoteInProgress()))
		const res = await Vote.abortVote(h.ctx, { voteId, aborter: h.user })
		switch (res.code) {
			case 'ok':
				return { code: 'ok' }
			case 'err:no-vote-in-progress':
			case 'err:vote-changed':
				return await h.error(res.code.slice(4), res.msg)
			default:
				assertNever(res)
		}
	},

	endVoteEarly: async (h) => {
		const voteId = V.runningVoteId(h.ctx.vote)
		if (!voteId) return await h.error('no-vote-in-progress', h.ctx.tr.text(V_Msgs.noVoteInProgress()))
		const res = await Vote.endVote(h.ctx, { voteId, reason: 'ended-early', endedBy: h.user })
		switch (res.code) {
			case 'ok':
				return { code: 'ok' }
			case 'err:no-vote-in-progress':
			case 'err:vote-changed':
				return await h.error(res.code.slice(4), res.msg)
			case 'err:rcon':
				return await h.error('rcon', res.msg)
			default:
				assertNever(res)
		}
	},

	vote: async (h, args) => {
		const { field, choices, filterIds } = args.choices
		const longText = choices.find((c) => c.text && c.text.length > V.MAX_CHOICE_TEXT_LENGTH)?.text
		if (longText) {
			return await h.error('text-too-long', h.ctx.tr.text(V_Msgs.simple.choiceTooLong(longText, V.MAX_CHOICE_TEXT_LENGTH)))
		}
		if (choices.length < V.SimpleVote.MIN_CHOICES) {
			return await h.error('too-few-choices', h.ctx.tr.text(V_Msgs.simple.tooFewChoices(V.SimpleVote.MIN_CHOICES)))
		}
		if (choices.length > V.SimpleVote.MAX_CHOICES) {
			return await h.error('too-many-choices', h.ctx.tr.text(V_Msgs.simple.tooManyChoices(V.SimpleVote.MAX_CHOICES)))
		}
		const owner = await resolveChatOwner(h)
		const source: LL.Source = owner.discordId ? { type: 'manual', userId: owner.discordId } : { type: 'unknown' }
		const res = await LayerQueue.addVoteFromChat(h.ctx, { field, choices, filterIds, poolFilters: args.filters?.filters, source })
		switch (res.code) {
			case 'ok':
				await h.reply(V_Msgs.fromChat.added(res.labels))
				return { code: 'ok' }
			case 'err:unfilled-choices':
				return await h.error('unfilled-choices', h.ctx.tr.text(V_Msgs.fromChat.unfilledChoices(res.values)))
			case 'err:invalid-filter':
				return await h.error('invalid-filter', h.ctx.tr.text(V_Msgs.fromChat.invalidFilter(res.filterNames)))
			case 'err:vote-in-progress':
				return await h.error('vote-in-progress', h.ctx.tr.text(V_Msgs.start.voteAlreadyInProgress()))
			case 'err:unsaved-edits':
				return await h.error('unsaved-edits', h.ctx.tr.text(V_Msgs.fromChat.queueBeingEdited()))
			default:
				assertNever(res)
		}
	},

	simpleVote: async (h, args) => {
		const choices = V.SimpleVote.choicesFromText(args.choices)
		const res = await Vote.startVote(h.ctx, {
			kind: 'simple',
			choices,
			voterType: args.internal ? 'internal' : 'public',
			duration: args.duration,
			initiator: h.user,
		})
		return await reportStartVote(h, res)
	},

	showNext: async (h) => {
		await LayerQueue.warnShowNext(h.ctx, h.msg.playerIds, { isAdmin: h.sender.isAdmin })
		return { code: 'ok' }
	},

	// Replays the current match's events the way the web client's live feed does, so the reply agrees with its
	// Scoreline. A command is rare enough that a walk of one match's events per call beats keeping a tally.
	tickets: async (h) => {
		const match = await MatchHistory.getCurrentMatch(h.ctx)
		if (!match) return await h.error('no-current-match', h.ctx.tr.text(MH_Msgs.noCurrentMatch()))
		const state = CHAT.getInitialChatState()
		for (const event of h.ctx.server.emittedEvents) CHAT.handleEvent(state, event)
		const stats = state.combatTally?.matchId === match.historyEntryId ? state.combatTally.stats : MH.EMPTY_COMBAT_STATS
		let tickets = state.liveTickets?.matchId === match.historyEntryId ? state.liveTickets.tickets : null
		if (match.status === 'post-game' && (match.outcome.type === 'team1' || match.outcome.type === 'team2')) {
			tickets = [match.outcome.team1Tickets, match.outcome.team2Tickets]
		}
		const layer = L.toLayer(match.layerId)
		const factions = L.isKnownLayer(layer) ? [layer.Faction_1, layer.Faction_2] : [null, null]
		const teams = ([1, 2] as const).map((teamId): MH_Msgs.TicketsReportTeam => {
			const team = teamId === 1 ? stats.team1 : stats.team2
			return {
				teamId,
				faction: factions[teamId - 1] ?? null,
				tickets: tickets?.[teamId - 1] ?? null,
				kills: team.kills,
				deaths: team.deaths,
				kd: Str.formatRatio(team.kills, team.deaths),
			}
		})
		await h.reply(MH_Msgs.ticketsReport(teams))
		return { code: 'ok' }
	},

	fogOff: async (h) => {
		const res = await SquadServerActions.setFogOfWarAction(h.ctx, true, ingameActor(h.sender))
		if (res.code !== 'ok') return await h.error('rcon-error', h.ctx.tr.text(SS_Msgs.disableFogOfWarFailed()))
		await h.reply(SS_Msgs.fogOfWarDisabled())
		return { code: 'ok' }
	},

	enableSlmUpdates: (h) => toggleSlmUpdates(h, false),
	disableSlmUpdates: (h) => toggleSlmUpdates(h, true),

	getSlmUpdatesEnabled: async (h) => {
		const res = await LayerQueue.getSlmUpdatesEnabled(h.ctx)
		await h.reply(SS_Msgs.slmUpdatesStatus(res.enabled, res.disabledByIngameVote))
		return { code: 'ok' }
	},

	linkSteamAccount: async (h, args) => {
		const res = await Users.consumeSteamLinkCode(h.ctx, { code: args.code, steamId: BigInt(h.sender.ids.steam!) })
		switch (res.code) {
			case 'err:invalid-code':
				return await h.error('invalid-code', h.ctx.tr.text(USR_Msgs.linkCodeInvalid()))
			case 'err:steam-already-linked':
				return await h.error('steam-already-linked', h.ctx.tr.text(USR_Msgs.linkCodeSteamTaken()))
			case 'ok':
				await h.reply(USR_Msgs.linkCodeAccepted(res.displayName))
				return { code: 'ok' }
			default:
				assertNever(res)
		}
	},

	requestFeedback: async (h, args) => {
		const res = await LayerQueue.requestFeedback(h.ctx, h.sender.ids.username, args.number)
		switch (res.code) {
			case 'err:empty':
			case 'err:not-found':
				return await h.error('not-found', h.ctx.tr.text(CMD_Msgs.itemNotFound()))
			case 'ok':
				return { code: 'ok' }
			default:
				assertNever(res)
		}
	},

	swapNow: async (h, args) => {
		const target = args.player
		if (!target.teamId) return await h.error('no-team', h.ctx.tr.text(CMD_Msgs.playerNotOnTeam(target.ids.username)))
		const currentMatch = await MatchHistory.requireCurrentMatch(h.ctx)
		const toTeam = swapDestination(currentMatch, target.teamId, args.toTeam)
		const destination = TSW_Msgs.destination(toTeam, MH.getNormedTeamFaction(currentMatch, toTeam))
		if (MH.getNormedTeamId(target.teamId, currentMatch.ordinal) === toTeam) {
			await h.reply(CMD_Msgs.alreadyOnTeam(target.ids.username, destination))
			return { code: 'ok' }
		}
		const playerId = SM.PlayerIds.getPlayerId(target.ids)
		const errors = await Teamswaps.dispatchSwapNow(h.ctx, new Map([[playerId, { toTeam, source: h.user }]]), h.user)
		if (errors.length > 0) {
			const err = errors[0] as TSW.OpError
			if (err.code === 'err:currently-swapping') {
				return await h.error('currently-swapping', h.ctx.tr.text(CMD_Msgs.swapInProgress()))
			}
		}
		await h.reply(CMD_Msgs.swappingNow(target.ids.username, destination))
		return { code: 'ok' }
	},

	swapNext: async (h, args) => {
		const target = args.player
		if (!target.teamId) return await h.error('no-team', h.ctx.tr.text(CMD_Msgs.playerNotOnTeam(target.ids.username)))
		const currentMatch = await MatchHistory.requireCurrentMatch(h.ctx)
		const toTeam = swapDestination(currentMatch, target.teamId, args.toTeam)
		const destination = TSW_Msgs.destination(toTeam, MH.getNormedTeamFaction(currentMatch, toTeam))
		if (MH.getNormedTeamId(target.teamId, currentMatch.ordinal) === toTeam) {
			await h.reply(CMD_Msgs.alreadyOnTeam(target.ids.username, destination))
			return { code: 'ok' }
		}
		const playerId = SM.PlayerIds.getPlayerId(target.ids)
		const errors = await Teamswaps.dispatchSwapNext(h.ctx, new Map([[playerId, { toTeam, source: h.user }]]))
		if (errors.length > 0) {
			const err = errors[0] as TSW.OpError
			if (err.code === 'err:currently-swapping') {
				return await h.error('currently-swapping', h.ctx.tr.text(CMD_Msgs.swapInProgress()))
			}
			if (err.code === 'err:already-marked') {
				if (args.toTeam !== undefined && queuedTo(h.ctx, playerId, toTeam)) {
					await h.reply(CMD_Msgs.alreadyQueuedForTeam(target.ids.username, destination))
					return { code: 'ok' }
				}
				return await h.error('already-marked', h.ctx.tr.text(CMD_Msgs.alreadyMarkedForSwap(target.ids.username)))
			}
		}
		await h.reply(CMD_Msgs.queuedSwapNext(target.ids.username, destination))
		return { code: 'ok' }
	},

	swapSquadNow: async (h, args) => {
		const { squad, players, teamId } = args.squad
		if (players.length === 0) return await h.error('empty-squad', h.ctx.tr.text(CMD_Msgs.squadHasNoPlayers(squad.squadName)))
		const currentMatch = await MatchHistory.requireCurrentMatch(h.ctx)
		const toTeam = swapDestination(currentMatch, teamId, args.toTeam)
		const destination = TSW_Msgs.destination(toTeam, MH.getNormedTeamFaction(currentMatch, toTeam))
		// the squad's members are all on its team, so it is either entirely at the destination already or entirely away
		if (MH.getNormedTeamId(teamId, currentMatch.ordinal) === toTeam) {
			await h.reply(CMD_Msgs.squadAlreadyOnTeam(squad.squadName, destination))
			return { code: 'ok' }
		}
		const swaps: Map<SM.PlayerId, { toTeam: MH.NormedTeamId; source: USR.GuiOrChatUserId }> = new Map(
			players.map((p) => [SM.PlayerIds.getPlayerId(p.ids), { toTeam, source: h.user }] as const),
		)
		const errors = await Teamswaps.dispatchSwapNow(h.ctx, swaps, h.user)
		if (errors.length > 0) {
			const err = errors[0] as TSW.OpError
			if (err.code === 'err:currently-swapping') {
				return await h.error('currently-swapping', h.ctx.tr.text(CMD_Msgs.swapInProgress()))
			}
		}
		await h.reply(CMD_Msgs.swappingSquadNow(players.length, squad.squadName, destination))
		return { code: 'ok' }
	},

	swapSquadNext: async (h, args) => {
		const { squad, players, teamId } = args.squad
		if (players.length === 0) return await h.error('empty-squad', h.ctx.tr.text(CMD_Msgs.squadHasNoPlayers(squad.squadName)))
		const currentMatch = await MatchHistory.requireCurrentMatch(h.ctx)
		const toTeam = swapDestination(currentMatch, teamId, args.toTeam)
		const destination = TSW_Msgs.destination(toTeam, MH.getNormedTeamFaction(currentMatch, toTeam))
		if (MH.getNormedTeamId(teamId, currentMatch.ordinal) === toTeam) {
			await h.reply(CMD_Msgs.squadAlreadyOnTeam(squad.squadName, destination))
			return { code: 'ok' }
		}
		const nextSwaps: TSW.TeamswapCollection = new Map(
			players.map((p) => [SM.PlayerIds.getPlayerId(p.ids), { toTeam, source: h.user }] as const),
		)
		const errors = await Teamswaps.dispatchSwapNext(h.ctx, nextSwaps)
		const alreadyMarked = errors.filter((e) => (e as TSW.OpError).code === 'err:already-marked').length
		if (alreadyMarked === nextSwaps.size) {
			if (args.toTeam !== undefined && Array.from(nextSwaps.keys()).every((id) => queuedTo(h.ctx, id, toTeam))) {
				await h.reply(CMD_Msgs.squadAlreadyQueuedForTeam(squad.squadName, destination))
				return { code: 'ok' }
			}
			return await h.error('already-marked', h.ctx.tr.text(CMD_Msgs.squadAlreadyMarkedForSwap(squad.squadName)))
		}
		if (errors.some((e) => (e as TSW.OpError).code === 'err:currently-swapping')) {
			return await h.error('currently-swapping', h.ctx.tr.text(CMD_Msgs.swapInProgress()))
		}
		const queued = nextSwaps.size - alreadyMarked
		await h.reply(CMD_Msgs.queuedSquadSwapNext(queued, squad.squadName, destination))
		return { code: 'ok' }
	},

	swaps: async (h) => {
		const currentMatch = await MatchHistory.requireCurrentMatch(h.ctx)
		const layer = L.toLayer(currentMatch.layerId)
		const swaps = h.ctx.teamswaps.session.state.savedSwaps

		if (swaps.size === 0) {
			await h.reply(CMD_Msgs.noSwapsQueued())
			return { code: 'ok' }
		}

		const factionA = layer[MH.getTeamNormalizedFactionProp(currentMatch.ordinal, 'A')]
		const factionB = layer[MH.getTeamNormalizedFactionProp(currentMatch.ordinal, 'B')]
		const destA = h.ctx.tr.text(TSW_Msgs.destination('A', factionA))
		const destB = h.ctx.tr.text(TSW_Msgs.destination('B', factionB))

		const toA: SM.PlayerId[] = []
		const toB: SM.PlayerId[] = []
		for (const [playerId, sw] of swaps) {
			if (sw.toTeam === 'A') toA.push(playerId)
			else toB.push(playerId)
		}

		const parts = [
			...(toA.length > 0 ? [h.ctx.tr.text(CMD_Msgs.swapsToDestination(toA.length, destA))] : []),
			...(toB.length > 0 ? [h.ctx.tr.text(CMD_Msgs.swapsToDestination(toB.length, destB))] : []),
		]
		const header = h.ctx.tr.text(CMD_Msgs.swapsSummary(parts))

		if (swaps.size <= 8) {
			const teamsStateRes = await h.ctx.squadRcon.teams.get(h.ctx)
			const players = teamsStateRes.code === 'ok' ? teamsStateRes.players : []
			const getName = (playerId: SM.PlayerId) => SM.PlayerIds.find(players, (p) => p.ids, playerId)?.ids.username ?? playerId
			const lines = [header]
			if (toA.length > 0) {
				lines.push('\n' + h.ctx.tr.text(CMD_Msgs.swapsToDestinationHeading(destA)))
				for (const id of toA) lines.push(getName(id))
			}
			if (toB.length > 0) {
				lines.push('\n' + h.ctx.tr.text(CMD_Msgs.swapsToDestinationHeading(destB)))
				for (const id of toB) lines.push(getName(id))
			}
			await h.reply(lines.join('\n'))
		} else {
			await h.reply(header)
		}
		return { code: 'ok' }
	},

	clearSwaps: async (h) => {
		// what's queued is only settled once the op is applied under the dispatch mutex, so the reply is driven by
		// the op's outcome rather than a pre-read of the state
		const errors = await Teamswaps.dispatchClearSwaps(h.ctx, h.user)
		if (errors.length > 0) {
			const err = errors[0] as TSW.OpError
			if (err.code === 'err:nothing-queued') {
				await h.reply(CMD_Msgs.noTeamswapsQueued())
				return { code: 'ok' }
			}
			if (err.code === 'err:currently-swapping' || err.code === 'err:pending-swap') {
				return await h.error('currently-swapping', h.ctx.tr.text(CMD_Msgs.swapInProgress()))
			}
			return await h.error('unexpected', h.ctx.tr.text(CMD_Msgs.clearSwapsFailed()))
		}
		await h.reply(CMD_Msgs.swapsCleared())
		return { code: 'ok' }
	},

	requestSwitch: async (h) => {
		const res = await SwitchRequests.requestSwitch(h.ctx, h.sender)
		switch (res.code) {
			case 'ok:switching':
				// the fire path already warned them (SRQ_Msgs.notifySwitched)
				return { code: 'ok' }
			case 'ok:queued':
				await h.reply(SRQ_Msgs.queued(res.position, cancelSwitchCommand()))
				return { code: 'ok' }
			case 'err:already-queued':
				await h.reply(SRQ_Msgs.alreadyQueued(res.position, cancelSwitchCommand()))
				return { code: 'ok' }
			case 'err:no-team':
				return await h.error('no-team', h.ctx.tr.text(SRQ_Msgs.noTeam()))
			case 'err:swap-pending':
				return await h.error('swap-pending', h.ctx.tr.text(SRQ_Msgs.swapPending()))
			default:
				assertNever(res)
		}
	},

	cancelSwitch: async (h) => {
		const res = await SwitchRequests.cancelSwitch(h.ctx, SM.PlayerIds.getPlayerId(h.sender.ids))
		await h.reply(res.code === 'ok' ? SRQ_Msgs.cancelled() : SRQ_Msgs.notQueued())
		return { code: 'ok' }
	},

	flag: async (h, args) => {
		if (!Battlemetrics.isEnabled()) return await h.error('battlemetrics-disabled', h.ctx.tr.text(CMD_Msgs.battlemetricsDisabled()))
		const target = args.player
		const flags = await Battlemetrics.getOrgFlags(h.ctx)
		const flagRes = await resolveFlagArg(h, flags, args.flag)
		if (flagRes.code !== 'ok') return flagRes.result

		const flagToUpdate = flagRes.flag
		const reason = args.reason?.trim()
		if (Settings.GLOBAL_SETTINGS.playerFlagsRequiringNote.includes(flagToUpdate.id) && !reason) {
			return await h.error(
				'note-required',
				h.ctx.tr.text(CMD_Msgs.flagNeedsReason(flagToUpdate.name, CMD.formatUsage('flag', Settings.GLOBAL_SETTINGS.commands.flag))),
			)
		}
		const targetIds = target.ids
		const bmPlayerData = await Battlemetrics.fetchSinglePlayerBmData(h.ctx, targetIds)
		if (!bmPlayerData) {
			return await h.error('not-in-battlemetrics', h.ctx.tr.text(CMD_Msgs.playerNotInBattlemetrics(targetIds.username)))
		}

		const auth = Battlemetrics.authForSteamId(h.ctx, h.sender.ids.steam)
		const res = await Battlemetrics.addPlayerFlags(h.ctx, auth, bmPlayerData.bmPlayerId, [flagToUpdate.id]).catch((err) => {
			if (Battlemetrics.isPersonalTokenRejected(err)) return { code: 'token-rejected' as const }
			throw err
		})
		if (res.code === 'token-rejected') return await h.error('bm-token-rejected', h.ctx.tr.text(CMD_Msgs.personalTokenRejected()))
		if (res.code === 'err:no-flags') return { code: 'ok' }
		if (res.code === 'player-already-has-flag') {
			return await h.error(res.code, h.ctx.tr.text(CMD_Msgs.flagAlreadyAssigned(targetIds.username, flagToUpdate.name)))
		}
		if (res.code === 'ok') {
			const note = BM.flagChangeNote({
				action: 'added',
				flagName: flagToUpdate.name,
				actor: `${h.sender.ids.username} (Steam ${h.sender.ids.steam})`,
				reason,
			})
			const noteAdded = await Battlemetrics.addPlayerNote(h.ctx, auth, bmPlayerData.bmPlayerId, note)
				.then(() => true)
				.catch((err) => {
					log.warn({ err, targetIds }, 'failed to post BM note after adding flag')
					return false
				})
			await Battlemetrics.invalidateAndRefetchPlayer(h.ctx, targetIds.eos)
			await h.reply(CMD_Msgs.flagAdded(flagToUpdate.name, targetIds.username, noteAdded))
			return { code: 'ok' }
		}
		assertNever(res)
	},

	removeFlag: async (h, args) => {
		if (!Battlemetrics.isEnabled()) return await h.error('battlemetrics-disabled', h.ctx.tr.text(CMD_Msgs.battlemetricsDisabled()))
		const target = args.player
		const flags = await Battlemetrics.getOrgFlags(h.ctx)
		const flagRes = await resolveFlagArg(h, flags, args.flag)
		if (flagRes.code !== 'ok') return flagRes.result

		const flagToRemove = flagRes.flag
		const bmPlayerData = await Battlemetrics.fetchSinglePlayerBmData(h.ctx, target.ids)
		if (!bmPlayerData) {
			return await h.error('not-in-battlemetrics', h.ctx.tr.text(CMD_Msgs.playerNotInBattlemetrics(target.ids.username)))
		}
		if (!bmPlayerData.flagIds.includes(flagToRemove.id)) {
			return await h.error('not-found', h.ctx.tr.text(CMD_Msgs.playerLacksFlag(target.ids.username, flagToRemove.name)))
		}

		const auth = Battlemetrics.authForSteamId(h.ctx, h.sender.ids.steam)
		const [status] = await Battlemetrics.removePlayerFlags(h.ctx, auth, bmPlayerData.bmPlayerId, [flagToRemove.id]).catch((err) => {
			if (Battlemetrics.isPersonalTokenRejected(err)) return ['token-rejected' as const]
			throw err
		})
		if (status === 'token-rejected') return await h.error('bm-token-rejected', h.ctx.tr.text(CMD_Msgs.personalTokenRejected()))
		if (status === 'already-removed') {
			return await h.error('already-removed', h.ctx.tr.text(CMD_Msgs.flagAlreadyRemoved(flagToRemove.name, target.ids.username)))
		}
		const note = BM.flagChangeNote({
			action: 'removed',
			flagName: flagToRemove.name,
			actor: `${h.sender.ids.username} (Steam ${h.sender.ids.steam})`,
			reason: args.reason?.trim(),
		})
		const noteAdded = await Battlemetrics.addPlayerNote(h.ctx, auth, bmPlayerData.bmPlayerId, note)
			.then(() => true)
			.catch((err) => {
				log.warn({ err, targetIds: target.ids }, 'failed to post BM note after removing flag')
				return false
			})
		await Battlemetrics.invalidateAndRefetchPlayer(h.ctx, target.ids.eos)
		await h.reply(CMD_Msgs.flagRemoved(flagToRemove.name, target.ids.username, noteAdded))
		return { code: 'ok' }
	},

	addNote: async (h, args) => {
		if (!Battlemetrics.isEnabled()) return await h.error('battlemetrics-disabled', h.ctx.tr.text(CMD_Msgs.battlemetricsDisabled()))
		const target = args.player
		const actor = {
			label: `${h.sender.ids.username} (Steam ${h.sender.ids.steam})`,
			appActor: ingameActor(h.sender),
			auth: Battlemetrics.authForSteamId(h.ctx, h.sender.ids.steam),
		}
		const res = await Battlemetrics.addNoteToPlayer(h.ctx, target.ids, args.note, actor).catch((err) => {
			if (Battlemetrics.isPersonalTokenRejected(err)) return 'token-rejected' as const
			log.warn({ err, targetIds: target.ids }, 'failed to add BM note')
			return 'failed' as const
		})
		if (res === 'token-rejected') return await h.error('bm-token-rejected', h.ctx.tr.text(CMD_Msgs.personalTokenRejected()))
		if (res === 'not-found') {
			return await h.error('not-in-battlemetrics', h.ctx.tr.text(CMD_Msgs.playerNotInBattlemetrics(target.ids.username)))
		}
		if (res === 'failed') return await h.error('bm-request-failed', h.ctx.tr.text(CMD_Msgs.noteFailed(target.ids.username)))
		await h.reply(CMD_Msgs.noteAdded(target.ids.username))
		return { code: 'ok' }
	},

	listFlags: async (h, args) => {
		if (!Battlemetrics.isEnabled()) return await h.error('battlemetrics-disabled', h.ctx.tr.text(CMD_Msgs.battlemetricsDisabled()))
		function formatFlagList(flags: BM.PlayerFlag[]) {
			if (flags.length === 0) {
				return 'none'
			}
			return Arr.paged(
				flags.map((f) => f.name),
				4,
			).map((g) => g.join('\n'))
		}
		const flags = await Battlemetrics.getOrgFlags(h.ctx)

		if (!args.player) {
			await h.reply(formatFlagList(flags))
			return { code: 'ok' }
		}

		const bmPlayerData = await Battlemetrics.fetchSinglePlayerBmData(h.ctx, args.player.ids)
		if (!bmPlayerData) {
			return await h.error('not-in-battlemetrics', h.ctx.tr.text(CMD_Msgs.playerNotInBattlemetrics(args.player.ids.username)))
		}
		const playerFlags = flags.filter((f) => bmPlayerData.flagIds.includes(f.id))

		await h.reply(formatFlagList(playerFlags))
		return { code: 'ok' }
	},

	// the only command a non-admin runs against admins, so the ping names who sent it and which team they are on
	pingAdmins: async (h, args) => {
		await SquadRcon.warnAllAdmins(h.ctx, CMD_Msgs.PingAdmins.ping(h.sender, args.message))
		await h.reply(CMD_Msgs.PingAdmins.confirmed())
		return { code: 'ok' }
	},

	warn: async (h, args) => {
		const target = args.player
		const targetId = SM.PlayerIds.getPlayerId(target.ids)
		const applied = CMD.applyResolvedReason('warn', args.shorthand, SquadServerActions.messageVars())
		const message = AMS.renderAppliedReason(applied)
		await SquadServerActions.warnPlayers(h.ctx, [targetId], message, ingameActor(h.sender), true, { reasonLabel: applied.label })
		// echo the exact delivered text so the admin sees what the player got (preset labels are embedded in it)
		await h.reply(CMD_Msgs.warned(target.ids.username, message))
		return { code: 'ok' }
	},

	stalk: async (h, args) => {
		const name = args.player.ids.username ?? SM.PlayerIds.getPlayerId(args.player.ids)
		const user = h.ctx.user
		// an in-game admin with no SLM account sees what the server they are on recorded
		const [serverIds, flags] = await Promise.all([
			user ? HistoryResolve.visibleServerIds({ ...h.ctx, user }) : [h.ctx.serverId],
			stalkFlagNames(h.ctx, args.player.ids),
		])
		const summary = await AdminIncidents.summary(h.ctx, {
			playerId: SM.PlayerIds.getPlayerId(args.player.ids),
			serverIds,
			since: Date.now() - STALK_DAYS * DAY_MS,
			recent: STALK_RECENT,
		})
		const flagsLine = flags && h.ctx.tr.text(flags.length > 0 ? CMD_Msgs.stalkFlags(flags.join(', ')) : CMD_Msgs.stalkNoFlags())
		const counted = AINC.COUNTED_KINDS.flatMap((kind) => {
			const n = summary.kinds[kind]
			return n ? [h.ctx.tr.text(AINC_Msgs.countOf(h.ctx.tr.text(AINC_Msgs.kindNames[kind]), n))] : []
		})
		if (counted.length === 0) {
			await h.reply([h.ctx.tr.text(CMD_Msgs.stalkNone(name, STALK_DAYS)), ...(flagsLine ? [flagsLine] : [])].join('\n'))
			return { code: 'ok' }
		}
		const lines = [h.ctx.tr.text(CMD_Msgs.stalkHead(name, STALK_DAYS, user ? 'all' : 'this', counted.join(', ')))]
		if (flagsLine) lines.push(flagsLine)
		const reasons = Object.entries(summary.reasons)
			.sort((a, b) => b[1] - a[1])
			.map(([reason, n]) => h.ctx.tr.text(AINC_Msgs.countOf(reason, n)))
		if (reasons.length > 0) lines.push(h.ctx.tr.text(CMD_Msgs.stalkReasons(reasons.join(', '))))
		const now = Date.now()
		for (const incident of summary.recent) {
			const action = [h.ctx.tr.text(AINC_Msgs.kindNames[incident.kind])]
			const reasonCounts = Object.entries(incident.reasons)
			for (const [reason, n] of reasonCounts) action.push(n > 1 ? `${reason} ${h.ctx.tr.text(AINC_Msgs.repeated(n))}` : reason)
			if (reasonCounts.length === 0 && incident.actionCount > 1) action.push(h.ctx.tr.text(AINC_Msgs.repeated(incident.actionCount)))
			const age = MsgFmt.formatIntervalApproxCompact(now - incident.startTime, h.ctx.tr.locale)
			const admins = incident.actors.map((a) => a.name).join(', ')
			lines.push(h.ctx.tr.text(CMD_Msgs.stalkEntry(age, action.join(' '), admins)))
		}
		const total = AINC.COUNTED_KINDS.reduce((sum, kind) => sum + (summary.kinds[kind] ?? 0), 0)
		if (total > summary.recent.length) lines.push(h.ctx.tr.text(CMD_Msgs.stalkMore(total - summary.recent.length)))
		await h.reply(lines.join('\n'))
		return { code: 'ok' }
	},

	listMessageShorthands: async (h) => {
		const shorthands = Settings.GLOBAL_SETTINGS.adminMessageShorthands
		if (shorthands.length === 0) {
			await h.reply(CMD_Msgs.noShorthandsConfigured())
			return { code: 'ok' }
		}
		// label + keywords + the actions each shorthand is set up for; the texts themselves are looked up at use time
		const actionsFor = (r: AMS.AdminMessageShorthand) =>
			AMS.ADMIN_ACTION_TYPE.options
				.filter((a) => r.actionTexts[a] !== undefined)
				.map((a) => h.ctx.tr.text(AMS_Msgs.actionNames[a]))
				.join(', ')
		const entries = shorthands.map((r) => {
			const head = `${r.label} (${r.keywords.join(', ')})`
			return `${head}\n${actionsFor(r)}`
		})
		// each shorthand is a 2-line block (label, then its actions); blank line between blocks
		await h.reply(Arr.paged(entries, 3).map((g) => g.join('\n\n')))
		return { code: 'ok' }
	},

	warnSquad: async (h, args) => {
		const { squad, players } = args.squad
		if (players.length === 0) return await h.error('empty-squad', h.ctx.tr.text(CMD_Msgs.squadHasNoPlayers(squad.squadName)))
		const targetIds = players.map((p) => SM.PlayerIds.getPlayerId(p.ids))
		const applied = CMD.applyResolvedReason('warn', args.shorthand, SquadServerActions.messageVars({ squadName: squad.squadName }))
		// squad warns carry the same @Squad tag the web squad warn box prepends
		const message = AMS.renderAppliedReason(applied, { audienceTag: SM.squadWarnTag(squad) })
		await SquadServerActions.warnPlayers(h.ctx, targetIds, message, ingameActor(h.sender), true, {
			reasonLabel: applied.label,
			audience: { type: 'squad', squad: { teamId: squad.teamId, squadId: squad.squadId, squadName: squad.squadName } },
		})
		const currentMatch = await MatchHistory.requireCurrentMatch(h.ctx)
		const squadLabel = SM.squadAdminLabel(squad, MH.getTeamFaction(currentMatch, args.squad.teamId))
		await h.reply(CMD_Msgs.warnedSquad(squadLabel, message))
		return { code: 'ok' }
	},

	kill: async (h, args) => {
		const g = await requireReasonGuard(h, 'kill', !!args.shorthand)
		if (g) return g
		const target = args.player
		const applied = args.shorthand && CMD.applyResolvedReason('kill', args.shorthand, SquadServerActions.messageVars())
		// the kill notify delivers the rendered reason verbatim (see h.ctx.tr.warn(SM_Msgs.notifyKilled()))
		const reason = applied && AMS.renderAppliedReason(applied)
		await SquadServerActions.killPlayersAction(
			h.ctx,
			[SM.PlayerIds.getPlayerId(target.ids)],
			ingameActor(h.sender),
			true,
			reason,
			applied?.label,
		)
		await h.reply(CMD_Msgs.killedPlayer(target.ids.username, applied?.label))
		return { code: 'ok' }
	},

	killSquad: async (h, args) => {
		const { squad, players } = args.squad
		if (players.length === 0) return await h.error('empty-squad', h.ctx.tr.text(CMD_Msgs.squadHasNoPlayers(squad.squadName)))
		const g = await requireReasonGuard(h, 'kill', !!args.shorthand)
		if (g) return g
		const targetIds = players.map((p) => SM.PlayerIds.getPlayerId(p.ids))
		const applied =
			args.shorthand && CMD.applyResolvedReason('kill', args.shorthand, SquadServerActions.messageVars({ squadName: squad.squadName }))
		const reason = applied && AMS.renderAppliedReason(applied)
		await SquadServerActions.killPlayersAction(h.ctx, targetIds, ingameActor(h.sender), true, reason, applied?.label)
		await h.reply(CMD_Msgs.killedSquad(squadSubjectLabel(h, squad.squadName, players.length), applied?.label))
		return { code: 'ok' }
	},

	removeFromSquad: async (h, args) => {
		const target = args.player
		if (target.squadId == null) return await h.error('not-in-squad', h.ctx.tr.text(CMD_Msgs.playerNotInSquad(target.ids.username)))
		const g = await requireReasonGuard(h, 'remove-from-squad', !!args.shorthand)
		if (g) return g
		const applied = args.shorthand && CMD.applyResolvedReason('remove-from-squad', args.shorthand, SquadServerActions.messageVars())
		await SquadServerActions.removePlayersFromSquad(
			h.ctx,
			[SM.PlayerIds.getPlayerId(target.ids)],
			ingameActor(h.sender),
			true,
			applied || undefined,
		)
		await h.reply(CMD_Msgs.removedFromSquad(target.ids.username, applied?.label))
		return { code: 'ok' }
	},

	disbandSquad: async (h, args) => {
		const g = await requireReasonGuard(h, 'disband-squad', !!args.shorthand)
		if (g) return g
		const { squad, teamLabel } = args.squad
		const applied =
			args.shorthand &&
			CMD.applyResolvedReason('disband-squad', args.shorthand, SquadServerActions.messageVars({ squadName: squad.squadName }))
		await SquadServerActions.disbandSquadAction(h.ctx, args.squad.teamId, squad.squadId, ingameActor(h.sender), applied || undefined)
		await h.reply(CMD_Msgs.disbandedSquad(squad.squadName, teamLabel, applied?.label))
		return { code: 'ok' }
	},

	demoteCommander: async (h, args) => {
		const g = await requireReasonGuard(h, 'demote-commander', !!args.shorthand)
		if (g) return g
		const target = args.player
		const applied = args.shorthand && CMD.applyResolvedReason('demote-commander', args.shorthand, SquadServerActions.messageVars())
		await SquadServerActions.demoteCommanderAction(
			h.ctx,
			SM.PlayerIds.getPlayerId(target.ids),
			ingameActor(h.sender),
			true,
			applied || undefined,
		)
		await h.reply(CMD_Msgs.demoted(target.ids.username, applied?.label))
		return { code: 'ok' }
	},

	broadcast: async (h, args) => {
		const applied = CMD.applyResolvedReason('broadcast', args.shorthand, SquadServerActions.messageVars())
		const message = AMS.renderAppliedReason(applied)
		await SquadRcon.broadcast(h.ctx, message)
		return { code: 'ok' }
	},

	kick: async (h, args) => {
		return await executeKick(h, [args.player], args.shorthand, !args.uncounted, args.player.ids.username)
	},

	kickSquad: async (h, args) => {
		const { squad, players } = args.squad
		if (players.length === 0) return await h.error('empty-squad', h.ctx.tr.text(CMD_Msgs.squadHasNoPlayers(squad.squadName)))
		return await executeKick(
			h,
			players,
			args.shorthand,
			!args.uncounted,
			squadSubjectLabel(h, squad.squadName, players.length),
			squad.squadName,
		)
	},

	timeout: async (h, args) => {
		return await executeTimeout(h, [args.player], args.duration, args.shorthand, !args.uncounted, args.player.ids.username)
	},

	timeoutSquad: async (h, args) => {
		const { squad, players } = args.squad
		if (players.length === 0) return await h.error('empty-squad', h.ctx.tr.text(CMD_Msgs.squadHasNoPlayers(squad.squadName)))
		return await executeTimeout(
			h,
			players,
			args.duration,
			args.shorthand,
			!args.uncounted,
			squadSubjectLabel(h, squad.squadName, players.length),
			squad.squadName,
		)
	},

	clearTimeout: async (h, args) => {
		const denyRes = await Rbac.tryDenyPermissionsForPlayer({ ...h.ctx }, SM.Grants.anyTimeout(h.ctx.serverId))
		if (denyRes) return await h.error('permission-denied', h.ctx.tr.text(RBAC_Msgs.permissionDenied(denyRes)))

		// the target may be offline, so match against players holding active timeouts rather than the roster
		const active = Timeouts.listActiveTimeouts(h.ctx)
		const token = args.player
		let matches = active.filter((t) => t.playerId === token || t.steamId?.toString() === token)
		if (matches.length === 0) {
			const lower = token.toLowerCase()
			matches = active.filter((t) => (t.username ?? '').toLowerCase().includes(lower))
		}
		const matchedPlayerIds = new Set(matches.map((t) => t.playerId))
		// a player can hold more than one timeout row, but they are one thing to pick, named by the player id the
		// token is matched against first
		const distinct = [...new Map(active.map((t) => [t.playerId, t] as const)).values()]
		const timeoutChoices = (timeouts: typeof distinct) => timeouts.map((t) => ({ tokens: [t.playerId], label: t.username ?? t.playerId }))
		if (matchedPlayerIds.size === 0) {
			return await h.nearMiss('player', {
				msg: h.ctx.tr.text(CMD_Msgs.noTimeoutMatch(token)),
				typed: token,
				cause: 'no-match',
				choices: timeoutChoices(Str.nearestBy(token, distinct, (t) => t.username ?? '', CMD.MAX_CHOICES)),
			})
		}
		if (matchedPlayerIds.size > 1) {
			return await h.nearMiss('player', {
				msg: `${matchedPlayerIds.size} timed-out players match "${token}"`,
				typed: token,
				cause: 'ambiguous',
				choices: timeoutChoices(distinct.filter((t) => matchedPlayerIds.has(t.playerId)).slice(0, CMD.MAX_CHOICES)),
			})
		}
		for (const timeout of matches) {
			await Timeouts.cancelTimeout(h.ctx, { timeoutId: timeout.id, actor: ingameActor(h.sender), serverCtx: h.ctx })
		}
		await h.reply(CMD_Msgs.timeoutsCancelled(matches.length, matches[0].username ?? token))
		return { code: 'ok' }
	},

	requestLayer: async (h, args) => {
		const source = await resolveChatOwner(h)
		const res = await LayerQueue.addBackburnerRequestFromChat(h.ctx, {
			source,
			filter: args.request.filter,
			requestFilters: args.filters?.filters,
		})
		switch (res.code) {
			case 'err:permission-denied':
				return await h.error('permission-denied', h.ctx.tr.text(RBAC_Msgs.permissionDenied(res)))
			case 'err:no-solutions':
				return await h.error('no-solutions', h.ctx.tr.text(BB_Msgs.noSolutions(args.request.parts.join(' '))))
			case 'err:invalid-filter':
				return await h.error('invalid-filter', res.msg)
			case 'err:backburner-full':
				return await h.error('backburner-full', h.ctx.tr.text(BB_Msgs.backburnerFull(res.max)))
			case 'ok': {
				const ownCount = BB.ownedItems(LayerQueue.getSavedBackburner(h.ctx), source).length
				await h.reply(BB_Msgs.added([...args.request.parts, ...(args.filters?.names ?? [])], ownCount, res.evicted.length))
				if (res.skippedRequestFilters.length > 0) await h.reply(BB_Msgs.requestFiltersSkipped(res.skippedRequestFilters))
				return { code: 'ok' }
			}
			default:
				assertNever(res)
		}
	},

	listLayerRequests: async (h) => {
		const items = LayerQueue.getSavedBackburner(h.ctx)
		if (items.length === 0) {
			await h.reply(BB_Msgs.empty())
			return { code: 'ok' }
		}
		const owner = await resolveChatOwner(h)
		const pages = Arr.paged(BB.getLayerRequestSummary(h.ctx.tr, items, LayerQueue.backburnerFilterName, owner), 4).map((page) =>
			page.join('\n'),
		)
		for (const page of pages) await h.reply(page)
		return { code: 'ok' }
	},

	removeLayerRequest: async (h, args) => {
		const items = LayerQueue.getSavedBackburner(h.ctx)
		const owner = await resolveChatOwner(h)
		let target: BB.BackburnerItem | undefined
		if (args.number !== undefined) {
			target = items[args.number - 1]
			if (!target) return await h.error('not-found', h.ctx.tr.text(CMD_Msgs.noLayerRequestNumber(args.number)))
		} else {
			const own = BB.ownedItems(items, owner)
			target = own[own.length - 1]
			if (!target) return await h.error('not-found', h.ctx.tr.text(CMD_Msgs.noLayerRequests()))
		}
		if (!BB.sameOwner(target.source, owner)) {
			// removing someone else's request needs queue:write
			const denyRes = await Rbac.tryDenyPermissionsForPlayer(h.ctx, RBAC.perm('queue:write', { serverId: h.ctx.serverId }))
			if (denyRes) return await h.error('permission-denied', h.ctx.tr.text(RBAC_Msgs.permissionDenied(denyRes)))
		}
		await LayerQueue.removeBackburnerRequestsFromChat(h.ctx, { itemIds: [target.itemId], source: owner })
		await h.reply(BB_Msgs.removed(BB.describeTemplate(h.ctx.tr, target.filter, LayerQueue.backburnerFilterName)))
		return { code: 'ok' }
	},
}

async function reportStartVote(h: HandlerCtx, res: Awaited<ReturnType<typeof Vote.startVote>>): Promise<HandlerResult> {
	switch (res.code) {
		case 'ok':
			return { code: 'ok' }
		case 'err:rcon':
			throw new Error('RCON error')
		case 'err:invalid-item-type':
		case 'err:public-vote-not-first':
		case 'err:vote-not-allowed':
		case 'err:item-not-found':
		case 'err:vote-in-progress':
		case 'err:editing-in-progress':
		case 'err:too-few-choices':
		case 'err:too-many-choices':
		case 'err:choice-too-long':
		case 'err:duplicate-choice':
			return await h.error('vote-error', res.msg)
		default:
			assertNever(res)
	}
}

// how the cancel command is named back to a queued player, read from live config so a renamed trigger or prefix
// stays accurate (stored trigger strings carry their prefix)
function cancelSwitchCommand(): string {
	const trigger = CMD.primaryTrigger(Settings.GLOBAL_SETTINGS.commands.cancelSwitch)
	return trigger ? CMD.triggerString(trigger) : 'the cancel command'
}

// the sender's identity for backburner ownership checks: their steam id plus their linked account, when one
// exists (GUI-created items only carry a discordId)
async function resolveChatOwner(h: HandlerCtx): Promise<USR.GuiOrChatUserId> {
	const steamId = h.sender.ids.steam!
	const linked = await Users.findUserBySteam64Id(h.ctx, BigInt(steamId))
	return { steamId, discordId: linked?.discordId }
}

// enforces the per-action "require a reason" setting; returns the error handler-result to short-circuit, or null
async function requireReasonGuard(h: HandlerCtx, action: AMS.AdminActionType, hasReason: boolean): Promise<HandlerResult | null> {
	const rr = SquadServerActions.reasonRequirementError(action, hasReason)
	return rr ? await h.error('reason-required', rr.msg) : null
}

function squadSubjectLabel(h: HandlerCtx, squadName: string, playerCount: number) {
	return h.ctx.tr.text(CMD_Msgs.squadSubject(squadName, playerCount))
}

async function executeKick(
	h: HandlerCtx,
	targets: SM.Player[],
	resolvedReason: CMD.ResolvedReasonArg | undefined,
	counted: boolean,
	subjectLabel: string,
	squadName?: string,
): Promise<HandlerResult> {
	const g = await requireReasonGuard(h, 'kick', !!resolvedReason)
	if (g) return g
	const reason =
		resolvedReason &&
		CMD.applyResolvedReason('kick', resolvedReason, SquadServerActions.messageVars(squadName ? { squadName } : undefined))
	await SquadServerActions.kickPlayersAction(
		h.ctx,
		targets.map((t) => SM.PlayerIds.getPlayerId(t.ids)),
		ingameActor(h.sender),
		counted,
		reason || undefined,
	)
	await h.reply(CMD_Msgs.kicked(subjectLabel, reason?.label))
	return { code: 'ok' }
}

// shared by the timeout commands and the fixed-duration timeout aliases
async function executeTimeout(
	h: HandlerCtx,
	targets: SM.RecentPlayer[],
	durationMs: number,
	resolvedReason: CMD.ResolvedReasonArg | undefined,
	counted: boolean,
	subjectLabel: string,
	squadName?: string,
): Promise<HandlerResult> {
	const g = await requireReasonGuard(h, 'timeout', !!resolvedReason)
	if (g) return g
	const denyRes = await Rbac.tryDenyPermissionsForPlayer(h.ctx, SM.Grants.satisfyingTimeout(h.ctx.serverId, durationMs))
	if (denyRes) return await h.error('permission-denied', h.ctx.tr.text(RBAC_Msgs.permissionDenied(denyRes)))
	const vars = SquadServerActions.messageVars({
		duration: ZodUtils.formatHumanTime(durationMs),
		...(squadName ? { squadName } : {}),
	})
	const reason = resolvedReason && CMD.applyResolvedReason('timeout', resolvedReason, vars)
	const skipped: string[] = []
	let lastErrMsg = ''
	for (const target of targets) {
		const res = await Timeouts.kickWithTimeout(h.ctx, { target, durationMs, actor: ingameActor(h.sender), counted, reason })
		if (res.code === 'err:already-timed-out') {
			skipped.push(target.ids.username ?? SM.PlayerIds.getPlayerId(target.ids))
			lastErrMsg = res.msg
		}
	}
	if (skipped.length === targets.length) {
		return await h.error(
			'already-timed-out',
			targets.length === 1 ? lastErrMsg : h.ctx.tr.text(CMD_Msgs.allAlreadyTimedOut(targets.length)),
		)
	}
	await h.reply(
		[
			h.ctx.tr.text(CMD_Msgs.timedOut(subjectLabel, ZodUtils.formatHumanTime(durationMs), reason?.label)),
			...(skipped.length > 0 ? [h.ctx.tr.text(CMD_Msgs.timeoutsSkipped(skipped))] : []),
		].join('\n'),
	)
	return { code: 'ok' }
}

async function toggleSlmUpdates(h: HandlerCtx, disabled: boolean): Promise<HandlerResult> {
	const reason = disabled ? ({ type: 'manual', by: SquadServer.actorFromUser(h.ctx, h.user) } as const) : null
	await LayerQueue.toggleUpdatesToSquadServer({ ctx: h.ctx, input: { disabled: reason } })
	return { code: 'ok' }
}
