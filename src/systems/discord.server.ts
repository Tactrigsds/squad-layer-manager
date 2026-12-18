import * as D from 'discord.js'

import { IsolatedSubject } from '@/lib/isolated-subject'
import { formatVersion } from '@/lib/versioning.ts'
import { z } from '@/lib/zod'
import * as ZodUtils from '@/lib/zod-utils'
import * as AppEvents from '@/models/app-events.models'
import * as CS from '@/models/context-shared.models'
import { toNormalizedEmoji } from '@/models/discord.models'
import type * as USR from '@/models/users.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import * as Env from '@/server/env'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as AppEventsSys from '@/systems/app-events.server'
import * as CleanupSys from '@/systems/cleanup.server'

export const DiscordUserSchema = z.object({
	id: z.string().transform(BigInt),
	username: z.string(),
	// global_name: z.string(),
	// discriminator: z.string(),
	avatar: z.string().nullable(),
	// locale: z.string(),
	// flags: z.number(),
	// premium_type: z.number(),
	// public_flags: z.number(),
})

export type AccessToken = {
	access_token: string
	token_type: string
}

const module = initModule('discord')
let log!: CS.Logger
const orpcBase = getOrpcBase(module)

// Settles once setup knows whether there is a bot: with the logged-in client, or with null when the integration is
// off. Anything reaching discord awaits it, since boot runs other systems alongside the login. Rejects when the login
// fails, which fails boot as well.
const clientReady = Promise.withResolvers<D.Client | null>()
clientReady.promise.catch(() => {})

// resolved once at setup; null when the integration is disabled or the guild couldn't be fetched
let homeGuildName: string | null = null
export function getHomeGuildName() {
	return homeGuildName
}

const envBuilder = Env.getEnvBuilder({ ...Env.groups.general, ...Env.groups.discord })
let ENV!: ReturnType<typeof envBuilder>

// home-guild membership/role changes that affect rbac, for consumers (rbac.server) to invalidate on. 'member' =
// one member's roles/membership changed (targeted); 'role-deleted' = every holder lost that role. Creating or editing a
// role changes nobody's role ids, which is all rbac reads, so neither is announced.
export type GuildRbacEvent = { type: 'member'; discordId: bigint } | { type: 'role-deleted'; roleId: bigint }
export const guildRbacEvents$ = new IsolatedSubject<GuildRbacEvent>()

// a role's colour or position changed, which can change the name colour of everyone holding it
export const roleDisplayChanged$ = new IsolatedSubject<void>()

// What happens to messages people post in the home guild: one arriving, being edited, or being deleted. Silent when
// the bot could not get the Message Content intent (see readsMessageContent). An edit includes discord adding a link
// preview, which leaves the content as it was. An edited message arrives partial when discord.js no longer holds it,
// and a partial has no content or author until it is fetched, which costs a REST call the consumer decides to spend.
export type MessageEvent =
	| { type: 'posted'; message: D.Message }
	| { type: 'edited'; message: D.Message | D.PartialMessage }
	| { type: 'deleted'; messageId: string }
export const messageEvents$ = new IsolatedSubject<MessageEvent>()

// whether the portal granted the privileged Message Content intent, which messages$ depends on. Null until the bot
// has logged in, and for good with the integration off.
let messageContent: boolean | null = null
export function readsMessageContent() {
	return messageContent
}

const BASE_INTENTS = [D.GatewayIntentBits.Guilds, D.GatewayIntentBits.GuildMembers]
const MESSAGE_INTENTS = [...BASE_INTENTS, D.GatewayIntentBits.GuildMessages, D.GatewayIntentBits.MessageContent]

// Every message in every channel the bot can see is cached by default, 200 per channel, and only an edit arriving soon
// after the post reads one back. Older edits arrive partial instead.
const MESSAGE_CACHE_PER_CHANNEL = 20
const MESSAGE_SWEEP = { interval: 10 * 60, lifetime: 30 * 60 }

