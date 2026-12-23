import * as dateFns from 'date-fns'

import type * as SchemaModels from '$root/drizzle/schema.models'
import * as Arr from '@/lib/array-utils'
import * as CD from '@/lib/ctx-def'
import { createLogMatcher, eventDef, type EventSchema, indexByCategory, matchLogIndexed } from '@/lib/log-parsing'
import * as Obj from '@/lib/object-utils'
import type { OneToManyMap } from '@/lib/one-to-many-map'
import * as Str from '@/lib/string-utils'
import { z } from '@/lib/zod'
import * as ZodUtils from '@/lib/zod-utils'
import type * as CS from '@/models/context-shared.models'
import type * as L from '@/models/layer.models'
import type * as MH from '@/models/match-history.models'
import { t } from '@/models/messages.models'
import * as SDoc from '@/models/schema-docs.models'
import type * as USR from '@/models/users.models'
import * as RBAC from '@/rbac.models'

export type SteamId = string
export type EosId = string

export const ServerRawInfoSchema = z.object({
	ServerName_s: z.string().default('Unknown'),
	MaxPlayers: z.int().nonnegative().default(0),
	PlayerCount_I: ZodUtils.ParsedIntSchema.default(0),
	PublicQueue_I: ZodUtils.ParsedIntSchema.default(0),
	PublicQueueLimit_I: ZodUtils.ParsedIntSchema.optional(),
	PlayerReserveCount_I: ZodUtils.ParsedIntSchema.optional(),
	ReservedQueue_I: ZodUtils.ParsedIntSchema.optional(),
	// MapName_s: z.string(),
	// GameMode_s: z.string(),
	// GameVersion_s: z.string(),
	// LICENSEDSERVER_b: z.boolean(),
	// PLAYTIME_I: ZodUtils.ParsedIntSchema.pipe(z.number().int().nonnegative()),
	// Flags_I: ZodUtils.ParsedIntSchema.pipe(z.number().int().nonnegative()),
	// MATCHHOPPER_s: z.string(),
	// MatchTimeout_d: z.number().int().nonnegative(),
	// SESSIONTEMPLATENAME_s: z.string(),
	// Password_b: z.boolean(),
	// CurrentModLoadedCount_I: ZodUtils.ParsedIntSchema.pipe(z.number().int().nonnegative()),
	// AllModsWhitelisted_b: z.boolean(),
	// Region_s: z.string(),
	// NextLayer_s: z.string().optional(),
	// TeamOne_s: z.string().optional(),
	// TeamTwo_s: z.string().optional(),
})

export type LayersStatus = {
	currentLayer: L.UnvalidatedLayer
	nextLayer: L.UnvalidatedLayer | null
}

export type ServerInfo = {
	name: string
	maxPlayerCount: number
	playerCount: number
	queueLength?: number
	maxQueueLength?: number
	/** slots only reserved-slot holders can take, counted within maxPlayerCount */
	reserveSlots?: number
	reserveQueueLength?: number
}

// currentLayer here is SLM's record of what is playing -- the current match -- rather than the rcon read, so it is
// null until the first match is recorded. nextLayer still comes from rcon.
export type LayersStatusExt = {
	currentLayer: L.UnvalidatedLayer | null
	nextLayer: L.UnvalidatedLayer | null
	currentMatch?: MH.MatchDetails
}

export type RconError = { code: 'err:rcon'; msg: string }

// there is no managed server for this id: it's disabled, broken, still booting, or was torn down by a fatal
// resource error. Every per-server endpoint can return this instead of throwing or (worse) going silent.
export type ServerNotLoaded = { code: 'err:server-not-loaded'; serverId: string; msg: string }
export function serverNotLoaded(serverId: string): ServerNotLoaded {
	return { code: 'err:server-not-loaded', serverId, msg: `Server "${serverId}" is not currently loaded` }
}
export function isServerNotLoaded(value: unknown): value is ServerNotLoaded {
	return typeof value === 'object' && value !== null && (value as ServerNotLoaded).code === 'err:server-not-loaded'
}

export type ServerInfoRes = { code: 'ok'; data: ServerInfo } | RconError
export type LayerStatusRes = { code: 'ok'; data: LayersStatus } | RconError
export type LayersStatusResExt = { code: 'ok'; data: LayersStatusExt } | RconError

export const TeamIdSchema = z.union([z.literal(1), z.literal(2)])
export type TeamId = z.infer<typeof TeamIdSchema>
export function oppositeTeamId(teamId: TeamId): TeamId {
	return teamId === 1 ? 2 : 1
}

export namespace PlayerIds {
	export type Fields = 'username' | 'steam' | 'eos' | 'playerController' | 'usernameNoTag' | 'epic'

	export type IdQuery<Required extends Fields = never> = { [k in Fields]?: string } & { [k in Required]: string }

	export function IdFields<F extends Fields>(...fields: F[]): z.ZodType<IdQuery<F>> {
		return z.object({
			username: Arr.includes(fields, 'username') ? z.string() : z.string().optional(),
			usernameNoTag: Arr.includes(fields, 'usernameNoTag') ? z.string() : z.string().optional(),
			steam: Arr.includes(fields, 'steam') ? z.string() : z.string().optional(),
			eos: Arr.includes(fields, 'eos') ? z.string() : z.string().optional(),
			epic: Arr.includes(fields, 'epic') ? z.string() : z.string().optional(),
			playerController: Arr.includes(fields, 'playerController') ? z.string() : z.string().optional(),
		}) as any
	}

	// The clan tag is whatever the in-game name carries ahead of the tagless name from the join log. Undefined when
	// the player has no tag, or when we never saw their join log and so can't tell.
	export function getTag(ids: { username?: string; usernameNoTag?: string }): string | undefined {
		const { username, usernameNoTag } = ids
		if (!username || !usernameNoTag || !username.endsWith(usernameNoTag)) return undefined
		return username.slice(0, username.length - usernameNoTag.length).trim() || undefined
	}

	// The name and clan tag these ids make known: '' for no tag, null when there is no tagless name to split on
	export function splitName(ids: { username: string; usernameNoTag?: string }): { name: string; tag: string | null } {
		const { username, usernameNoTag } = ids
		if (!usernameNoTag || !username.endsWith(usernameNoTag)) return { name: username, tag: null }
		return { name: usernameNoTag, tag: getTag(ids) ?? '' }
	}

	// RCON pads the gap between tag and name with one to three spaces, varying from poll to poll
	export function sameName(a: string, b: string): boolean {
		return a === b || collapseWhitespace(a) === collapseWhitespace(b)
	}

	// RCON reports a player by their tagless name alone until their clan tag loads, 5-30s after they join or a map
	// loads. True when `reported` is that tagless name and `known` carries a tag it leaves out.
	export function lacksKnownTag(known: { username?: string; usernameNoTag?: string }, reported: string): boolean {
		return getTag(known) !== undefined && sameName(reported, known.usernameNoTag!)
	}

	// The name to carry for a polled player, given the name and tagless name recorded for them earlier, or undefined
	// when the recorded tagless name no longer fits. A report missing the recorded tag keeps it: see lacksKnownTag.
	export function mergeRecordedName(
		recorded: { username: string; usernameNoTag: string },
		reported: string,
	): { username: string; usernameNoTag: string } | undefined {
		if (sameName(reported, recorded.username) || lacksKnownTag(recorded, reported)) return recorded
		if (reported.endsWith(recorded.usernameNoTag)) return { username: reported, usernameNoTag: recorded.usernameNoTag }
		return undefined
	}

	export const IdQuerySchema = IdFields()
	export const Schema = IdFields('eos', 'username')
	export type Schema = z.infer<typeof Schema>

	export function getPlayerId(ids: IdQuery<'eos'>) {
		return ids.eos
	}
	export function queryFromPlayerId(id: PlayerId): IdQuery<'eos'> {
		return { eos: id }
	}

	export type IdQueryOrPlayerId = IdQuery | PlayerId
	export type EosIdQueryOrPlayerId = IdQuery<'eos'> | PlayerId
	export function normalizeIdQuery(id: IdQueryOrPlayerId): IdQuery {
		return typeof id === 'string' ? queryFromPlayerId(id) : id
	}
	export function normalizeToPlayerId(id: EosIdQueryOrPlayerId): PlayerId {
		return typeof id === 'string' ? id : getPlayerId(id)
	}

	export type Type = z.infer<typeof Schema>

	// Machine-assigned ids. Two distinct players never share one, so agreement is proof of identity.
	const EXACT_PROPS = ['eos', 'steam', 'epic', 'playerController'] as const

	// Human-chosen names. Distinct players routinely share these, so agreement is only a hint and matching on
	// them requires opting in via MatchOpts.inexact.
	const INEXACT_PROPS = ['usernameNoTag', 'username'] as const

	// expected to be unique in a collection of PlayerIds. maybe playerController is unique too, not sure
	const UNIQUE_PROPS = ['steam', 'eos', 'epic'] as const

	// How you refer to a player anywhere a lookup can resolve it: a bare PlayerId, or a query carrying at least
	// one of EXACT_PROPS. A query holding only a username is not a Ref, so the compiler makes that caller pass
	// MatchOpts and face the ambiguity rather than silently resolving to nothing.
	export type Ref = PlayerId | IdQuery<'eos'> | IdQuery<'steam'> | IdQuery<'epic'> | IdQuery<'playerController'>

	// `inexact: true` is the only setting worth naming -- omit the argument for an exact lookup.
	export type MatchOpts = { inexact: true }

	// old signature
	// export function parsePlayerIds(username: string, idsStr?: string): Type {
	export function parse(opts: { playerController?: string; usernameNoTag?: string; username?: string; idsStr?: string; eos?: string }) {
		const ids: any = {}
		if (opts.idsStr) {
			for (const { key, value } of matchAllIds(opts.idsStr)) {
				if (value === undefined) continue
				ids[key] = value
			}
		}
		return Obj.trimUndefined({
			...ids,
			usernameNoTag: opts.usernameNoTag?.trim(),
			username: opts.username?.trim(),
			playerController: opts.playerController?.trim(),
			eos: opts.eos?.trim() ?? ids.eos,
		})
	}

	// Resolves against the hard ids first. Only if nothing matches there does an inexact lookup fall back to
	// names, and then only when exactly one candidate matches -- an ambiguous name resolves to nothing rather
	// than to whichever player happens to sit earliest in the list.
	function lookup<T>(elts: T[], idsOf: (item: T) => Type, searchId: IdQuery, opts?: MatchOpts): number {
		for (let i = 0; i < elts.length; i++) {
			if (matchIds(idsOf(elts[i]), searchId)) return i
		}
		if (!opts?.inexact) return -1
		let matched = -1
		for (let i = 0; i < elts.length; i++) {
			if (!matchIds(idsOf(elts[i]), searchId, opts)) continue
			if (matched !== -1) return -1
			matched = i
		}
		return matched
	}

	const selfIds = <T>(item: T) => item as unknown as Type

	function lookupArgs<T>(
		cbOrId?: ((item: T) => Type) | IdQueryOrPlayerId,
		idOrOpts?: IdQueryOrPlayerId | MatchOpts,
		maybeOpts?: MatchOpts,
	) {
		if (typeof cbOrId === 'function') {
			return { idsOf: cbOrId, searchId: normalizeIdQuery(idOrOpts as IdQueryOrPlayerId), opts: maybeOpts }
		}
		return { idsOf: selfIds<T>, searchId: normalizeIdQuery(cbOrId!), opts: idOrOpts as MatchOpts | undefined }
	}

	export function find(idList: Type[], id: Ref): Type | undefined
	export function find(idList: Type[], id: IdQueryOrPlayerId, opts: MatchOpts): Type | undefined
	export function find<T>(idList: T[], cb: (item: T) => Type, id: Ref): T | undefined
	export function find<T>(idList: T[], cb: (item: T) => Type, id: IdQueryOrPlayerId, opts: MatchOpts): T | undefined
	export function find<T>(
		elts: T[] | Type[],
		cbOrId?: ((item: T) => Type) | IdQueryOrPlayerId,
		idOrOpts?: IdQueryOrPlayerId | MatchOpts,
		maybeOpts?: MatchOpts,
	): T | Type | undefined {
		const { idsOf, searchId, opts } = lookupArgs<T>(cbOrId, idOrOpts, maybeOpts)
		const index = lookup(elts as T[], idsOf, searchId, opts)
		return index === -1 ? undefined : (elts as T[])[index]
	}