async function login(intents: D.GatewayIntentBits[]) {
	const loggingIn = new D.Client({
		intents,
		// partial messages, so an edit or deletion of one discord.js no longer holds in its cache still arrives
		partials: [D.Partials.Message],
		makeCache: D.Options.cacheWithLimits({ ...D.Options.DefaultMakeCacheSettings, MessageManager: MESSAGE_CACHE_PER_CHANNEL }),
		sweepers: { ...D.Options.DefaultSweeperSettings, messages: MESSAGE_SWEEP },
	})
	try {
		await new Promise((resolve, reject) => {
			loggingIn.once('ready', resolve)
			loggingIn.once('error', reject)
			// a login failure that doesn't surface as an 'error' event would otherwise reject unobserved; route it to the connect promise
			loggingIn.login(ENV.DISCORD_BOT_TOKEN).catch(reject)
		})
	} catch (err) {
		await loggingIn.destroy()
		throw err
	}
	return loggingIn
}

// Message Content is privileged: the login fails outright unless it is switched on in the developer portal. What
// needs it is optional, so an install that has not switched it on logs in again without it.
async function loginWithBestIntents() {
	try {
		const client = await login(MESSAGE_INTENTS)
		messageContent = true
		return client
	} catch (err) {
		if (!isDisallowedIntents(err)) throw err
		log.warn(
			'Message Content Intent is off for the bot in the discord developer portal, so SLM cannot read messages in your discord server; logging in without it',
		)
		const client = await login(BASE_INTENTS)
		messageContent = false
		return client
	}
}

// the gateway closing on a privileged intent the portal has not granted. @discordjs/ws rejects the login with a plain
// Error for it, and discord.js has a code of its own for the same thing
function isDisallowedIntents(err: unknown) {
	if (err instanceof D.DiscordjsError) return err.code === D.DiscordjsErrorCodes.DisallowedIntents
	return err instanceof Error && err.message === 'Used disallowed intents'
}

export async function setup() {
	log = module.getLogger()
	ENV = envBuilder()
	if (!ENV.DISCORD_ENABLED) {
		log.info('Discord integration is off (DISCORD_ENABLED=false); users resolve from the db and guild roles go unread')
		clientReady.resolve(null)
		return
	}
	let client: D.Client
	try {
		client = await loginWithBestIntents()
	} catch (err) {
		clientReady.reject(err)
		throw err
	}
	clientReady.resolve(client)

	// everything SLM resolves (members, roles, emojis) is scoped to the home guild, so an install in any other
	// one serves nobody and leaves the app with a presence no one here manages. Leave on sight, and sweep what
	// we're already in: the app may have been added elsewhere before this check existed.
	client.on('guildCreate', (guild) => void leaveForeignGuild(guild))
	await Promise.all(client.guilds.cache.map((guild) => leaveForeignGuild(guild)))

	const res = await fetchGuild(ENV.DISCORD_HOME_GUILD_ID)
	if (res.code !== 'ok') {
		// the bot can only fetch guilds it's a member of, so UnknownGuild here means the SLM application
		// hasn't been added to the configured guild (as opposed to a transient/permissions failure)
		if (res.errCode === D.RESTJSONErrorCodes.UnknownGuild) {
			const app = await client.application?.fetch().catch(() => null)
			const appName = app?.name ?? client.user?.username ?? 'unknown'
			log.fatal(
				{ appName, homeDiscordGuildId: ENV.DISCORD_HOME_GUILD_ID },
				'The Discord application is not installed in the configured guild. Invite the bot to that server and restart SLM.',
			)
			process.exit(1)
		}
		throw new Error(`Could not find Discord server ${ENV.DISCORD_HOME_GUILD_ID}`)
	}
	homeGuildName = res.guild.name

	await res.guild.commands.set(Object.entries(SLASH_COMMANDS).map(([name, command]) => ({ name, description: command.description })))
	client.on('interactionCreate', (interaction) => void handleInteraction(interaction))

	const homeGuildId = ENV.DISCORD_HOME_GUILD_ID.toString()
	client.on('messageCreate', (message) => {
		if (message.guildId === homeGuildId && !message.author.bot) messageEvents$.next({ type: 'posted', message })
	})
	client.on('messageUpdate', (_old, updated) => {
		if (updated.guildId !== homeGuildId || (!updated.partial && updated.author.bot)) return
		messageEvents$.next({ type: 'edited', message: updated })
	})
	client.on('messageDelete', (message) => {
		if (message.guildId === homeGuildId) messageEvents$.next({ type: 'deleted', messageId: message.id })
	})
	client.on('messageDeleteBulk', (messages) => {
		for (const message of messages.values()) {
			if (message.guildId === homeGuildId) messageEvents$.next({ type: 'deleted', messageId: message.id })
		}
	})
	client.on('guildMemberUpdate', (oldMember, newMember) => {
		if (newMember.guild.id !== homeGuildId) return
		// only roles matter for rbac; nickname/avatar edits don't change permissions
		const rolesChanged =
			oldMember.roles.cache.size !== newMember.roles.cache.size || newMember.roles.cache.some((_, id) => !oldMember.roles.cache.has(id))
		if (rolesChanged) guildRbacEvents$.next({ type: 'member', discordId: BigInt(newMember.id) })
	})
	client.on('guildMemberAdd', (member) => {
		notAMember.delete(`${member.guild.id}:${member.id}`)
		if (member.guild.id === homeGuildId) guildRbacEvents$.next({ type: 'member', discordId: BigInt(member.id) })
	})
	client.on('guildMemberRemove', (member) => {
		if (member.guild.id === homeGuildId) guildRbacEvents$.next({ type: 'member', discordId: BigInt(member.id) })
	})
	client.on('roleUpdate', (prev, role) => {
		if (role.guild.id !== homeGuildId) return
		if (prev.color !== role.color || prev.position !== role.position) roleDisplayChanged$.next()
	})
	client.on('roleDelete', (role) => {
		if (role.guild.id !== homeGuildId) return
		guildRbacEvents$.next({ type: 'role-deleted', roleId: BigInt(role.id) })
		roleDisplayChanged$.next()
	})

	return res
}

// how long to wait for graceful shutdown before forcing the exit
const RESTART_FORCE_EXIT_TIMEOUT = 10_000

type SlashCommandCtx = C.Db & USR.Ctx.Id & CS.AbortSignal
type SlashCommand = {
	description: string
	// what the discord user running it needs, checked before `run`
	access: RBAC.Access
	run: (ctx: SlashCommandCtx, interaction: D.ChatInputCommandInteraction) => Promise<void>
}

// the slash commands registered in the home guild
const SLASH_COMMANDS: Record<string, SlashCommand> = {
	'restart-slm': {
		description: 'Kill the SLM process so its container manager restarts it',
		access: RBAC.Access.req(RBAC.perm('admin:restart-slm')),
		run: restartSlm,
	},
}

async function handleInteraction(interaction: D.Interaction) {
	if (!interaction.isChatInputCommand()) return
	const command = SLASH_COMMANDS[interaction.commandName]
	if (!command) return
	try {
		const ctx = DB.withDb({
			...CS.init(),
			user: { discordId: BigInt(interaction.user.id) },
			// TODO is this the best we can do?
			signal: CleanupSys.shutdownSignal,
		})
		const req = RBAC.Access.resolve(command.access, undefined)
		if (req) {
			// dynamic import: rbac.server statically imports this module
			const Rbac = await import('@/systems/rbac.server')
			const denyRes = await Rbac.tryDenyPermissionsForUser(ctx, req)
			if (denyRes) {
				await interaction.reply({
					content: `You are not authorized to run /${interaction.commandName}. Missing: ${denyRes.failures.join(', ')}`,
					flags: D.MessageFlags.Ephemeral,
				})
				return
			}
		}
		await command.run(ctx, interaction)
	} catch (err) {
		log.error({ err }, 'Failed to handle %s command', interaction.commandName)
		if (interaction.isRepliable() && !interaction.replied) {
			await interaction.reply({ content: 'Something went wrong.', flags: D.MessageFlags.Ephemeral }).catch(() => {})
		}
	}
}

async function restartSlm(ctx: SlashCommandCtx, interaction: D.ChatInputCommandInteraction) {
	await interaction.reply({ content: 'Shutting down SLM. It should be restarted shortly.' })
	log.warn('restart-slm invoked by %s (%s), shutting down', interaction.user.username, interaction.user.id)
	AppEventsSys.persistAppEvent(
		ctx,
		AppEvents.create<AppEvents.AppRestarted>({
			type: 'SLM_APP_RESTARTED',
			actor: { type: 'slm-user', userId: ctx.user.discordId },
			serverId: null,
			matchId: null,
			causeId: null,
			version: formatVersion(ENV.PUBLIC_GIT_BRANCH, ENV.PUBLIC_GIT_SHA),
		}),
	)
	setTimeout(() => process.exit(1), RESTART_FORCE_EXIT_TIMEOUT)
	process.kill(process.pid, 'SIGTERM')
}