	export function indexOf(idList: Type[], id: Ref): number
	export function indexOf(idList: Type[], id: IdQueryOrPlayerId, opts: MatchOpts): number
	export function indexOf<T>(idList: T[], cb: (item: T) => Type, id: Ref): number
	export function indexOf<T>(idList: T[], cb: (item: T) => Type, id: IdQueryOrPlayerId, opts: MatchOpts): number
	export function indexOf<T>(
		elts: T[] | Type[],
		cbOrId?: ((item: T) => Type) | IdQueryOrPlayerId,
		idOrOpts?: IdQueryOrPlayerId | MatchOpts,
		maybeOpts?: MatchOpts,
	): number {
		const { idsOf, searchId, opts } = lookupArgs<T>(cbOrId, idOrOpts, maybeOpts)
		return lookup(elts as T[], idsOf, searchId, opts)
	}

	export function upsert(idList: Type[], id: Type): Type
	export function upsert<T>(idList: T[], cb: (item: T) => Type, newItem: T): T
	export function upsert<T>(elts: T[] | Type[], cbOrId: ((item: T) => Type) | Type, itemOrId?: T | Type) {
		if (typeof cbOrId === 'function') {
			// Overload: upsert<T>(idList: T[], cb: (item: T) => Type, newItem: T): T
			const cb = cbOrId
			const newItem = itemOrId as T
			const searchId = cb(newItem)
			const existingIndex = indexOf(elts as T[], cb, searchId)
			if (existingIndex !== -1) {
				const existingIds = cb((elts as T[])[existingIndex])
				for (const prop of UNIQUE_PROPS) {
					if (!searchId[prop]) continue
					if (existingIds[prop] !== searchId[prop]) {
						console.error(`ID conflict: ${prop}=${searchId[prop]} vs ${existingIds[prop]}. keeping ${existingIds[prop]}`)
						return
					}
				}
				;(elts as T[]).splice(existingIndex, 1, newItem)
				return newItem
			}
			;(elts as T[]).push(newItem)
			return newItem
		}

		// Original overload: upsert(idList: Type[], id: Type): Type
		const searchId = cbOrId as Type
		const existingIndex = indexOf(elts as Type[], searchId)
		if (existingIndex !== -1) {
			const existing = (elts as Type[])[existingIndex]
			for (const prop of UNIQUE_PROPS) {
				if (!searchId[prop]) continue
				if (existing[prop] !== searchId[prop]) {
					console.error(`ID conflict: ${prop}=${searchId[prop]} vs ${existing[prop]}. keeping ${existing[prop]}`)
					return existing
				}
			}
			;(elts as Type[]).splice(existingIndex, 1, searchId)
			return searchId
		}
		;(elts as Type[]).push(searchId)
		return searchId
	}

	export function remove(idList: Type[], id: Ref): boolean
	export function remove(idList: Type[], id: IdQueryOrPlayerId, opts: MatchOpts): boolean
	export function remove<T>(idList: T[], cb: (item: T) => Type, id: Ref): boolean
	export function remove<T>(idList: T[], cb: (item: T) => Type, id: IdQueryOrPlayerId, opts: MatchOpts): boolean
	export function remove<T>(
		elts: T[] | Type[],
		cbOrId?: ((item: T) => Type) | IdQueryOrPlayerId,
		idOrOpts?: IdQueryOrPlayerId | MatchOpts,
		maybeOpts?: MatchOpts,
	): boolean {
		const { idsOf, searchId, opts } = lookupArgs<T>(cbOrId, idOrOpts, maybeOpts)
		const index = lookup(elts as T[], idsOf, searchId, opts)
		if (index === -1) return false
		;(elts as T[]).splice(index, 1)
		return true
	}

	// Both sides must carry a hard id for an exact match to be possible at all, so the compiler asks for one
	// unless the caller opts in to matching on names.
	export function match(a: Ref, b: Ref): boolean
	export function match(a: IdQueryOrPlayerId, b: IdQueryOrPlayerId, opts: MatchOpts): boolean
	export function match(a: IdQueryOrPlayerId, b: IdQueryOrPlayerId, opts?: MatchOpts): boolean {
		return matchIds(normalizeIdQuery(a), normalizeIdQuery(b), opts)
	}

	function matchIds(aNorm: IdQuery, bNorm: IdQuery, opts?: MatchOpts): boolean {
		for (const prop of EXACT_PROPS) {
			if (aNorm[prop] && bNorm[prop] && aNorm[prop] === bNorm[prop]) return true
		}
		if (!opts?.inexact) return false
		// Two records that both carry a differing hard id are provably distinct players, so neither the name
		// equality nor the substring fallback below may override that.
		for (const prop of UNIQUE_PROPS) {
			if (aNorm[prop] && bNorm[prop] && aNorm[prop] !== bNorm[prop]) return false
		}
		for (const prop of INEXACT_PROPS) {
			if (aNorm[prop] && bNorm[prop] && aNorm[prop] === bNorm[prop]) return true
		}
		if (aNorm.username && bNorm.usernameNoTag?.includes(aNorm.username)) return true
		if (bNorm.username && aNorm.usernameNoTag?.includes(bNorm.username)) return true
		return false
	}

	// Identifier fields matched by exact whole-value equality in free-text player search. Usernames are
	// deliberately excluded: they use incremental substring matching instead.
	const STRICT_SEARCH_FIELDS = ['steam', 'eos', 'epic', 'playerController'] as const satisfies readonly Fields[]

	export function matchesStrictSearch(id: IdQueryOrPlayerId, query: string): boolean {
		const target = query.trim().toLowerCase()
		if (!target) return false
		const ids = normalizeIdQuery(id)
		for (const field of STRICT_SEARCH_FIELDS) {
			const value = ids[field]
			if (value !== undefined && value.toLowerCase() === target) return true
		}
		return false
	}

	const ID_MATCHER = /\s*(?<name>[^\s:]+)\s*:\s*(?<id>[^\s]+)/g

	function* matchAllIds(idsStr: string) {
		for (const match of idsStr.matchAll(ID_MATCHER)) {
			yield { key: match.groups!.name.toLowerCase(), value: match.groups!.id }
		}
	}

	// Resolves a player from a bare display name (e.g. a Die()/Wound() log line, which carries no online ids for the
	// victim). Exact matching is find()'s job; the one divergence this adds tolerance for is the clan tag, which the log
	// name can carry while the RCON name doesn't -- hence containment in either direction, requiring a unique match.
	// The log and RCON names do NOT otherwise disagree. A unique-but-wrong containment is
	// possible when the real player isn't in the list, so only use this as a fallback after find().
	export function findByUsernameLoose<T>(players: T[], cb: (item: T) => Type, username: string): T | undefined {
		const names = players.map((p) => cb(p).username ?? '')
		const res = Str.simpleUniqueStringMatch(names, username)
		if (res.code === 'ok') return players[res.matched]
		// the log name may carry a tag the RCON name lacks; try the reverse direction
		const target = Str.normalizeForMatch(username)
		if (!target) return undefined
		const reverseMatches: number[] = []
		for (let i = 0; i < names.length; i++) {
			const name = Str.normalizeForMatch(names[i])
			if (name && target.includes(name)) reverseMatches.push(i)
		}
		if (reverseMatches.length === 1) return players[reverseMatches[0]]
		return undefined
	}

	// Resolves the in-game name the server prints when it acts on a player ("warned player <name>", "Kicking player:
	// <name>"). That name drifts from the roster's copy between polls: the clan tag comes and goes, and the space after
	// it can double ("[TT]  Soldierklint"). So whitespace runs are collapsed, and a name that equals a roster name
	// outright wins over one that matches only once a leading tag is dropped from either side. Two candidates at the
	// winning tier resolve to nothing.
	export function findByDisplayName<T>(players: T[], cb: (item: T) => Type, displayName: string): T | undefined {
		const target = collapseWhitespace(displayName)
		if (!target) return undefined
		let exact: T | undefined
		let exactCount = 0
		let tagged: T | undefined
		let taggedCount = 0
		for (const player of players) {
			const ids = cb(player)
			const username = ids.username ? collapseWhitespace(ids.username) : ''
			if (username === target) {
				exact = player
				exactCount++
				continue
			}
			const noTag = ids.usernameNoTag ? collapseWhitespace(ids.usernameNoTag) : ''
			if (differsByTag(target, username) || noTag === target || differsByTag(target, noTag)) {
				tagged = player
				taggedCount++
			}
		}
		if (exactCount > 0) return exactCount === 1 ? exact : undefined
		return taggedCount === 1 ? tagged : undefined
	}

	function collapseWhitespace(name: string) {
		return name.replace(/\s+/g, ' ').trim()
	}

	// whether one name is the other with a leading tag
	function differsByTag(a: string, b: string) {
		if (!a || !b) return false
		return a.endsWith(' ' + b) || b.endsWith(' ' + a)
	}

	export function prettyPrint(id: IdQueryOrPlayerId) {
		const type = normalizeIdQuery(id)
		const parts: string[] = []
		if (type.username) parts.push(type.username)
		if (type.steam) parts.push(`steam:${type.steam}`)
		if (type.eos) parts.push(`eos:${type.eos}`)
		if (type.epic) parts.push(`epic:${type.epic}`)
		if (type.playerController) parts.push(`pc:${type.playerController}`)
		return parts.join(' | ')
	}

	export function fuzzyMatchIdentifierUniquely(
		players: Type[],
		id: string,
	): { code: 'ok'; matched: Type } | { code: 'err:not-found' } | { code: 'err:multiple-matches'; count: number }
	export function fuzzyMatchIdentifierUniquely<T>(
		players: T[],
		cb: (item: T) => Type,
		id: string,
	): { code: 'ok'; matched: T } | { code: 'err:not-found' } | { code: 'err:multiple-matches'; count: number }
	export function fuzzyMatchIdentifierUniquely<T>(
		players: T[] | Type[],
		cbOrId: ((item: T) => Type) | string,
		id?: string,
	): { code: 'ok'; matched: T | Type } | { code: 'err:not-found' } | { code: 'err:multiple-matches'; count: number } {
		if (typeof cbOrId === 'function') {
			const cb = cbOrId
			const searchId = id!
			const exact = (players as T[]).filter((p) => {
				const ids = cb(p)
				return ids.eos === searchId || ids.steam === searchId || ids.epic === searchId
			})
			if (exact.length === 1) return { code: 'ok', matched: exact[0] }
			if (exact.length > 1) return { code: 'err:multiple-matches', count: exact.length }
			const result = Str.simpleUniqueStringMatch(
				(players as T[]).map((p) => cb(p).username?.toLowerCase() ?? ''),
				searchId,
			)
			if (result.code !== 'ok') return result
			return { code: 'ok', matched: (players as T[])[result.matched] }
		}

		const searchId = cbOrId
		const exact = (players as Type[]).filter((p) => p.eos === searchId || p.steam === searchId)
		if (exact.length === 1) return { code: 'ok', matched: exact[0] }
		if (exact.length > 1) return { code: 'err:multiple-matches', count: exact.length }
		const result = Str.simpleUniqueStringMatch(
			(players as Type[]).map((p) => p.username?.toLowerCase() ?? ''),
			searchId,
		)
		if (result.code !== 'ok') return result
		return { code: 'ok', matched: (players as Type[])[result.matched] }
	}
}

export const ChainIdSchema = ZodUtils.ParsedIntSchema