export async function getOauthUser(ctx: Partial<CS.AbortSignal>, token: AccessToken) {
	const fetchDiscordUserRes = await fetch('https://discord.com/api/users/@me', {
		headers: { Authorization: `${token.token_type} ${token.access_token}` },
		signal: ctx.signal,
	})
	if (!fetchDiscordUserRes.ok) {
		return Promise.resolve(null)
	}

	const data = await fetchDiscordUserRes.json()
	return DiscordUserSchema.parse(data)
}

const OauthConnectionsSchema = z.array(z.object({ type: z.string(), id: z.string(), verified: z.boolean() }))
const CONNECTIONS_TIMEOUT_MS = 5_000

// The steam accounts connected to the token's discord account. Unverified connections are left out: only a verified
// one proves the discord account owns the steam account. null whenever the answer can't be trusted to be complete,
// since the caller removes links missing from it. Never throws: sign-in must not depend on this.
export async function getOauthSteamIds(ctx: Partial<CS.AbortSignal>, token: AccessToken & { scope?: string }): Promise<bigint[] | null> {
	// discord leaves out a scope the user did not grant, and an empty list from a token without it would read as
	// every connection having been removed
	if (!token.scope?.split(' ').includes('connections')) {
		log.warn('Discord token lacks the connections scope (granted: %s), skipping the steam link sync', token.scope)
		return null
	}
	try {
		const timeout = AbortSignal.timeout(CONNECTIONS_TIMEOUT_MS)
		const res = await fetch('https://discord.com/api/users/@me/connections', {
			headers: { Authorization: `${token.token_type} ${token.access_token}` },
			signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
		})
		if (!res.ok) {
			log.warn('Failed to fetch discord connections: %s %s', res.status, res.statusText)
			return null
		}
		const parsed = OauthConnectionsSchema.safeParse(await res.json())
		if (!parsed.success) {
			log.warn({ err: parsed.error }, 'Discord returned connections in an unexpected shape')
			return null
		}
		const steamIds = new Set<bigint>()
		for (const conn of parsed.data) {
			if (conn.type !== 'steam') continue
			const steam = ZodUtils.Steam64IdSchema.safeParse(conn.id)
			if (!conn.verified || !steam.success) {
				log.info('Ignoring discord steam connection %s (verified: %s)', conn.id, conn.verified)
				continue
			}
			steamIds.add(BigInt(steam.data))
		}
		return [...steamIds]
	} catch (err) {
		log.warn({ err }, 'Failed to fetch discord connections')
		return null
	}
}

async function leaveForeignGuild(guild: D.Guild) {
	if (BigInt(guild.id) === ENV.DISCORD_HOME_GUILD_ID) return
	log.warn(
		'Leaving guild "%s" (%s): SLM only serves its configured home guild (DISCORD_HOME_GUILD_ID=%s)',
		guild.name,
		guild.id,
		ENV.DISCORD_HOME_GUILD_ID,
	)
	try {
		await guild.leave()
	} catch (err) {
		// the bot can't leave a guild it owns, and can't do much about it either
		log.error({ err }, 'Failed to leave guild "%s" (%s)', guild.name, guild.id)
	}
}

// Distinct from an ok result and from a failed lookup: an install running without discord resolves every user
// from the db, and callers report that as a fact about the install rather than as a per-lookup error.
export function isEnabled() {
	return ENV?.DISCORD_ENABLED ?? false
}

async function fetchGuild(guildId: bigint) {
	const client = await clientReady.promise
	if (!client) {
		return {
			code: 'err:disabled' as const,
			msg: 'discord integration disabled',
			err: 'discord integration disabled',
			errCode: undefined,
		}
	}
	try {
		const guild = await client.guilds.fetch(guildId.toString())
		return { code: 'ok' as const, guild }
	} catch (err) {
		log.warn({ err }, 'Failed to fetch guild with id %s', guildId)
		if (err instanceof D.DiscordAPIError) {
			return {
				code: 'err:discord' as const,
				msg: err.message,
				err: err.message,
				errCode: err.code,
			}
		}
		throw err
	}
}

type NotAMember = { code: 'err:not-a-member'; msg: string }

// Someone who has left the guild (or never joined) is looked up by every user build that names them: a REST round
// trip and a 404 each time. Remembered instead, and checked again once RECHECK_NOT_A_MEMBER_MS has passed. An entry
// is kept past that point so the check does not report the same person twice, and is dropped when they join.
const RECHECK_NOT_A_MEMBER_MS = 10 * 60 * 1000
const notAMember = new Map<string, { recheckAt: number }>()

// A snowflake carries its milliseconds since 2015 above bit 22. Ids SLM makes up for people who are not on discord,
// such as the tutorial's second admin, are smaller than that.
function isSnowflake(id: bigint) {
	return id >> 22n > 0n
}

export async function fetchMember(guildId: bigint, memberId: bigint) {
	const guildRes = await fetchGuild(guildId)
	if (guildRes.code !== 'ok') return guildRes
	if (!isSnowflake(memberId)) return { code: 'err:not-a-member', msg: `${memberId} is not a discord user id` } satisfies NotAMember

	const key = `${guildId}:${memberId}`
	const known = notAMember.get(key)
	if (known && known.recheckAt > Date.now()) {
		return { code: 'err:not-a-member', msg: `${memberId} is not a member of guild ${guildId}` } satisfies NotAMember
	}
	try {
		const member = await guildRes.guild.members.fetch(memberId.toString())
		notAMember.delete(key)
		return { code: 'ok' as const, member }
	} catch (err) {
		if (
			err instanceof D.DiscordAPIError &&
			(err.code === D.RESTJSONErrorCodes.UnknownMember || err.code === D.RESTJSONErrorCodes.UnknownUser)
		) {
			if (!known) log.info('Discord user %s is not a member of guild %s (%s)', memberId, guildId, err.message)
			notAMember.set(key, { recheckAt: Date.now() + RECHECK_NOT_A_MEMBER_MS })
			return { code: 'err:not-a-member', msg: `${memberId} is not a member of guild ${guildId}` } satisfies NotAMember
		}
		log.warn({ err }, 'Failed to fetch member with id %s', memberId)
		if (err instanceof D.DiscordAPIError) return { code: 'err:discord' as const, err: err.message, errCode: err.code }
		throw err
	}
}

// The role ids held by each of `memberIds`, for callers resolving many identities at once. Fetched in batches
// rather than one member at a time: the gateway takes up to 100 ids per request, and a member who has left the
// guild is simply absent from the result rather than failing the batch.
export async function fetchMembersRoles(memberIds: bigint[]): Promise<Map<bigint, string[]>> {
	const roles = new Map<bigint, string[]>()
	if (memberIds.length === 0) return roles
	const guildRes = await fetchGuild(ENV.DISCORD_HOME_GUILD_ID)
	if (guildRes.code !== 'ok') return roles

	const BATCH = 100
	for (let i = 0; i < memberIds.length; i += BATCH) {
		const batch = memberIds.slice(i, i + BATCH).map((id) => id.toString())
		try {
			const members = await guildRes.guild.members.fetch({ user: batch })
			for (const member of members.values()) roles.set(BigInt(member.id), [...member.roles.cache.keys()])
		} catch (err) {
			log.warn({ err }, 'Failed to fetch a batch of %d guild members', batch.length)
		}
	}
	return roles
}

export async function fetchGuildRoles() {
	const res = await fetchGuild(ENV.DISCORD_HOME_GUILD_ID)
	if (res.code !== 'ok') {
		return res
	}
	const rolesMap = await res.guild.roles.fetch()
	return { code: 'ok' as const, roles: Object.keys(rolesMap) }
}

// roles with display info, for the settings role-assignment picker
export async function listGuildRolesDetailed() {
	const res = await fetchGuild(ENV.DISCORD_HOME_GUILD_ID)
	if (res.code !== 'ok') return res
	const rolesMap = await res.guild.roles.fetch()
	const roles = [...rolesMap.values()]
		.filter((r) => r.id !== res.guild.id) // drop @everyone (its id equals the guild id)
		.sort((a, b) => b.position - a.position)
		.map((r) => ({ id: r.id, name: r.name, color: r.color === 0 ? null : r.hexColor }))
	return { code: 'ok' as const, roles }
}

// prefix search across all guild members (username/nickname), for the settings user-assignment picker
export async function searchGuildMembers(query: string, limit = 25) {
	const res = await fetchGuild(ENV.DISCORD_HOME_GUILD_ID)
	if (res.code !== 'ok') return res
	const membersMap = await res.guild.members.search({ query, limit })
	const members = [...membersMap.values()].map((m) => ({
		id: m.id,
		displayName: m.displayName,
		username: m.user.username,
		avatarUrl: m.displayAvatarURL({ size: 32 }),
	}))
	return { code: 'ok' as const, members }
}