export const PLAYER_DETAILS = ['role', 'isAdmin', 'partyId', 'vehicle'] as const
export const PlayerSchema = z.object({
	ids: PlayerIds.Schema,
	teamId: TeamIdSchema.nullable(),
	squadId: z.number().nullable(),
	isLeader: z.boolean(),
	// Set by SE.PlayerPromotedToCommander, since RCON does not report the commander. Optional, and absent on persisted
	// events for the same reason as `adminGroups`.
	isCommander: z.boolean().optional(),
	isAdmin: z.boolean(),
	// The admin list groups this player is in. `isAdmin` only reflects the groups holding an admin-identifying
	// permission, so this is a superset of it: a reserve-slot group like Whitelist appears here and not there.
	//
	// Optional, and every read must tolerate its absence: events persisted before this field existed hold players
	// without it (99.4% of the player entries on the RESETs currently in prod). Now that SE.fromEventRow parses,
	// a prefault here would apply on read and let this be required -- see the note on fromEventRow before doing it,
	// since the live (unparsed) event path would then be the only thing guaranteeing the field.
	adminGroups: z.array(z.string()).optional(),
	// Role ids on the discord account this player's steam account is linked to, for grouping players by discord
	// role. Optional and absent on persisted events for the same reason as `adminGroups`, and additionally absent
	// for a player with no steam id or no link.
	discordRoles: z.array(z.string()).optional(),
	role: z.string(),
	// The in-game party this player queued with, as ListPlayers prints it ("#0"), or null outside a party. Optional, and
	// absent on persisted events for the same reason as `adminGroups`.
	partyId: z.string().nullable().optional(),
	// The vehicle and seat as ListPlayers prints them ("minsk400 (Driver)"), or null on foot. Kept verbatim until more
	// samples pin down its format. Optional for the same reason as `partyId`.
	vehicle: z.string().nullable().optional(),
})

export type Player = z.infer<typeof PlayerSchema>
export const PlayerIdSchema = z.string()
export type PlayerId = EosId

// The part of a player that stays meaningful once they disconnect: who they are, and what the admin list says about
// them (both of which are properties of the person, not of the session).
// Everything tied to participation in a match rather than to the live roster (combat stats, resolving the author of
// an event that has since scrolled past their disconnect) hangs off a list of these instead of `Player`, so it
// survives a player dropping and rejoining mid-match. `Player` is assignable to it.
export const RecentPlayerSchema = PlayerSchema.pick({ ids: true, isAdmin: true, adminGroups: true, discordRoles: true })
export type RecentPlayer = z.infer<typeof RecentPlayerSchema>

// Shared rather than allocated, so a player who is absent from both lists costs no arrays at all. Frozen because
// sharing it is only safe while nobody writes to it.
const NO_GROUPS: readonly string[] = Object.freeze([])

// Narrows rather than copies: the point is to drop the live fields, so a departed player carries no stale position.
// The fields it keeps are shared, not cloned -- nothing writes through a player's ids or either group array (all
// three are replaced wholesale when they change) -- and this runs once per connect/reconcile/details-change,
// thousands of times over a match. A player persisted before either group list existed still reads as an empty one.
export function toRecentPlayer(player: RecentPlayer): RecentPlayer {
	return {
		ids: player.ids,
		isAdmin: player.isAdmin,
		adminGroups: player.adminGroups ?? (NO_GROUPS as string[]),
		discordRoles: player.discordRoles ?? (NO_GROUPS as string[]),
	}
}

// True when the two describe the same player with the same admin standing, by reference. Lets a caller skip
// re-recording a recent player when the poll reported no change, which is the usual case.
export function recentPlayerUnchanged(a: RecentPlayer, b: RecentPlayer): boolean {
	return a.ids === b.ids && a.isAdmin === b.isAdmin && a.adminGroups === b.adminGroups && a.discordRoles === b.discordRoles
}

// A departed player in roster shape, for the displays that need a `Player` to name someone who is no longer on the
// roster (an admin action's target who has since left). Their identity is known; their position in the match is not,
// so the live fields read as absent rather than stale.
export function fromRecentPlayer(player: RecentPlayer): Player {
	return { ...toRecentPlayer(player), teamId: null, squadId: null, isLeader: false, role: '' }
}

// A roster is "settled" when every player has been assigned to a team -- i.e. no one is still loading / unassigned.
// Canonical gate for operations that need faithful team data (e.g. executing configured team swaps): acting on a
// roster with team-less players would compute moves / balance against an incomplete picture.
export function allPlayersTeamed(players: Pick<Player, 'teamId'>[]): boolean {
	return players.every((p) => p.teamId != null)
}
export type PlayerAssoc<Type extends SchemaModels.ServerEventPlayerAssocType = 'player', Value = PlayerId> = { [key in Type]: Value }
export function toDedupedRoleName(role: string): string {
	const regex = /([A-Z]+)_([A-Za-z]+)(_(\d+))?/
	const match = role.match(regex)
	if (!match) return role
	return match[2]
}
export namespace Players {
	export type SquadGroup = { squadId: SquadId; teamId: TeamId; players: Player[] }
	export function groupIntoSquads(players: Player[]) {
		const squads: SquadGroup[] = []
		for (const player of players) {
			if (player.squadId === null || player.teamId === null) continue
			let squad = squads.find((s) => s.squadId === player.squadId && s.teamId === player.teamId)
			if (!squad) {
				squad = { squadId: player.squadId, teamId: player.teamId, players: [] }
				squads.push(squad)
			}
			squad.players.push(player)
		}
		return squads
	}
}

export type SquadId = number
export const SquadSchema = z.object({
	squadId: z.number(),
	squadName: z.string().min(1),
	locked: z.boolean(),
	creator: PlayerIdSchema,
	teamId: TeamIdSchema,
})

export type Squad = z.infer<typeof SquadSchema>
export const SQUAD_DETAILS = ['locked'] as const

// the in-game name Squad gives the commander's squad
export const COMMAND_SQUAD_NAME = 'Command Squad'
export function isCommandSquad(squad: Pick<Squad, 'squadName'>): boolean {
	return squad.squadName === COMMAND_SQUAD_NAME
}

// the text tag prepended to a squad-directed warn so members see who it's aimed at. command squads read as
// "@cmdSquad" since their squad number isn't a meaningful reference.
export function squadWarnTag(squad: Pick<Squad, 'squadId' | 'squadName'>): string {
	return isCommandSquad(squad) ? '@cmdSquad' : `@Squad${squad.squadId}`
}

// admin-facing squad identifier including faction, e.g. "Squad1 (PLA)" (or "cmdSquad (PLA)" for the command squad)
export function squadAdminLabel(squad: Pick<Squad, 'squadId' | 'squadName'>, faction?: string): string {
	const base = isCommandSquad(squad) ? 'cmdSquad' : `Squad${squad.squadId}`
	return faction ? `${base} (${faction})` : base
}

// Squad with a server-assigned uniqueId that is stable for the lifetime of the squad instance
export const UniqueSquadSchema = SquadSchema.extend({
	uniqueId: z.number(),
})
export type UniqueSquad = z.infer<typeof UniqueSquadSchema>

// The squad counterpart of RecentPlayer: the part of a squad instance that stays meaningful once it disbands -- which
// instance it was, whose team it was on, who made it and what it was called. `locked` is live state and drops out,
// just as a player's team/squad/role does. `UniqueSquad` is assignable to it.
export const RecentSquadSchema = UniqueSquadSchema.omit({ locked: true })
export type RecentSquad = z.infer<typeof RecentSquadSchema>

export function toRecentSquad(squad: RecentSquad): RecentSquad {
	return { uniqueId: squad.uniqueId, squadId: squad.squadId, squadName: squad.squadName, creator: squad.creator, teamId: squad.teamId }
}

export type PlayerListRes = { code: 'ok'; players: Player[] } | RconError
export type SquadListRes = { code: 'ok'; squads: Squad[] } | RconError
export type Teams<P = Player> = { players: P[]; squads: Squad[] }
export type UniqueTeams<P = Player> = { players: P[]; squads: UniqueSquad[] }

/**
 * The roster as the event pipeline holds it in memory, keyed for lookup.
 *
 * Every lookup the pipeline does is by player id or squad uniqueId, and doing them by linear scan over ~100 players
 * was 77% of the time spent replaying a match. `UniqueTeams` stays the array-shaped form, because that is what a
 * NEW_GAME carries on disk and over the wire; this is what everything holds between those boundaries.
 *
 * Squads keep no ordering here. The one consumer that wants them ordered (the teams panel's squad filter) sorts at
 * read, which is where the requirement actually lives.
 */
export type LiveTeams = {
	players: Map<PlayerId, Player>
	squads: Map<number, UniqueSquad>
}

export function toLiveTeams(teams: UniqueTeams): LiveTeams {
	const players = new Map<PlayerId, Player>()
	for (const player of teams.players) players.set(PlayerIds.getPlayerId(player.ids), player)
	const squads = new Map<number, UniqueSquad>()
	for (const squad of teams.squads) squads.set(squad.uniqueId, squad)
	return { players, squads }
}

// Squads come back in uniqueId order, which is creation order, so a roster written out and read back reads the same
// way regardless of what happened to the map in between.
export function fromLiveTeams(teams: LiveTeams): UniqueTeams {
	return {
		players: [...teams.players.values()],
		squads: [...teams.squads.values()].sort((a, b) => a.uniqueId - b.uniqueId),
	}
}

// The squad occupying an in-game squad slot. Squads are keyed by uniqueId, so this is a scan -- over the ~20 squads
// a server has, which is not worth a second index. A slot is only a slot once both halves are known, so a null in
// either resolves to nothing, as Squads.idsEqual has it.
export function findSquadForPlayer(
	squads: LiveTeams['squads'],
	key: { squadId: number | null; teamId: number | null },
): UniqueSquad | undefined {
	if (key.squadId === null || key.teamId === null) return undefined
	for (const squad of squads.values()) {
		if (squad.squadId === key.squadId && squad.teamId === key.teamId) return squad
	}
	return undefined
}
// The roster in its persisted form (P = Player), i.e. what a NEW_GAME (and a legacy RESET) carries. The generic
// above stays hand-written since zod can't express it; this validates the one instantiation that hits the db.
export const UniqueTeamsSchema = z.object({
	players: z.array(PlayerSchema),
	squads: z.array(UniqueSquadSchema),
})
// `polledAt` is the wall-clock time the ListPlayers/ListSquads requests were issued -- a lower bound on when
// the snapshot was actually taken (the server captures it no earlier than the request is sent). The event
// pipeline orders teams polls by this, NOT by when the response arrived: a response can be in flight across a
// map roll, so it still reflects the pre-roll roster while arriving after the roll's NEW_GAME log. Timestamping
// at receive time would let that stale snapshot complete the roll; polledAt keeps it correctly pre-boundary.
// `tickets` is null when ListSquads did not print both teams' tickets.
export type TeamsRes<P = Player> = ({ code: 'ok'; polledAt: number; tickets: Tickets | null } & Teams<P>) | RconError

// each team's tickets, team 1 first
export type Tickets = [team1: number, team2: number]

// what ListSquads reports as both teams' tickets while a map loads: the largest int32, not a count
export const LOADING_TICKETS = 2 ** 31 - 1

// the players waiting in the public and reserved join queues
export type JoinQueue = [publicQueue: number, reservedQueue: number]

export namespace Squads {
	// identifies a squad across teams
	export type Key = { squadId: SquadId; teamId: TeamId }
	export type PartialKey = { squadId: SquadId | null; teamId: TeamId | null }
	export type FullKey = Key & { uniqueId: number; creator: PlayerId }

	// returns false if any missing properties
	export function idsEqual(a: PartialKey, b: PartialKey) {
		if (a.squadId === null || b.squadId === null || a.teamId === null || b.teamId === null) {
			return false
		}
		return a.squadId === b.squadId && a.teamId === b.teamId
	}
	export function printKey(key: Key) {
		return `${key.teamId}-${key.squadId}`
	}

	export function isSquadKeyLike(obj: unknown): obj is { squadId: number; teamId: number } {
		return (
			typeof obj === 'object' &&
			obj !== null &&
			typeof (obj as { squadId: unknown }).squadId === 'number' &&
			typeof (obj as { teamId: unknown }).teamId === 'number'
		)
	}
}

// https://squad.fandom.com/wiki/Server_Configuration#Admins.cfg
export const PLAYER_PERM = z.enum([
	'startvote', // not used
	'changemap', // switch to another map
	'pause', // Pause server gameplay
	'cheat', // Use server cheat commands
	'private', // Password protect server
	'balance', // Group Ignores server team balance
	'kick', // kick a player
	'ban', // ban a player
	'config', // Change server config
	'cameraman', // Admin spectate mode
	'immune', // Cannot be kicked / banned
	'manageserver', // Shutdown server
	'featuretest', // Any features added for testing by dev team
	'reserve', // Reserve slot
	'demos', // Record Demos ("demos" appears to only work when added together with "demo,ClientDemos" access levels aswell. Keep in mind that admins with these permissions have to be on the server for the files to be saved on their PC. They can be AFK but have to have "ENABLE AUTO RECORD MULTIPLAYER GAMES" setting in their "REPLAY" settings enabled for it to work without manual saving). Player names still cannot be viewed for some reason though.
	'demo', // Record Demos (see demos)
	'ClientDemos', // Record Demos (see demos)
	'debug', // show admin stats command and other debugging info
	'teamchange', // No timer limits on team change
	'forceteamchange', // Can issue the ForceTeamChange command
	'canseeadminchat', // This group can see the admin chat and teamkill/admin-join notifications
])
export type PlayerPerm = z.infer<typeof PLAYER_PERM>
// remote/local/ftp keep a single `source` string (a URL, local path, or ftp:// URI); sftp holds its connection
// details separately so they can be entered directly (or copied from the server's sftp log connection).
export const AdminListSourceSchema = z
	.discriminatedUnion('type', [
		z.object({ type: z.literal('remote').meta(SDoc.of({ label: t('Type') })), source: z.string().meta(SDoc.of({ label: t('Source') })) }),
		z.object({ type: z.literal('local').meta(SDoc.of({ label: t('Type') })), source: z.string().meta(SDoc.of({ label: t('Source') })) }),
		z.object({ type: z.literal('ftp').meta(SDoc.of({ label: t('Type') })), source: z.string().meta(SDoc.of({ label: t('Source') })) }),
		z.object({
			type: z.literal('sftp').meta(SDoc.of({ label: t('Type') })),
			host: z.string().meta(SDoc.of({ label: t('Host') })),
			port: z
				.number()
				.min(1)
				.max(65535)
				.prefault(22)
				.meta(SDoc.of({ label: t('Port') })),
			username: z.string().meta(SDoc.of({ label: t('Username') })),
			password: z.string().meta(SDoc.of({ label: t('Password'), secret: true })),
			filePath: z.string().meta(SDoc.of({ label: t('File Path') })),
		}),
	])
	.meta(SDoc.of({ options: { remote: t('Remote URL'), local: t('Local file'), ftp: t('FTP'), sftp: t('SFTP') } }))
export type AdminListSource = z.infer<typeof AdminListSourceSchema>
export type AdminListSourceType = AdminListSource['type']

// Admin lists are named so that everything else can refer to one: a server picks which lists apply to it, and a role
// assignment says which list's groups (or which list's admins) grant the role. Without names all of that could only
// ever say "the admin list", which is exactly the ambiguity that made per-server admins impossible to express.
// The name of the list a server provides for itself rather than being pointed at one: a sandbox server's emulated
// Admins.cfg (see adminlist.server registerImplicitList). Named here rather than beside that code so the seeded
// role assignments can refer to it -- it is the only list a fresh install has.
export const IMPLICIT_LIST_ID = 'Emulated'

export const AdminListIdSchema = z
	.string()
	.trim()
	.min(1)
	.max(64)
	.regex(/^[A-Za-z0-9][A-Za-z0-9 _-]*$/, {
		error: 'An admin list name may hold letters, digits, spaces, underscores and dashes, and must start with a letter or digit',
	})
export type AdminListId = z.infer<typeof AdminListIdSchema>

// Identifying permissions are per-list because they are a property of the list's own convention, not of the install:
// one source may mark its admins with `canseeadminchat` while another uses a bespoke group perm, and merging them
// globally makes every list inherit the loosest definition of "admin" any of them uses.
export const AdminListDefSchema = z.object({
	source: AdminListSourceSchema.meta(SDoc.of({ label: t('Source') })),
	adminIdentifyingPermissions: z
		.array(PLAYER_PERM)
		.prefault([])
		.meta(
			SDoc.of({
				label: t('Admin-identifying Permissions'),
				description: t(
					'Group permissions in THIS list that mark a player as an in-game admin (e.g. "canseeadminchat"). A player granted any of these is treated as an admin for the servers using this list, which drives admin-only warns and admin presence.',
				),
			}),
		),
})
export type AdminListDef = z.infer<typeof AdminListDefSchema>

// one fetched list per configured name
export type AdminLists = Map<AdminListId, AdminList>
// steamId -> groups
export type SquadAdmins<T extends PlayerId> = OneToManyMap<T, string>
// group -> permissions
export type SquadGroups = OneToManyMap<string, string>
export type AdminList = {
	groups: SquadGroups
	steam: {
		players: SquadAdmins<SteamId>
		admins: Set<SteamId>
	}
	eos: {
		players: SquadAdmins<PlayerId>
		admins: Set<PlayerId>
	}
}
// One of a player's admin-list groups and every list that put them in it.
export type PlayerGroupSources = { group: string; lists: AdminListId[] }

export namespace AdminList {
	// we are enforcing that both eos and steam must be available to be checked against because adminlists can include either
	export function getPlayerGroups(list: AdminList, ids: PlayerIds.IdQuery<'steam'>) {
		const groups = new Set<string>()
		const eosGroups = ids.eos ? list.eos.players.get(ids.eos) : undefined
		if (eosGroups) for (const group of eosGroups) groups.add(group)
		const steamGroups = ids.steam ? list.steam.players.get(ids.steam) : undefined
		if (steamGroups) for (const group of steamGroups) groups.add(group)
		return groups
	}

	// Across every list a server recognises, which is the question all but one caller actually has. Appends into the
	// array the caller is going to keep anyway rather than building a Set to copy out of: a player holds a handful of
	// groups at most, so the linear dedupe is cheaper than allocating, and this runs once per player per roster poll.
	export function collectPlayerGroups(lists: AdminLists, ids: PlayerIds.IdQuery<'steam'>, out: string[] = []): string[] {
		for (const list of lists.values()) {
			const eosGroups = ids.eos ? list.eos.players.get(ids.eos) : undefined
			if (eosGroups) for (const group of eosGroups) if (!out.includes(group)) out.push(group)
			const steamGroups = ids.steam ? list.steam.players.get(ids.steam) : undefined
			if (steamGroups) for (const group of steamGroups) if (!out.includes(group)) out.push(group)
		}
		return out
	}

	export function isAdminInAny(lists: AdminLists, ids: PlayerIds.IdQuery<'steam'>) {
		for (const list of lists.values()) {
			if (getIsAdmin(list, ids)) return true
		}
		return false
	}

	// Same question as `collectPlayerGroups`, but keeping which list each group came from. Two lists can put a player
	// in a same-named group, so a group carries every list that assigned it rather than the first. Ordered by list and
	// then by the group's first appearance, so the rendering is stable across polls.
	export function collectPlayerGroupSources(lists: AdminLists, ids: PlayerIds.IdQuery<'steam'>): PlayerGroupSources[] {
		const out: PlayerGroupSources[] = []
		for (const [listId, list] of lists) {
			for (const group of getPlayerGroups(list, ids)) {
				const existing = out.find((entry) => entry.group === group)
				if (existing) existing.lists.push(listId)
				else out.push({ group, lists: [listId] })
			}
		}
		return out
	}

	export function collectGroupNames(lists: AdminLists, out = new Set<string>()): Set<string> {
		for (const list of lists.values()) {
			for (const group of list.groups.keys()) out.add(group)
		}
		return out
	}

	// admin lists can key an admin by either id, so check both (mirrors getPlayerGroups); checking only eos when it's
	// present misses a player listed under their steam id
	export function getIsAdmin(list: AdminList, ids: PlayerIds.IdQuery<'steam'>) {
		return Boolean((ids.eos && list.eos.admins.has(ids.eos)) || (ids.steam && list.steam.admins.has(ids.steam)))
	}
}

export const CHAT_CHANNEL_TYPE = z.enum(['ChatAdmin', 'ChatTeam', 'ChatSquad', 'ChatAll'])
export type ChatChannelType = z.infer<typeof CHAT_CHANNEL_TYPE>

export const ChatChannelSchema = z.discriminatedUnion('type', [
	z.object({ type: z.literal('ChatAll') }),
	z.object({ type: z.literal('ChatAdmin') }),
	z.object({ type: z.literal('ChatTeam'), teamId: TeamIdSchema }),
	z.object({ type: z.literal('ChatSquad'), teamId: TeamIdSchema, squadId: z.number(), uniqueId: z.number().optional() }),
])
export type ChatChannel = z.infer<typeof ChatChannelSchema>

export const RCON_MAX_BUF_LEN = 4152

export const SquadOutcomeTeamSchema = z.object({
	faction: z.string(),
	unit: ZodUtils.StrOrNullIfEmptyOrWhitespace,
	team: TeamIdSchema,
	tickets: z.number().positive(),
})

export type SquadOutcomeTeam = z.infer<typeof SquadOutcomeTeamSchema>

export type LayerSyncState =
	| {
			// for when the expected layer in the app's backend memory is not what's currently on the server, aka we're waiting for the squad server to tell us that its current layer has been updated
			status: 'desynced'
			// local in this case meaning our application server
			expected: string
			current: string
	  }
	| {
			// server offline
			status: 'offline'
	  }
	| {
			// expected layer is on the server
			status: 'synced'
			value: string
	  }

export type PlayerRef = string

export namespace RconEvents {
	const ChatMessageDef = eventDef('CHAT_MESSAGE', {
		time: z.number(),
		channelType: CHAT_CHANNEL_TYPE,
		message: z.string(),
		playerIds: PlayerIds.Schema,
	})
	export type ChatMessage = z.infer<(typeof ChatMessageDef)['schema']>

	export const ChatMessageMatcher = createLogMatcher({
		event: ChatMessageDef,
		regex: /\[(ChatAll|ChatTeam|ChatSquad|ChatAdmin)] \[Online IDs:([^\]]+)\] (.+?) : (.*)/,
		onMatch: (match) => {
			return {
				time: Date.now(),
				channelType: match[1] as ChatChannelType,
				message: match[4],
				playerIds: PlayerIds.parse({ username: match[3], idsStr: match[2] }),
			}
		},
	})

	const PossessedAdminCameraDef = eventDef('POSSESSED_ADMIN_CAMERA', {
		time: z.number(),
		playerIds: PlayerIds.Schema,
	})
	export type PossessedAdminCamera = z.infer<(typeof PossessedAdminCameraDef)['schema']>

	export const PossessedAdminCameraMatcher = createLogMatcher({
		event: PossessedAdminCameraDef,
		regex: /\[Online Ids:([^\]]+)\] (.+) has possessed admin camera\./,
		onMatch: (match) => {
			return {
				type: 'POSSESSED_ADMIN_CAMERA' as const,
				time: Date.now(),
				playerIds: PlayerIds.parse({ username: match[2], idsStr: match[1] }),
			}
		},
	})

	const UnpossessedAdminCameraDef = eventDef('UNPOSSESSED_ADMIN_CAMERA', {
		time: z.number(),
		playerIds: PlayerIds.Schema,
	})
	export type UnpossessedAdminCamera = z.infer<(typeof UnpossessedAdminCameraDef)['schema']>

	export const UnpossessedAdminCameraMatcher = createLogMatcher({
		event: UnpossessedAdminCameraDef,
		regex: /\[Online IDs:([^\]]+)\] (.+) has unpossessed admin camera\./,
		onMatch: (match) => {
			return {
				time: Date.now(),
				playerIds: PlayerIds.parse({ username: match[2], idsStr: match[1] }),
			}
		},
	})

	const SquadCreatedDef = eventDef('SQUAD_CREATED', {
		time: z.number(),
		squadId: ZodUtils.ParsedIntSchema,
		squadName: z.string(),
		teamName: z.string(),
		creatorIds: PlayerIds.Schema,
	})
	export type SquadCreated = z.infer<(typeof SquadCreatedDef)['schema']>

	export const SquadCreatedMatcher = createLogMatcher({
		event: SquadCreatedDef,
		regex: /(?<playerName>.+) \(Online IDs:([^)]+)\) has created Squad (?<squadId>\d+) \(Squad Name: (?<squadName>.+)\) on (?<teamName>.+)/,
		onMatch: (match) => {
			return {
				time: Date.now(),
				squadId: match.groups!.squadId,
				squadName: match.groups!.squadName,
				teamName: match.groups!.teamName,
				creatorIds: PlayerIds.parse({ username: match.groups!.playerName, idsStr: match[2] }),
			}
		},
	})

	const PlayerBannedDef = eventDef('PLAYER_BANNED', {
		time: z.number(),
		playerID: z.string(),
		interval: z.string(),
		playerIds: PlayerIds.IdFields('username', 'eos'),
	})
	export type PlayerBanned = z.infer<(typeof PlayerBannedDef)['schema']>

	export const PlayerBannedMatcher = createLogMatcher({
		event: PlayerBannedDef,
		regex: /Banned player ([0-9]+)\. \[Online IDs=([^\]]+)\] (.*) for interval (.*)/,
		onMatch: (match) => {
			return {
				time: Date.now(),
				playerID: match[1],
				interval: match[4],
				playerIds: PlayerIds.parse({ username: match[3], idsStr: match[2] }),
			}
		},
	})

	const SquadRenamedDef = eventDef('SQUAD_RENAMED', {
		time: z.number(),
		squadId: z.number(),
		teamId: z.number(),
		oldSquadName: z.string(),
		newSquadName: z.string(),
	})

	export type SquadRenamed = z.infer<(typeof SquadRenamedDef)['schema']>

	export const SquadRenamedMatcher = createLogMatcher({
		event: SquadRenamedDef,
		regex: /Remote admin renamed squad (?<squadId>\d+) on team (?<teamId>\d+), named "(?<oldSquadName>.+)", to "(?<newSquadName>.+)"/,
		onMatch: (match) => {
			return {
				time: Date.now(),
				squadId: Number(match[1]),
				teamId: Number(match[2]),
				oldSquadName: match[3],
				newSquadName: match[4],
			}
		},
	})

	export const matchers = [
		ChatMessageMatcher,
		PossessedAdminCameraMatcher,
		UnpossessedAdminCameraMatcher,
		SquadCreatedMatcher,
		PlayerBannedMatcher,
		SquadRenamedMatcher,
	] as const

	export type Event = z.infer<(typeof matchers)[number]['event']['schema']>
}