// text-capable channels of the home guild, for the channel pickers. Announcement and thread-parent channels
// are included because a bot can post in them; voice, categories and stage channels are not.
export async function listGuildChannels() {
	const res = await fetchGuild(ENV.DISCORD_HOME_GUILD_ID)
	if (res.code !== 'ok') return res
	const channelMap = await res.guild.channels.fetch()
	const channels = [...channelMap.values()]
		.filter((c) => c !== null && c.isTextBased() && !c.isThread())
		.sort((a, b) => a.rawPosition - b.rawPosition)
		.map((c) => ({ id: c.id, name: c.name, categoryName: c.parent?.name ?? null }))
	return { code: 'ok' as const, channels }
}

/**
 * A rich embed, as discord renders it. `color` is 0xRRGGBB. An image attached to the same message is
 * referenced as `attachment://<file name>`.
 */
export type Embed = {
	// shown in small text above the title
	author?: { name: string }
	title?: string
	description?: string
	url?: string
	color?: number
	fields?: { name: string; value: string; inline?: boolean }[]
	image?: { url: string }
	thumbnail?: { url: string }
	footer?: { text: string }
	// ISO 8601
	timestamp?: string
}

export type MessageFile = { name: string; data: Uint8Array }

export type Message = { content?: string; embeds?: Embed[]; files?: MessageFile[] }

/**
 * Posts plain text to a channel as SLM. Needs the bot in the guild with Send Messages there, which is the usual
 * cause of an err:discord here; the id naming nothing reachable is the other.
 */
export async function postMessage(channelId: string, content: string) {
	return await sendMessage(channelId, { content })
}

/** `postMessage` for a message with embeds and files, which also need Embed Links and Attach Files in the channel. */
export async function sendMessage(channelId: string, message: Message) {
	const client = await clientReady.promise
	if (!client) return { code: 'err:disabled' as const, msg: 'discord integration disabled' }
	try {
		const channel = await client.channels.fetch(channelId)
		if (!channel?.isTextBased() || !channel.isSendable()) {
			return { code: 'err:not-postable' as const, msg: `channel ${channelId} is not one this bot can post to` }
		}
		const sent = await channel.send({
			content: message.content,
			embeds: message.embeds,
			files: message.files?.map(
				(file) =>
					new D.AttachmentBuilder(Buffer.from(file.data.buffer, file.data.byteOffset, file.data.byteLength), { name: file.name }),
			),
		})
		return { code: 'ok' as const, messageId: sent.id }
	} catch (err) {
		log.warn({ err }, 'Failed to post to channel %s', channelId)
		if (err instanceof D.DiscordAPIError) return { code: 'err:discord' as const, msg: err.message }
		throw err
	}
}

/**
 * Deletes a message SLM posted, for a caller cleaning up an announcement that has stopped being true.
 * A message already gone answers err:not-found rather than err:discord: for that caller it is the same
 * outcome as having deleted it.
 */
export async function deleteMessage(channelId: string, messageId: string) {
	const client = await clientReady.promise
	if (!client) return { code: 'err:disabled' as const, msg: 'discord integration disabled' }
	try {
		const channel = await client.channels.fetch(channelId)
		if (!channel?.isTextBased()) return { code: 'err:not-postable' as const, msg: `channel ${channelId} is not one this bot can reach` }
		await channel.messages.delete(messageId)
		return { code: 'ok' as const }
	} catch (err) {
		if (err instanceof D.DiscordAPIError) {
			if (err.code === D.RESTJSONErrorCodes.UnknownMessage) return { code: 'err:not-found' as const, msg: 'message no longer exists' }
			log.warn({ err }, 'Failed to delete message %s in channel %s', messageId, channelId)
			return { code: 'err:discord' as const, msg: err.message }
		}
		throw err
	}
}

export const orpcRouter = {
	getGuildEmojis: orpcBase.input(z.object({}).optional()).handler(async () => {
		const guildRes = await fetchGuild(ENV.DISCORD_HOME_GUILD_ID)
		if (guildRes.code !== 'ok') return []
		const guild = guildRes.guild
		let emojis = await guild.emojis.fetch()

		if (ENV.NODE_ENV === 'development') {
			emojis = guild.client.emojis.cache
		}
		return emojis.map((emoji) => toNormalizedEmoji(emoji))
	}),
}