export const RCON_EVENT_MATCHERS = RconEvents.matchers

export namespace LogEvents {
	export const ActionSourceSchema = z.discriminatedUnion('type', [
		z.object({ type: z.literal('rcon') }),
		z.object({ type: z.literal('player'), playerIds: PlayerIds.IdFields('username', 'eos', 'steam') }),
	])
	export type ActionSource = z.infer<typeof ActionSourceSchema>

	// Regex fragment: appends two capture groups — (idsStr, username) for the player case.
	// Use ACTION_SOURCE_CAPTURE_COUNT to offset subsequent group indices.
	export const ACTION_SOURCE_CAPTURE_COUNT = 2
	const ACTION_SOURCE_REGEX_SRC = String.raw`((?<rcon>RCON)|(?<player>player \d+\. \[Online IDs= (?<idsStr>[^\]]+)\]\s+(?<username>.+)))`

	export function parseActionSource(matches: RegExpMatchArray): ActionSource {
		const { rcon, idsStr, username } = matches.groups!
		if (rcon) return { type: 'rcon' }
		if (idsStr && username) {
			return { type: 'player', playerIds: PlayerIds.parse({ username, idsStr }) }
		}
		throw new Error(`Invalid capture groups resolved from ACTION_SOURCE_REGEX_SRC: ${JSON.stringify(matches.groups ?? null)}`)
	}

	const logStartRegex = /^([[0-9.:-]+]\[[ 0-9]*]).+$/
	export type ParseOutputEvent = AnyChainEvent | NonChainEvent

	// e.g. "[2026.07.02-08.27.38:836][686]LogSquad: USQGameState: Server Tick Rate: 63.77". Reported periodically
	// rather than as a discrete event, so it's scanned for a live gauge instead of routed through the event pipeline.
	const tickRateRegex = /^\[[0-9.:-]+]\[[ 0-9]*]LogSquad: USQGameState: Server Tick Rate: ([0-9.]+)/
	export function parseTickRate(line: string): number | null {
		const match = line.match(tickRateRegex)
		if (!match) return null
		const rate = Number(match[1])
		return Number.isFinite(rate) ? rate : null
	}

	export type ParseLogStreamOpts = {
		// Tick rate is a periodic gauge rather than a discrete event, so it's surfaced via this callback instead of
		// being routed through the event pipeline. We should follow this pattern for other other gauge-style logs in future
		onTickRate?: (rate: number) => void
		// How long the stream may go quiet before the tick we are still accumulating is closed anyway. A tick is
		// otherwise only closed by a line from the next one, so on a quiet server the last thing that happened stays
		// invisible until something else is logged -- a roll can complete in that gap. Must exceed the source's
		// delivery interval, or a tick split across two deliveries is mistaken for a finished one. Unset (a script
		// reading a file, where the next line is already in hand) never closes a tick early.
		idleFlushMs?: number
	}

	const IDLE = Symbol('idle')
	function raceIdle<T>(next: Promise<T>, ms: number): Promise<T | typeof IDLE> {
		let timer: ReturnType<typeof setTimeout> | undefined
		const idle = new Promise<typeof IDLE>((resolve) => {
			timer = setTimeout(() => resolve(IDLE), ms)
		})
		return Promise.race([next, idle]).finally(() => clearTimeout(timer))
	}

	export async function* parseLogStream(chunk$: AsyncGenerator<string>, errors: Error[], opts: ParseLogStreamOpts = {}) {
		for await (const batch of parseLogStreamBatches(chunk$, errors, opts)) yield* batch
	}

	// Yields everything one delivery produced as one array, so a consumer can persist a burst together. A null
	// marks a line that failed to parse; its error has been pushed onto `errors`.
	export async function* parseLogStreamBatches(
		chunk$: AsyncGenerator<string>,
		errors: Error[],
		opts: ParseLogStreamOpts = {},
	): AsyncGenerator<(ParseOutputEvent | null)[]> {
		const { onTickRate, idleFlushMs } = opts
		let foundLogStart: boolean = false
		let lineBuffer: string[] = []
		let chainState: { chainID: number; events: Event[] } | null = null

		function handleEvent(event: Event): ParseOutputEvent[] {
			const results: (AnyChainEvent | NonChainEvent)[] = []
			if (!chainState) {
				chainState = { chainID: event.chainID, events: [] }
			}

			if (event.chainID === chainState.chainID) {
				chainState.events.push(event)
				return results
			}

			results.push(...partitionTick(chainState.events, errors))

			chainState = { chainID: event.chainID, events: [event] }

			return results
		}

		// Closes the tick without waiting for a line from the next one: the entry still in lineBuffer belongs to it,
		// and nothing else will push either of them out.
		function* closeTick(): Generator<ParseOutputEvent | null> {
			if (foundLogStart && lineBuffer.length > 0) {
				const bufferContent = lineBuffer.join('\n')
				lineBuffer = []
				const [event, err] = matchLogIndexed(bufferContent, EventMatcherIndex)
				if (err !== null) {
					errors.push(err)
					yield null
				} else if (event !== null) {
					;(event as any).raw = bufferContent.trim()
					yield* handleEvent(event)
				}
			}
			if (!chainState || chainState.events.length === 0) return
			// A chain still missing a required member means we are mid-delivery, not finished: partitionTick drops
			// such a chain, so keep waiting for the rest of it rather than closing on a partial tick.
			const tickErrors: Error[] = []
			const results = partitionTick(chainState.events, tickErrors)
			if (tickErrors.length > 0) return
			chainState = null
			yield* results
		}

		const MAX_CONTINUATION_LINES = 100
		let carry = ''
		const source = chunk$[Symbol.asyncIterator]()
		let delivery: Promise<IteratorResult<string>> | null = null
		try {
			for (;;) {
				delivery ??= source.next()
				const received = idleFlushMs === undefined ? await delivery : await raceIdle(delivery, idleFlushMs)
				if (received === IDLE) {
					const out = [...closeTick()]
					if (out.length > 0) yield out
					continue
				}
				delivery = null
				if (received.done) break
				const lines = received.value.split(/\r?\n/)
				lines[0] = carry + lines[0]
				carry = lines.pop() ?? ''
				if (lines.length === 0) continue
				const out: (ParseOutputEvent | null)[] = []
				for (const line of lines) {
					if (onTickRate) {
						const rate = parseTickRate(line)
						if (rate !== null) onTickRate(rate)
					}
					const match = line.match(logStartRegex)
					if (!match) {
						if (foundLogStart && lineBuffer.length <= MAX_CONTINUATION_LINES) lineBuffer.push(line)
						continue
					}
					if (foundLogStart && lineBuffer.length > 0) {
						const bufferContent = lineBuffer.join('\n')
						lineBuffer = [line]
						const [event, err] = matchLogIndexed(bufferContent, EventMatcherIndex)
						if (event === null && err == null) continue
						if (err !== null) {
							errors.push(err)
							out.push(null)
							continue
						}
						;(event as any).raw = bufferContent.trim()
						for (const parsed of handleEvent(event!)) out.push(parsed)
						continue
					}
					foundLogStart = true
					lineBuffer = [line]
				}
				if (out.length > 0) yield out
			}
		} finally {
			await source.return?.(undefined)
		}

		if (foundLogStart && lineBuffer.length > 0) {
			const bufferContent = lineBuffer.join('\n')
			const [event, err] = matchLogIndexed(bufferContent, EventMatcherIndex)
			if (err !== null) {
				errors.push(err)
				yield [null]
			} else if (event !== null) {
				;(event as any).raw = bufferContent.trim()
				const out = handleEvent(event)
				if (out.length > 0) yield out
			}
		}
	}

	const BaseEventProperties = {
		raw: z.string().trim(),
		time: z.number(),
		chainID: ChainIdSchema,
	}

	export type SquadLogEvent = {
		type: string
	}

	const NewGameDef = eventDef('NEW_GAME', {
		...BaseEventProperties,
		mapClassname: z.string().trim(),
		layerClassname: z.string().trim(),
	})

	export type NewGame = z.infer<(typeof NewGameDef)['schema']>

	export const NewGameEventMatcher = createLogMatcher({
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogWorld: Bringing World \/([A-z]+)\/(?:Maps\/)?([A-z0-9-]+)\/(?:.+\/)?([A-z0-9-]+)(?:\.[A-z0-9-]+)/,
		event: NewGameDef,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			mapClassname: args[3],
			layerClassname: args[5],
		}),
	})

	const RoundWinnerDef = eventDef('ROUND_TEAM_OUTCOME', {
		...BaseEventProperties,
		winner: z.string(),
		layer: z.string(),
	})

	export type RoundTeamOutcome = z.infer<(typeof RoundWinnerDef)['schema']>

	export const RoundWinnerEventMatcher = createLogMatcher({
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogGame: Winner: (.+) \(Layer: (.+)\)/,
		event: RoundWinnerDef,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			winner: args[3],
			layer: args[4],
		}),
	})

	const RoundDecidedBaseProps = {
		...BaseEventProperties,
		team: z.union([z.literal(1), z.literal(2), z.literal(-1)]),
		unit: z.string(),
		faction: z.string(),
		tickets: z.int(),
		layer: z.string(),
		map: z.string(),
	}

	export const RoundDecidedWinnerDef = eventDef('ROUND_DECIDED_WINNER', RoundDecidedBaseProps)
	export type RoundDecidedWinner = z.infer<(typeof RoundDecidedWinnerDef)['schema']>

	export const RoundDecidedWinnerMatcher = createLogMatcher({
		event: RoundDecidedWinnerDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadGameEvents: Display: Team (-?[0-9]+), (.*) \( ?(.*?) ?\) has won the match with (-?[0-9]+) Tickets on layer (.*) \(level (.*)\)!/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				team: parseInt(args[3]) as 1 | 2,
				unit: args[4],
				faction: args[5],
				tickets: parseInt(args[6]),
				layer: args[7],
				map: args[8],
			}
		},
	})

	export const RoundDecidedLoserDef = eventDef('ROUND_DECIDED_LOSER', RoundDecidedBaseProps)
	export type RoundDecidedLoser = z.infer<(typeof RoundDecidedLoserDef)['schema']>

	export const RoundDecidedLoserMatcher = createLogMatcher({
		event: RoundDecidedLoserDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadGameEvents: Display: Team (-?[0-9]+), (.*) \( ?(.*?) ?\) has lost the match with (-?[0-9]+) Tickets on layer (.*) \(level (.*)\)!/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				team: parseInt(args[3]) as 1 | 2,
				unit: args[4],
				faction: args[5],
				tickets: parseInt(args[6]),
				layer: args[7],
				map: args[8],
			}
		},
	})

	export const RoundEndedDef = eventDef('ROUND_ENDED', {
		...BaseEventProperties,
	})

	export type RoundEnded = z.infer<(typeof RoundEndedDef)['schema']>

	export const RoundEndedMatcher = createLogMatcher({
		event: RoundEndedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogGameState: Match State Changed from InProgress to WaitingPostMatch/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
			}
		},
	})

	const FlagCapturedDef = eventDef('FLAG_CAPTURED', {
		...BaseEventProperties,
		flagName: z.string(),
		teamId: TeamIdSchema,
	})

	export type FlagCaptured = z.infer<(typeof FlagCapturedDef)['schema']>

	export const FlagCapturedMatcher = createLogMatcher({
		event: FlagCapturedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: Capture zone (.+) was fully captured by team ([12])/,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			flagName: args[3],
			teamId: Number(args[4]) as TeamId,
		}),
	})

	const FlagNeutralizedDef = eventDef('FLAG_NEUTRALIZED', {
		...BaseEventProperties,
		flagName: z.string(),
		teamId: TeamIdSchema,
		previousTeamId: TeamIdSchema,
	})

	export type FlagNeutralized = z.infer<(typeof FlagNeutralizedDef)['schema']>

	export const FlagNeutralizedMatcher = createLogMatcher({
		event: FlagNeutralizedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: Capture zone (.+) was neutralized by team ([12]) \(was owned by team ([12])\)/,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			flagName: args[3],
			teamId: Number(args[4]) as TeamId,
			previousTeamId: Number(args[5]) as TeamId,
		}),
	})

	// a FOB radio, placed by a player or preplaced by the layer. Only the line before it names the radio's actor.
	const FobRadioPlacedDef = eventDef('FOB_RADIO_PLACED', {
		...BaseEventProperties,
		teamId: TeamIdSchema,
	})

	export type FobRadioPlaced = z.infer<(typeof FobRadioPlacedDef)['schema']>

	export const FobRadioPlacedMatcher = createLogMatcher({
		event: FobRadioPlacedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: Deployable (?:Radio_\w+|Team[12]PreplacedFOBRadio) spawned for team ([12]) /,
		onMatch: (args) => ({ raw: args[0], time: parseTimestamp(args[1]), chainID: args[2], teamId: Number(args[3]) as TeamId }),
	})

	export const AdminEndedMatchDef = eventDef('ADMIN_ENDED_MATCH', {
		...BaseEventProperties,
		source: ActionSourceSchema,
	})

	export type AdminEndedMatch = z.infer<(typeof AdminEndedMatchDef)['schema']>
	export const AdminEndedMatchMatcher = createLogMatcher({
		event: AdminEndedMatchDef,
		regex: new RegExp(String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Match ended from ${ACTION_SOURCE_REGEX_SRC}`),
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				source: parseActionSource(args),
			}
		},
	})

	export const PlayerConnectedDef = eventDef('PLAYER_CONNECTED', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('eos', 'playerController'),
		ip: z.union([z.ipv4(), z.ipv6()]),
	})
	export type PlayerConnected = z.infer<(typeof PlayerConnectedDef)['schema']>
	export const PlayerConnectedMatcher = createLogMatcher({
		event: PlayerConnectedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: PostLogin: NewPlayer: BP_PlayerController\w*_C .+PersistentLevel\.([^\s]+) \(IP: ([\d.]+) \| Online IDs:([^)|]+)\)/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				playerIds: PlayerIds.parse({ idsStr: args[5], playerController: args[3] }),
				ip: args[4],
			}
		},
	})

	export const PlayerDisconnectedDef = eventDef('PLAYER_DISCONNECTED', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('eos', 'playerController'),
		ip: z.union([z.ipv4(), z.ipv6()]),
	})
	export type PlayerDisconnected = z.infer<(typeof PlayerDisconnectedDef)['schema']>
	// Parses UNetDriver::RemoveClientConnection rather than the earlier "Sending CloseBunch" line: CloseBunch
	// fires before the disconnect fully settles, so e.g. a wounded player's Die() lands *after* it, which
	// misorders death handling relative to the disconnect. RemoveClientConnection is the last line of the
	// disconnect sequence. Restricted to GameNetDriver connections: the same line is also emitted for
	// BeaconNetDriver (join-queue) connections closing, which carry the player's EOS but PC: NULL and are not
	// real game disconnects (~60% of raw RemoveClientConnection lines on a busy server are beacon closes).
	export const PlayerDisconnectedMatcher = createLogMatcher({
		event: PlayerDisconnectedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogNet: UNetDriver::RemoveClientConnection - Removed address ([\d.]+):[\d]+ from MappedClientConnections for: \[UNetConnection\] RemoteAddr: [\d.]+:[\d]+, Name: \w+EOSIpNetConnection_[0-9]+, Driver: Name:GameNetDriver Def:GameNetDriver \w+NetDriver_[0-9]+, IsServer: YES, PC: ([^ ]+), Owner: [^ ]+, UniqueId: RedpointEOS:([\d\w]+)/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				ip: args[3],
				playerIds: PlayerIds.parse({
					playerController: args[4],
					eos: args[5],
				}),
			}
		},
	})

	export const PlayerJoinSuccededDef = eventDef('PLAYER_JOIN_SUCCEEDED', {
		...BaseEventProperties,
		player: PlayerIds.IdFields('usernameNoTag'),
	})

	export type PlayerJoinSucceeded = z.infer<(typeof PlayerJoinSuccededDef)['schema']>
	export const PlayerJoinSuccededMatcher = createLogMatcher({
		event: PlayerJoinSuccededDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogNet: Join succeeded: (.+)/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				player: PlayerIds.parse({ usernameNoTag: args[3] }),
			}
		},
	})

	// killed: the line's damage was the hit that killed, outright or while the victim was wounded.
	// diedOfWounds: the victim bled out or gave up while wounded. The log does not distinguish the two.
	export const DeathVariantSchema = z.enum(['killed', 'diedOfWounds'])
	export type DeathVariant = z.infer<typeof DeathVariantSchema>

	// KillingDamage=-300 is the only negative value Die() logs, and marks a death from wounds. On those lines the
	// attacker is whoever last wounded the victim, and `caused by` names the victim's own soldier pawn, not a weapon.
	export const DIED_OF_WOUNDS_DAMAGE = -300

	export const PlayerDiedDef = eventDef('PLAYER_DIED', {
		...BaseEventProperties,
		damage: z.number(),
		deathVariant: DeathVariantSchema,
		// the blueprint of the `caused by` actor. null when the log records `caused by nullptr` (the actor was already
		// gone), even though the attacker is known
		damageSource: z.string().nullable(),
		// null when the line's IDs are INVALID (`from nullptr`, or a bot's controller): the death still costs a ticket
		attackerIds: PlayerIds.IdFields('eos', 'playerController').nullable(),
		victimIds: PlayerIds.IdFields('username'),
	})

	export type PlayerDied = z.infer<(typeof PlayerDiedDef)['schema']>
	export const PlayerDiedMatcher = createLogMatcher({
		event: PlayerDiedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer](?:ASQSoldier::)?Die\(\): Player:(.+) KillingDamage=(-?[0-9.]+) from [A-z_0-9]+ \(Online IDs:([^)|]+)\| Contoller ID: ([\w\d]+)\) caused by (\S+)/,
		onMatch: (args) => {
			const damage = parseFloat(args[4])
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				victimIds: PlayerIds.parse({ username: args[3] }),
				damage,
				deathVariant: damage === DIED_OF_WOUNDS_DAMAGE ? 'diedOfWounds' : 'killed',
				attackerIds: args[5].includes('INVALID') ? null : PlayerIds.parse({ idsStr: args[5], playerController: args[6] }),
				damageSource: normalizeWeapon(args[7]),
			}
		},
	})

	export const PlayerWoundedDef = eventDef('PLAYER_WOUNDED', {
		...BaseEventProperties,
		damage: z.number(),
		// the blueprint of the `caused by` actor. null when the log records `caused by nullptr` (the actor was already
		// gone), even though the attacker is known
		damageSource: z.string().nullable(),
		// null when the line's IDs are INVALID (`from nullptr`, or a bot's controller)
		attackerIds: PlayerIds.IdFields('eos', 'playerController').nullable(),
		victimIds: PlayerIds.IdFields('username'),
	})
	export type PlayerWounded = z.infer<(typeof PlayerWoundedDef)['schema']>
	export const PlayerWoundedMatcher = createLogMatcher({
		event: PlayerWoundedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer](?:ASQSoldier::)?Wound\(\): Player:(.+) KillingDamage=(?:-)*([0-9.]+) from ([A-z_0-9]+) \(Online IDs:([^)|]+)\| Controller ID: ([\w\d]+)\) caused by (\S+)/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				victimIds: PlayerIds.parse({ username: args[3] }),
				damage: parseFloat(args[4]),
				attackerIds: args[6].includes('INVALID') ? null : PlayerIds.parse({ idsStr: args[6], playerController: args[7] }),
				damageSource: normalizeWeapon(args[8]),
			}
		},
	})

	export const PlayerRevivedDef = eventDef('PLAYER_REVIVED', {
		...BaseEventProperties,
		reviverIds: PlayerIds.IdFields('eos', 'username'),
		revivedIds: PlayerIds.IdFields('eos', 'username'),
	})
	export type PlayerRevived = z.infer<(typeof PlayerRevivedDef)['schema']>
	// The game pads both names with a variable run of spaces, which PlayerIds.parse trims.
	export const PlayerRevivedMatcher = createLogMatcher({
		event: PlayerRevivedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: (.+?) \(Online IDs:([^)]+)\) has revived (.+?) \(Online IDs:([^)]+)\)\./,
		onMatch: (args) => {
			const reviverIds = PlayerIds.parse({ username: args[3], idsStr: args[4] })
			const revivedIds = PlayerIds.parse({ username: args[5], idsStr: args[6] })
			if (!reviverIds.eos || !revivedIds.eos) return null
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				reviverIds,
				revivedIds,
			}
		},
	})

	export const AdminBroadcastDef = eventDef('ADMIN_BROADCAST', {
		...BaseEventProperties,
		message: z.string(),
		source: ActionSourceSchema.optional(),

		// deprecated
		from: z.union([z.literal('RCON'), z.literal('unknown'), PlayerIds.Schema]).optional(),
	})

	export type AdminBroadcast = z.infer<(typeof AdminBroadcastDef)['schema']>
	export const AdminBroadcastMatcher = createLogMatcher({
		event: AdminBroadcastDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Message broadcasted <([\s\S]+)> from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => {
			const source = parseActionSource(args)
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				message: args[3],
				source,
			}
		},
	})

	// Read from the log rather than the RCON chat stream, which does not echo every warn another RCON client sends.
	export const PlayerWarnedDef = eventDef('PLAYER_WARNED', {
		...BaseEventProperties,
		reason: z.string(),
		playerIds: PlayerIds.IdFields('username'),
		source: ActionSourceSchema,
	})

	export type PlayerWarned = z.infer<(typeof PlayerWarnedDef)['schema']>
	export const PlayerWarnedMatcher = createLogMatcher({
		event: PlayerWarnedDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Remote admin has warned player (.*?)\. Message was "([\s\S]*)" from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			playerIds: PlayerIds.parse({ username: args[3] }),
			reason: args[4],
			source: parseActionSource(args),
		}),
	})

	export const MapSetDef = eventDef('MAP_SET', {
		...BaseEventProperties,
		nextLayer: z.string().trim(),
		nextFactions: z.string().trim().optional(),
		source: ActionSourceSchema,
	})

	export type MapSet = z.infer<(typeof MapSetDef)['schema']>
	export const MapSetMatcher = createLogMatcher({
		event: MapSetDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Set next layer to ([^\s]+)(?: ([^[]+))? from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				nextLayer: args[3],
				nextFactions: args[4]?.trim(),
				source: parseActionSource(args),
			}
		},
	})

	export const LayerChangedDef = eventDef('LAYER_CHANGED', {
		...BaseEventProperties,
		layer: z.string().trim(),
		source: ActionSourceSchema,
	})

	export type LayerChanged = z.infer<(typeof LayerChangedDef)['schema']>
	export const LayerChangedMatcher = createLogMatcher({
		event: LayerChangedDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Change layer to( [^\s]+)( [^\s]+)??( [^\s]+)? ?from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => {
			const source = parseActionSource(args)
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				layer: `${args[3]} ${args[4] ?? ''} ${args[5] ?? ''}`.trim().replace(/\s+/g, ' '),
				source,
			}
		},
	})

	// Squad's own in-game vote (enabled with AdminEnableVoting). Its outcome overwrites whatever SLM set as the
	// next layer, so SLM has to stand down while one is running.
	//
	// One vote runs through several containers in turn -- the map and gamemode first, then each team's faction --
	// so `container` names the stage, not a kind of vote. Nothing branches on it: a vote being under way at all is
	// what decides the next layer, and that is the only question anything here asks.
	export const IngameVoteStartedDef = eventDef('INGAME_VOTE_STARTED', {
		...BaseEventProperties,
		container: z.string().trim(),
	})
	export type IngameVoteStarted = z.infer<(typeof IngameVoteStartedDef)['schema']>
	export const IngameVoteStartedMatcher = createLogMatcher({
		event: IngameVoteStartedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: Vote: Create new container: (\S+)/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				container: args[3],
			}
		},
	})

	// `RegenerateVote` is the server's re-roll option rather than something players can end up playing, so it is
	// dropped: everything left is a layer (or faction) the vote may actually resolve to.
	export const IngameVoteChoicesDef = eventDef('INGAME_VOTE_CHOICES', {
		...BaseEventProperties,
		choices: z.array(z.string()),
	})
	export type IngameVoteChoices = z.infer<(typeof IngameVoteChoicesDef)['schema']>
	export const IngameVoteChoicesMatcher = createLogMatcher({
		event: IngameVoteChoicesDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: Vote Possible choices: (.+)/s,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				choices: args[3]
					.trim()
					.split(/\s+/)
					.filter((choice) => choice !== 'RegenerateVote'),
			}
		},
	})

	export const KickingPlayerDef = eventDef('KICKING_PLAYER', {
		...BaseEventProperties,
		reason: z.string().trim(),
		playerIds: PlayerIds.IdFields('username'),
	})

	export type KickingPlayer = z.infer<(typeof KickingPlayerDef)['schema']>
	export const KickingPlayerMatcher = createLogMatcher({
		event: KickingPlayerDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogOnlineGame: Display: Kicking player:\s+(.+?)\s+;\s+Reason\s+=\s+(.+)/,
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				playerIds: PlayerIds.parse({ username: args[3] }),
				reason: args[4],
			}
		},
	})

	export const PlayerKickedDef = eventDef('PLAYER_KICKED', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('username', 'eos'),
		source: ActionSourceSchema,
	})

	export type PlayerKicked = z.infer<(typeof PlayerKickedDef)['schema']>
	export const PlayerKickedMatcher = createLogMatcher({
		event: PlayerKickedDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Kicked player \d+\. \[Online IDs=([^\]]+)\]\s+(.+) from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				playerIds: PlayerIds.parse({ username: args[4], idsStr: args[3] }),
				source: parseActionSource(args),
			}
		},
	})

	export const PlayerAddedToTeamDef = eventDef('PLAYER_ADDED_TO_TEAM', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('username'),
		teamId: TeamIdSchema,
	})

	export type PlayerAddedToTeam = z.infer<(typeof PlayerAddedToTeamDef)['schema']>
	export const PlayerAddedToTeamMatcher = createLogMatcher({
		event: PlayerAddedToTeamDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: Player\s+(.+) has been added to Team ([12])/,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			playerIds: PlayerIds.parse({ username: args[3] }),
			teamId: parseInt(args[4]) as 1 | 2,
		}),
	})

	export const PlayerRestartedDef = eventDef('PLAYER_RESTARTED', {
		...BaseEventProperties,
		playerController: z.string(),
		deployRole: z.string(),
	})

	export type PlayerRestarted = z.infer<(typeof PlayerRestartedDef)['schema']>
	export const PlayerRestartedMatcher = createLogMatcher({
		event: PlayerRestartedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer]RestartPlayer\(\): On Server PC=(.+?) Spawn=\S+ DeployRole=(\S+)/,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			playerController: args[3],
			deployRole: args[4],
		}),
	})

	// AdminForceTeamChange. The log doesn't state the destination team (it's a swap), so the handler derives it.
	export const ForcedTeamChangeDef = eventDef('ADMIN_FORCED_TEAM_CHANGE', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('username', 'eos'),
		source: ActionSourceSchema,
	})
	export type ForcedTeamChange = z.infer<(typeof ForcedTeamChangeDef)['schema']>
	export const ForcedTeamChangeMatcher = createLogMatcher({
		event: ForcedTeamChangeDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Forced team change for player \d+\. \[Online IDs=\s*([^\]]+)\]\s+(.+?) from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				playerIds: PlayerIds.parse({ username: args[4], idsStr: args[3] }),
				source: parseActionSource(args),
			}
		},
	})

	// AdminDisbandSquad
	export const SquadDisbandedDef = eventDef('ADMIN_DISBANDED_SQUAD', {
		...BaseEventProperties,
		squadId: z.number(),
		teamId: TeamIdSchema,
		squadName: z.string(),
		source: ActionSourceSchema,
	})
	export type SquadDisbanded = z.infer<(typeof SquadDisbandedDef)['schema']>
	export const SquadDisbandedMatcher = createLogMatcher({
		event: SquadDisbandedDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Remote admin disbanded squad (\d+) on team (\d+), named "(.*)" from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				squadId: Number(args[3]),
				teamId: parseInt(args[4]) as 1 | 2,
				squadName: args[5],
				source: parseActionSource(args),
			}
		},
	})

	// AdminRemovePlayerFromSquad. The log only carries the display name (no online ids), so the handler resolves by username.
	export const PlayerRemovedFromSquadDef = eventDef('ADMIN_REMOVED_FROM_SQUAD', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('username'),
		source: ActionSourceSchema,
	})
	export type PlayerRemovedFromSquad = z.infer<(typeof PlayerRemovedFromSquadDef)['schema']>
	export const PlayerRemovedFromSquadMatcher = createLogMatcher({
		event: PlayerRemovedFromSquadDef,
		regex: new RegExp(
			String.raw`^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquad: ADMIN COMMAND: Player\s+(.+?) was removed from squad from ${ACTION_SOURCE_REGEX_SRC}`,
		),
		onMatch: (args) => {
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				playerIds: PlayerIds.parse({ username: args[3] }),
				source: parseActionSource(args),
			}
		},
	})

	// ---- vehicle and deployable damage. See destruction.models.ts for how these become destroyed events.

	// The raw damage one component of a vehicle or deployable took, before armour. Carries the damage type, which
	// the health lines below do not, and names the vehicle by its actor even when the health line names a player.
	export const DamageAppliedDef = eventDef('DAMAGE_APPLIED', {
		...BaseEventProperties,
		actor: z.string(),
		damage: z.number(),
		damageType: z.string(),
	})
	export type DamageApplied = z.infer<(typeof DamageAppliedDef)['schema']>
	export const DamageAppliedMatcher = createLogMatcher({
		event: DamageAppliedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer](?:TraceAndMessageClient|TakeDamage)\(\): (?:SQVehicleSeat|SQVehicle|ASQDeployable)::TakeDamage(?:\[\w+])? (\S+) for ([0-9.]+) damage \(type=(\S+)\)/,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			actor: args[3],
			damage: parseFloat(args[4]),
			damageType: args[5],
		}),
	})

	// A vehicle's health after a hit. `subject` is the vehicle's actor when it is empty, and an occupant's name when
	// it is crewed. `causer` is a blueprint actor, or an occupant's name when the damage came from a crewed vehicle.
	export const VehicleHealthChangedDef = eventDef('VEHICLE_HEALTH_CHANGED', {
		...BaseEventProperties,
		subject: z.string(),
		damage: z.number(),
		causer: z.string(),
		instigatorIds: PlayerIds.IdFields('eos').nullable(),
		health: z.number(),
	})
	export type VehicleHealthChanged = z.infer<(typeof VehicleHealthChangedDef)['schema']>
	export const VehicleHealthChangedMatcher = createLogMatcher({
		event: VehicleHealthChangedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer]TraceAndMessageClient\(\): (.+?): (-?[0-9.]+) damage taken by causer (.+?) instigator \(Online Ids: .*\)(?: (EOS: \w+ \w+: \w+)| INVALID) health remaining (-?[0-9.]+)$/,
		onMatch: (args) => ({
			raw: args[0],
			time: parseTimestamp(args[1]),
			chainID: args[2],
			subject: args[3],
			damage: parseFloat(args[4]),
			causer: args[5],
			instigatorIds: args[6] ? PlayerIds.parse({ idsStr: args[6] }) : null,
			health: parseFloat(args[7]),
		}),
	})

	// A deployable's health after a hit. The instigator is a name, with online ids only when a player was behind it.
	export const DeployableHealthChangedDef = eventDef('DEPLOYABLE_HEALTH_CHANGED', {
		...BaseEventProperties,
		actor: z.string(),
		damage: z.number(),
		causer: z.string(),
		instigatorIds: PlayerIds.IdFields('eos').nullable(),
		health: z.number(),
	})
	export type DeployableHealthChanged = z.infer<(typeof DeployableHealthChangedDef)['schema']>
	export const DeployableHealthChangedMatcher = createLogMatcher({
		event: DeployableHealthChangedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer]TakeDamage\(\): (\S+): (-?[0-9.]+) damage taken by causer (.+?) instigator .*?(?: \(Online IDs: ([^)]*)\))? health remaining (-?[0-9.]+)$/,
		onMatch: (args) => {
			const ids = args[6] && args[6].includes('EOS:') ? PlayerIds.parse({ idsStr: args[6] }) : null
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				actor: args[3],
				damage: parseFloat(args[4]),
				causer: args[5],
				instigatorIds: ids?.eos ? ids : null,
				health: parseFloat(args[7]),
			}
		},
	})

	// `pawn` is the vehicle's actor for its own seats, and a turret's actor for a turret seat. `assetClass` is always
	// the vehicle's blueprint, which is the only link from a turret back to the vehicle it sits on. Every seat is a
	// pawn of its own, so no two seats share one.
	export const VehicleEnteredDef = eventDef('VEHICLE_ENTERED', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('eos', 'username'),
		pawn: z.string(),
		assetClass: z.string(),
		seat: z.number(),
	})
	export type VehicleEntered = z.infer<(typeof VehicleEnteredDef)['schema']>
	export const VehicleEnteredMatcher = createLogMatcher({
		event: VehicleEnteredDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer]OnPossess\(\): PC=(.+?) \(Online IDs: ([^)]*)\) Entered Vehicle Pawn=(\S+) \(Asset Name = (\S+)\).* Seat Number=(\d+)/,
		onMatch: (args) => {
			const playerIds = PlayerIds.parse({ username: args[3], idsStr: args[4] })
			if (!playerIds.eos) return null
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				playerIds,
				pawn: args[5],
				assetClass: args[6],
				seat: parseInt(args[7]),
			}
		},
	})

	export const VehicleExitedDef = eventDef('VEHICLE_EXITED', {
		...BaseEventProperties,
		playerIds: PlayerIds.IdFields('eos', 'username'),
	})
	export type VehicleExited = z.infer<(typeof VehicleExitedDef)['schema']>
	export const VehicleExitedMatcher = createLogMatcher({
		event: VehicleExitedDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)]LogSquadTrace: \[DedicatedServer]OnUnPossess\(\): PC=(.+?) \(Online IDs: ([^)]*)\) Exited Vehicle Pawn=/,
		onMatch: (args) => {
			const playerIds = PlayerIds.parse({ username: args[3], idsStr: args[4] })
			if (!playerIds.eos) return null
			return {
				raw: args[0],
				time: parseTimestamp(args[1]),
				chainID: args[2],
				playerIds,
			}
		},
	})

	const UnknownEventDef = eventDef('UNKNOWN', {
		...BaseEventProperties,
	})
	export type UnknownEvent = z.infer<(typeof UnknownEventDef)['schema']>
	export const UnknownEventMatcher = createLogMatcher({
		event: UnknownEventDef,
		regex: /^\[([0-9.:-]+)]\[([ 0-9]*)](.*)$/s,
		onMatch: (m) => ({
			raw: m[0],
			time: parseTimestamp(m[1]),
			chainID: m[2].trim(),
		}),
	})

	export type ToEventMap<E extends SquadLogEvent> = {
		[e in E['type']]: (evt: Extract<E, { type: e }>) => void
	}

	export const EventMatchers = [
		NewGameEventMatcher,
		RoundWinnerEventMatcher,
		RoundDecidedWinnerMatcher,
		RoundDecidedLoserMatcher,
		RoundEndedMatcher,
		AdminEndedMatchMatcher,
		PlayerConnectedMatcher,
		PlayerDisconnectedMatcher,
		PlayerJoinSuccededMatcher,
		PlayerDiedMatcher,
		PlayerWoundedMatcher,
		PlayerRevivedMatcher,
		AdminBroadcastMatcher,
		PlayerWarnedMatcher,
		LayerChangedMatcher,
		MapSetMatcher,
		IngameVoteStartedMatcher,
		IngameVoteChoicesMatcher,
		KickingPlayerMatcher,
		PlayerKickedMatcher,
		PlayerAddedToTeamMatcher,
		PlayerRestartedMatcher,
		ForcedTeamChangeMatcher,
		SquadDisbandedMatcher,
		PlayerRemovedFromSquadMatcher,
		DamageAppliedMatcher,
		VehicleHealthChangedMatcher,
		DeployableHealthChangedMatcher,
		VehicleEnteredMatcher,
		VehicleExitedMatcher,
		FlagCapturedMatcher,
		FlagNeutralizedMatcher,
		FobRadioPlacedMatcher,
		UnknownEventMatcher,
	] as const

	export const EventMatcherIndex = indexByCategory(EventMatchers)

	type LogEventType = (typeof EventMatchers)[number]['event']['type']
	export const LOG_EVENT_TYPES = z.enum(EventMatchers.map((m) => m.event.type) as [LogEventType, ...LogEventType[]])

	export function isLogEvent<T extends { type: string }>(event: T): event is Extract<T, { type: LogEventType }> {
		return (LOG_EVENT_TYPES.options as string[]).includes(event.type)
	}

	export type Event =
		| RoundEnded
		| RoundDecidedWinner
		| RoundDecidedLoser
		| AdminEndedMatch
		| RoundTeamOutcome
		| NewGame
		| PlayerConnected
		| PlayerDisconnected
		| PlayerJoinSucceeded
		| PlayerDied
		| PlayerWounded
		| PlayerRevived
		| AdminBroadcast
		| PlayerWarned
		| MapSet
		| LayerChanged
		| IngameVoteStarted
		| IngameVoteChoices
		| KickingPlayer
		| PlayerKicked
		| PlayerAddedToTeam
		| PlayerRestarted
		| ForcedTeamChange
		| SquadDisbanded
		| PlayerRemovedFromSquad
		| DamageApplied
		| VehicleHealthChanged
		| DeployableHealthChanged
		| VehicleEntered
		| VehicleExited
		| FlagCaptured
		| FlagNeutralized
		| FobRadioPlaced
		| UnknownEvent

	const TIMESTAMP = /^(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2}):(\d{3})$/
	// every log entry carries one, and dateFns.parse costs most of what parsing an entry does. Anything the fast
	// path can't vouch for goes through dateFns, so an out-of-range field reads the same either way.
	export function parseTimestamp(raw: string) {
		const m = TIMESTAMP.exec(raw)
		if (m) {
			const [year, month, day, hour, minute, second, ms] = [+m[1], +m[2], +m[3], +m[4], +m[5], +m[6], +m[7]]
			const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms))
			if (
				date.getUTCFullYear() === year &&
				date.getUTCMonth() === month - 1 &&
				date.getUTCDate() === day &&
				date.getUTCHours() === hour &&
				date.getUTCMinutes() === minute &&
				date.getUTCSeconds() === second
			) {
				return date.getTime()
			}
		}
		return dateFns.parse(raw + 'Z', 'yyyy.MM.dd-HH.mm.ss:SSSX', new Date()).getTime()
	}

	// Normalizes the `caused by <token>` weapon from Die()/Wound() lines.
	// `nullptr` (weapon actor already destroyed) -> null; blueprint instances `<Name>_C` / `<Name>_C_<instanceId>` -> `<Name>`; anything else kept verbatim.
	function normalizeWeapon(token: string): string | null {
		if (token === 'nullptr') return null
		const match = token.match(/^(.+)_C(?:_\d+)?$/)
		return match ? match[1] : token
	}

	// positional: only joins a primary that precedes it in the tick. For members that also occur on their own, where
	// an unrelated earlier line would otherwise be absorbed.
	type ChainItemOptions = { primary?: boolean; optional?: boolean; positional?: boolean }
	const CHAIN_ITEM_OPTIONS_PROPS = ['primary', 'optional', 'positional'] as const
	type ChainItem = { event: EventSchema } & ChainItemOptions
	type ChainDef = readonly (EventSchema | ChainItem)[]

	const LOG_CHAINS = {
		PLAYER_CONNECTED_CHAIN: [
			{ event: PlayerConnectedDef, primary: true },
			PlayerJoinSuccededDef,
			{ event: PlayerAddedToTeamDef, optional: true },
			// the joining player's first RestartPlayer. Its role's faction gives the team when the added-to-team line is missing
			{ event: PlayerRestartedDef, optional: true, positional: true },
		],
		ROUND_ENDED_CHAIN: [
			{ event: RoundEndedDef, primary: true },
			{ event: RoundDecidedWinnerDef, optional: true },
			{ event: RoundDecidedLoserDef, optional: true },
			{ event: AdminEndedMatchDef, optional: true },
			{ event: LayerChangedDef, optional: true },
		],
		// PLAYER_KICKED is an ADMIN COMMAND line, so a kick no admin issued logs only the Kicking line
		PLAYER_KICKED_CHAIN: [
			{ event: KickingPlayerDef, primary: true },
			{ event: PlayerKickedDef, optional: true },
		],
		// the choices line precedes the container it belongs to within the tick, which partitionTick allows for
		INGAME_VOTE_CHAIN: [
			{ event: IngameVoteStartedDef, primary: true },
			{ event: IngameVoteChoicesDef, optional: true },
		],
	} as const satisfies Record<string, ChainDef>

	type GetEventSchema<T> = T extends EventSchema ? T : T extends { event: infer E extends EventSchema } ? E : never

	type ChainEvents<Chain extends ChainDef> = {
		[Item in Exclude<Chain[number], { optional: true }> as GetEventSchema<Item>['type']]: z.infer<GetEventSchema<Item>['schema']>
	} & { [Item in Extract<Chain[number], { optional: true }> as GetEventSchema<Item>['type']]?: z.infer<GetEventSchema<Item>['schema']> }

	type ChainEvent<K extends keyof typeof LOG_CHAINS> = { type: K; events: ChainEvents<(typeof LOG_CHAINS)[K]>; time: number }
	export type AnyChainEvent = { [K in keyof typeof LOG_CHAINS]: ChainEvent<K> }[keyof typeof LOG_CHAINS]
	type ChainMemberType = GetEventSchema<(typeof LOG_CHAINS)[keyof typeof LOG_CHAINS][number]>['type']
	export type NonChainEvent = Exclude<Event, { type: ChainMemberType }>
	export type ParsedEvent = AnyChainEvent | NonChainEvent

	function toChainItem(item: ChainDef[number]): ChainItem {
		if ('event' in item) return item
		return { event: item } as ChainItem
	}

	function validateChainEvent(event: AnyChainEvent, chainDef: ChainDef): Error[] {
		const errors: Error[] = []
		for (const _item of chainDef) {
			const item = toChainItem(_item)
			if (!item.optional && !(item.event.type in event.events)) {
				errors.push(new Error(`Missing required event: ${item.event.type}`))
			}
		}
		return errors
	}

	type ChainInstance = { chainKey: keyof typeof LOG_CHAINS; primaryIndex: number; time: number; events: Record<string, Event> }

	// A chainID is an engine tick, not a chain: events belonging to no chain, and several instances of the same
	// chain, routinely share one. Partition rather than select, so nothing in the tick is discarded.
	function partitionTick(events: Event[], errors: Error[]): ParseOutputEvent[] {
		const instanceByIndex = new Map<number, ChainInstance>()
		const instances: ChainInstance[] = []
		events.forEach((event, i) => {
			const membership = EVENT_CHAIN_MAP.get(event.type)
			if (!membership?.primary) return
			const instance: ChainInstance = {
				chainKey: membership.chainKey,
				primaryIndex: i,
				time: event.time,
				events: { [event.type]: event },
			}
			instanceByIndex.set(i, instance)
			instances.push(instance)
		})

		const absorbed = new Set<number>()
		events.forEach((event, i) => {
			if (instanceByIndex.has(i)) return
			const membership = EVENT_CHAIN_MAP.get(event.type)
			if (!membership) return
			// a member can precede its own primary within a tick (LAYER_CHANGED before ROUND_ENDED), so fall back
			// past the positional match
			const wants = (inst: ChainInstance) => inst.chainKey === membership.chainKey && !inst.events[event.type]
			const instance =
				instances.findLast((inst) => wants(inst) && inst.primaryIndex < i) ??
				(membership.positional ? undefined : instances.find(wants))
			if (!instance) return
			instance.events[event.type] = event
			absorbed.add(i)
		})

		const results: ParseOutputEvent[] = []
		events.forEach((event, i) => {
			const instance = instanceByIndex.get(i)
			if (!instance) {
				if (!absorbed.has(i)) results.push(event as NonChainEvent)
				return
			}
			const chainEvent = { type: instance.chainKey, events: instance.events, time: instance.time } as AnyChainEvent
			const chainErrors = validateChainEvent(chainEvent, LOG_CHAINS[instance.chainKey])
			if (chainErrors.length > 0) errors.push(...chainErrors)
			else results.push(chainEvent)
		})
		return results
	}

	type ChainMembership = { chainKey: keyof typeof LOG_CHAINS } & ChainItemOptions
	const EVENT_CHAIN_MAP: Map<string, ChainMembership> = new Map()
	for (const chainKey of Object.keys(LOG_CHAINS) as (keyof typeof LOG_CHAINS)[]) {
		const chainDef = LOG_CHAINS[chainKey]
		for (let i = 0; i < chainDef.length; i++) {
			const item = toChainItem(chainDef[i])
			EVENT_CHAIN_MAP.set(item.event.type, { chainKey, ...Obj.selectProps(item, CHAIN_ITEM_OPTIONS_PROPS) })
		}
	}
}

// grants for the squad-server:timeout-players permission, which is capped by duration rather than matched exactly
export namespace Grants {
	// a null serverId (a timeout whose issuing server is gone) can only be satisfied by an all-servers grant
	export function anyTimeout(serverId: string | null): RBAC.Req {
		return RBAC.Req.timeout(serverId)
	}

	export function satisfyingTimeout(serverId: string, timeoutMs: number): RBAC.Req {
		return RBAC.Req.timeout(serverId, timeoutMs)
	}
}

// inside the namespace, `Player` is Ctx.Player, so the roster type needs an alias to stay reachable
type PlayerPayload = Player

export namespace Ctx {
	export type Player = CS.Ctx & {
		player: PlayerPayload
	}
	export const PlayerDef = CD.defCtx<Player>()(['player'], { name: 'player' })

	// width pun on `player`, same shape as USR.Ctx / USR.Ctx.Id
	export type Ids<T extends PlayerIds.Fields = 'eos'> = {
		player: {
			ids: PlayerIds.IdQuery<T>
		}
	}

	export type UserOrPlayer = Partial<USR.Ctx> & Partial<Player>
}
