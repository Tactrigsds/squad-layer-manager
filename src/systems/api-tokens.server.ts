// The bearer tokens the MCP and REST endpoints authenticate with: personal access tokens, which a user creates and
// manages here, and the access and refresh tokens of an OAuth grant, which oauth.server.ts issues through
// issueGrant and refreshGrant. Token format in api-tokens.models.ts.

import * as E from 'drizzle-orm'
import * as Crypto from 'node:crypto'
import * as Zlib from 'node:zlib'

import * as Schema from '$root/drizzle/schema.ts'
import { z } from '@/lib/zod'
import * as AT from '@/models/api-tokens.models'
import * as AppEvents from '@/models/app-events.models'
import type * as CS from '@/models/context-shared.models'
import type * as USR from '@/models/users.models'
import * as RBAC from '@/rbac.models'
import type * as C from '@/server/context'
import * as DB from '@/server/db'
import { initModule } from '@/server/logger'
import { getOrpcBase } from '@/server/orpc-base'
import * as Sql from '@/server/sql'
import * as AppEventsSys from '@/systems/app-events.server'
import * as Rbac from '@/systems/rbac.server'
import * as Users from '@/systems/users.server'

const module = initModule('api-tokens')
const SQL = Sql.forModule(module)
const orpcBase = getOrpcBase(module)
let log!: CS.Logger

const Tokens = Schema.apiTokens
const Grants = Schema.oauthGrants
const Clients = Schema.oauthClients

export const ACCESS_TOKEN_TTL_MS = 60 * 60_000
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60_000
export const MAX_GRANTS_PER_USER = 25

namespace Q {
	const userP = SQL.params({ userId: Tokens.userId })
	export const tokensOfUser = SQL.def(
		'tokensOfUser',
		userP,
		SQL.select({ id: Tokens.id, name: Tokens.name, grant: Tokens.grant, createdAt: Tokens.createdAt, lastUsedAt: Tokens.lastUsedAt })
			.from(Tokens)
			.where(E.eq(Tokens.userId, userP.userId))
			.orderBy(E.desc(Tokens.createdAt)),
	)
	const idP = SQL.params({ id: Tokens.id })
	export const tokenById = SQL.def(
		'tokenById',
		idP,
		SQL.select({ userId: Tokens.userId, secretHash: Tokens.secretHash, grant: Tokens.grant, lastUsedAt: Tokens.lastUsedAt })
			.from(Tokens)
			.where(E.eq(Tokens.id, idP.id)),
	)
	const insertP = SQL.params({
		id: Tokens.id,
		userId: Tokens.userId,
		name: Tokens.name,
		secretHash: Tokens.secretHash,
		grant: Tokens.grant,
		createdAt: Tokens.createdAt,
	})
	export const insertToken = SQL.def('insertToken', insertP, SQL.insert(Tokens).values(insertP))
	const ownedP = SQL.params({ id: Tokens.id, userId: Tokens.userId })
	export const deleteOwnedToken = SQL.def(
		'deleteOwnedToken',
		ownedP,
		SQL.delete(Tokens)
			.where(E.and(E.eq(Tokens.id, ownedP.id), E.eq(Tokens.userId, ownedP.userId)))
			.returning({ id: Tokens.id, name: Tokens.name }),
	)
	const setGrantP = SQL.params({ id: Tokens.id, userId: Tokens.userId, grant: Tokens.grant })
	export const setOwnedTokenGrant = SQL.def(
		'setOwnedTokenGrant',
		setGrantP,
		SQL.update(Tokens)
			.set({ grant: setGrantP.grant })
			.where(E.and(E.eq(Tokens.id, setGrantP.id), E.eq(Tokens.userId, setGrantP.userId)))
			.returning({ name: Tokens.name }),
	)
	const touchP = SQL.params({ id: Tokens.id, lastUsedAt: Tokens.lastUsedAt })
	export const touchToken = SQL.def(
		'touchToken',
		touchP,
		SQL.update(Tokens).set({ lastUsedAt: touchP.lastUsedAt }).where(E.eq(Tokens.id, touchP.id)),
	)

	const grantsUserP = SQL.params({ userId: Grants.userId })
	export const grantsOfUser = SQL.def(
		'grantsOfUser',
		grantsUserP,
		SQL.select({
			id: Grants.id,
			clientName: Clients.name,
			grant: Grants.grant,
			createdAt: Grants.createdAt,
			lastUsedAt: Grants.lastUsedAt,
			refreshExpiresAt: Grants.refreshExpiresAt,
		})
			.from(Grants)
			.innerJoin(Clients, E.eq(Clients.id, Grants.clientId))
			.where(E.eq(Grants.userId, grantsUserP.userId))
			.orderBy(E.desc(Grants.createdAt)),
	)
	const grantIdP = SQL.params({ id: Grants.id })
	export const grantById = SQL.def(
		'grantById',
		grantIdP,
		SQL.select({
			userId: Grants.userId,
			clientId: Grants.clientId,
			clientName: Clients.name,
			grant: Grants.grant,
			accessHash: Grants.accessHash,
			accessExpiresAt: Grants.accessExpiresAt,
			refreshHash: Grants.refreshHash,
			refreshExpiresAt: Grants.refreshExpiresAt,
			lastUsedAt: Grants.lastUsedAt,
		})
			.from(Grants)
			.innerJoin(Clients, E.eq(Clients.id, Grants.clientId))
			.where(E.eq(Grants.id, grantIdP.id)),
	)
	const insertGrantP = SQL.params({
		id: Grants.id,
		userId: Grants.userId,
		clientId: Grants.clientId,
		grant: Grants.grant,
		accessHash: Grants.accessHash,
		accessExpiresAt: Grants.accessExpiresAt,
		refreshHash: Grants.refreshHash,
		refreshExpiresAt: Grants.refreshExpiresAt,
		createdAt: Grants.createdAt,
	})
	export const insertGrant = SQL.def('insertGrant', insertGrantP, SQL.insert(Grants).values(insertGrantP))
	const rotateP = SQL.params({
		id: Grants.id,
		oldRefreshHash: Grants.refreshHash,
		accessHash: Grants.accessHash,
		accessExpiresAt: Grants.accessExpiresAt,
		refreshHash: Grants.refreshHash,
		refreshExpiresAt: Grants.refreshExpiresAt,
	})
	// matches the refresh hash it replaces, so of two refreshes racing with one token, one fails
	export const rotateGrant = SQL.def(
		'rotateGrant',
		rotateP,
		SQL.update(Grants)
			.set({
				accessHash: rotateP.accessHash,
				accessExpiresAt: rotateP.accessExpiresAt,
				refreshHash: rotateP.refreshHash,
				refreshExpiresAt: rotateP.refreshExpiresAt,
			})
			.where(E.and(E.eq(Grants.id, rotateP.id), E.eq(Grants.refreshHash, rotateP.oldRefreshHash))),
	)
	export const deleteGrant = SQL.def(
		'deleteGrant',
		grantIdP,
		SQL.delete(Grants).where(E.eq(Grants.id, grantIdP.id)).returning({ id: Grants.id, userId: Grants.userId, clientId: Grants.clientId }),
	)
	const ownedGrantP = SQL.params({ id: Grants.id, userId: Grants.userId })
	export const deleteOwnedGrant = SQL.def(
		'deleteOwnedGrant',
		ownedGrantP,
		SQL.delete(Grants)
			.where(E.and(E.eq(Grants.id, ownedGrantP.id), E.eq(Grants.userId, ownedGrantP.userId)))
			.returning({ id: Grants.id, clientId: Grants.clientId }),
	)
	const setGrantGrantP = SQL.params({ id: Grants.id, userId: Grants.userId, grant: Grants.grant })
	export const setOwnedGrantGrant = SQL.def(
		'setOwnedGrantGrant',
		setGrantGrantP,
		SQL.update(Grants)
			.set({ grant: setGrantGrantP.grant })
			.where(E.and(E.eq(Grants.id, setGrantGrantP.id), E.eq(Grants.userId, setGrantGrantP.userId)))
			.returning({ clientId: Grants.clientId }),
	)
	const touchGrantP = SQL.params({ id: Grants.id, lastUsedAt: Grants.lastUsedAt })
	export const touchGrant = SQL.def(
		'touchGrant',
		touchGrantP,
		SQL.update(Grants).set({ lastUsedAt: touchGrantP.lastUsedAt }).where(E.eq(Grants.id, touchGrantP.id)),
	)
	const clientIdP = SQL.params({ id: Clients.id })
	export const clientName = SQL.def(
		'clientName',
		clientIdP,
		SQL.select({ name: Clients.name }).from(Clients).where(E.eq(Clients.id, clientIdP.id)),
	)
}

// last-used is shown to the minute, so writing it more often than that is wasted
const LAST_USED_WRITE_INTERVAL_MS = 60_000

// Aborted when the token or grant is revoked, so the streams it holds end with it. Created on first use, keyed by
// revocationKey.
const revocations = new Map<string, AbortController>()

export function setup() {
	log = module.getLogger()
}

export function crc32(data: string) {
	return Zlib.crc32(data)
}

function hashSecret(secret: string) {
	return Crypto.createHash('sha256').update(secret).digest('hex')
}

function revocationKey(kind: 'pat' | 'oauth', id: string) {
	return `${kind}:${id}`
}

function toTokenListItem(row: { id: string; name: string; grant: AT.Grant; createdAt: Date; lastUsedAt: Date | null }): AT.TokenListItem {
	return {
		id: row.id,
		name: row.name,
		displayPrefix: AT.displayPrefix(row.id),
		grant: row.grant,
		createdAt: row.createdAt.getTime(),
		lastUsedAt: row.lastUsedAt?.getTime() ?? null,
	}
}

export const router = {
	list: orpcBase.handler(async ({ context: ctx }) => {
		const userId = ctx.user.discordId
		const now = Date.now()
		const grants: AT.GrantListItem[] = []
		for (const row of DB.all(ctx, Q.grantsOfUser({ userId }))) {
			if (row.refreshExpiresAt.getTime() <= now) continue
			grants.push({
				id: row.id,
				clientName: row.clientName,
				grant: AT.readStoredGrant(row.grant),
				createdAt: row.createdAt.getTime(),
				lastUsedAt: row.lastUsedAt?.getTime() ?? null,
			})
		}
		const tokens = DB.all(ctx, Q.tokensOfUser({ userId })).map((row) => toTokenListItem({ ...row, grant: AT.readStoredGrant(row.grant) }))
		return { code: 'ok' as const, tokens, grants }
	}),

	// the only response that ever carries the whole token
	create: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ name: AT.TokenName, grant: AT.Grant }))
		.handler(async ({ input, context: ctx }) => {
			const userId = ctx.user.discordId
			const existing = DB.all(ctx, Q.tokensOfUser({ userId }))
			if (existing.length >= AT.MAX_TOKENS_PER_USER) return { code: 'err:too-many-tokens' as const, max: AT.MAX_TOKENS_PER_USER }
			const parts: AT.Parsed = { kind: 'pat', id: AT.randomBase62(AT.ID_LENGTH), secret: AT.randomBase62(AT.SECRET_LENGTH) }
			const createdAt = new Date()
			DB.transaction(ctx, {}, (ctx) => {
				DB.run(
					ctx,
					Q.insertToken({
						id: parts.id,
						userId,
						name: input.name,
						secretHash: hashSecret(parts.secret),
						grant: input.grant,
						createdAt,
					}),
				)
				recordTokenChange(ctx, userId, 'created', input.name, parts.id)
			})
			log.info('%s created access token %s', ctx.user.username, AT.displayPrefix(parts.id))
			return {
				code: 'ok' as const,
				token: AT.format(parts, crc32),
				item: toTokenListItem({ id: parts.id, name: input.name, grant: input.grant, createdAt, lastUsedAt: null }),
			}
		}),

	revoke: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ id: z.string() }))
		.handler(async ({ input, context: ctx }) => {
			const removed = DB.transaction(ctx, {}, (ctx) => {
				const rows = DB.all(ctx, Q.deleteOwnedToken({ id: input.id, userId: ctx.user.discordId }))
				if (rows.length === 0) return { code: 'err:not-found' as const }
				recordTokenChange(ctx, ctx.user.discordId, 'revoked', rows[0].name, input.id)
				return { code: 'ok' as const }
			})
			if (removed.code !== 'ok') return removed
			abortRevoked(revocationKey('pat', input.id))
			log.info('%s revoked access token %s', ctx.user.username, AT.displayPrefix(input.id))
			return { code: 'ok' as const }
		}),

	// ends the client's open streams, which reconnect under the new access
	updateAccess: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ kind: z.enum(['token', 'app']), id: z.string(), grant: AT.Grant }))
		.handler(async ({ input, context: ctx }) => {
			const userId = ctx.user.discordId
			const res = DB.transaction(ctx, {}, (ctx) => {
				if (input.kind === 'token') {
					const rows = DB.all(ctx, Q.setOwnedTokenGrant({ id: input.id, userId, grant: input.grant }))
					if (rows.length === 0) return { code: 'err:not-found' as const }
					recordTokenChange(ctx, userId, 'access-changed', rows[0].name, input.id)
					return { code: 'ok' as const }
				}
				const rows = DB.all(ctx, Q.setOwnedGrantGrant({ id: input.id, userId, grant: input.grant }))
				if (rows.length === 0) return { code: 'err:not-found' as const }
				recordGrantChange(ctx, userId, 'access-changed', clientNameOf(ctx, rows[0].clientId), input.id)
				return { code: 'ok' as const }
			})
			if (res.code !== 'ok') return res
			abortRevoked(revocationKey(input.kind === 'token' ? 'pat' : 'oauth', input.id))
			log.info('%s changed the access of %s %s', ctx.user.username, input.kind, input.id)
			return { code: 'ok' as const }
		}),

	revokeGrant: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ id: z.string() }))
		.handler(async ({ input, context: ctx }) => {
			const res = DB.transaction(ctx, {}, (ctx) => {
				const rows = DB.all(ctx, Q.deleteOwnedGrant({ id: input.id, userId: ctx.user.discordId }))
				if (rows.length === 0) return { code: 'err:not-found' as const }
				recordGrantChange(ctx, ctx.user.discordId, 'revoked', clientNameOf(ctx, rows[0].clientId), input.id)
				return { code: 'ok' as const }
			})
			if (res.code !== 'ok') return res
			abortRevoked(revocationKey('oauth', input.id))
			log.info('%s revoked OAuth grant %s', ctx.user.username, AT.displayPrefix(input.id, 'access'))
			return { code: 'ok' as const }
		}),
}

function clientNameOf(ctx: C.Db, clientId: string) {
	return DB.get(ctx, Q.clientName({ id: clientId }))?.name ?? clientId
}

function recordTokenChange(ctx: C.Db, userId: bigint, action: AppEvents.ApiTokenChanged['action'], name: string, tokenId: string) {
	AppEventsSys.persistAppEvent(
		ctx,
		AppEvents.create<AppEvents.ApiTokenChanged>({
			type: 'SLM_API_TOKEN_CHANGED',
			action,
			name,
			displayPrefix: AT.displayPrefix(tokenId),
			actor: { type: 'slm-user', userId },
			serverId: null,
			matchId: null,
			causeId: null,
		}),
	)
}

function recordGrantChange(ctx: C.Db, userId: bigint, action: AppEvents.OauthGrantChanged['action'], clientName: string, grantId: string) {
	AppEventsSys.persistAppEvent(
		ctx,
		AppEvents.create<AppEvents.OauthGrantChanged>({
			type: 'SLM_OAUTH_GRANT_CHANGED',
			action,
			clientName,
			displayPrefix: AT.displayPrefix(grantId, 'access'),
			actor: { type: 'slm-user', userId },
			serverId: null,
			matchId: null,
			causeId: null,
		}),
	)
}

function abortRevoked(key: string) {
	revocations.get(key)?.abort()
	revocations.delete(key)
}

function revocationSignal(key: string) {
	let controller = revocations.get(key)
	if (!controller) {
		controller = new AbortController()
		revocations.set(key, controller)
	}
	return controller.signal
}

export type IssuedTokens = { accessToken: string; refreshToken: string; expiresInSec: number; scope: string }

function newTokenPair(grantId: string) {
	const access: AT.Parsed = { kind: 'access', id: grantId, secret: AT.randomBase62(AT.SECRET_LENGTH) }
	const refresh: AT.Parsed = { kind: 'refresh', id: grantId, secret: AT.randomBase62(AT.SECRET_LENGTH) }
	const now = Date.now()
	return {
		access,
		refresh,
		accessHash: hashSecret(access.secret),
		refreshHash: hashSecret(refresh.secret),
		accessExpiresAt: new Date(now + ACCESS_TOKEN_TTL_MS),
		refreshExpiresAt: new Date(now + REFRESH_TOKEN_TTL_MS),
	}
}

function issued(pair: ReturnType<typeof newTokenPair>, grant: AT.Grant): IssuedTokens {
	return {
		accessToken: AT.format(pair.access, crc32),
		refreshToken: AT.format(pair.refresh, crc32),
		expiresInSec: ACCESS_TOKEN_TTL_MS / 1000,
		scope: AT.grantToScope(grant),
	}
}

// Records a user's authorization of an OAuth client and issues its first tokens. A user holding more than
// MAX_GRANTS_PER_USER loses the least recently used, since clients register afresh on every reconnect and leave the
// old grant behind.
export function issueGrant(ctx: C.Db, opts: { userId: bigint; clientId: string; grant: AT.Grant }): IssuedTokens {
	const grantId = AT.randomBase62(AT.ID_LENGTH)
	const pair = newTokenPair(grantId)
	const evicted: string[] = []
	DB.transaction(ctx, {}, (ctx) => {
		DB.run(
			ctx,
			Q.insertGrant({
				id: grantId,
				userId: opts.userId,
				clientId: opts.clientId,
				grant: opts.grant,
				accessHash: pair.accessHash,
				accessExpiresAt: pair.accessExpiresAt,
				refreshHash: pair.refreshHash,
				refreshExpiresAt: pair.refreshExpiresAt,
				createdAt: new Date(),
			}),
		)
		recordGrantChange(ctx, opts.userId, 'authorized', clientNameOf(ctx, opts.clientId), grantId)
		const held = DB.all(ctx, Q.grantsOfUser({ userId: opts.userId }))
		if (held.length <= MAX_GRANTS_PER_USER) return
		const byLastUse = held.toSorted((a, b) => (a.lastUsedAt ?? a.createdAt).getTime() - (b.lastUsedAt ?? b.createdAt).getTime())
		for (const row of byLastUse.slice(0, held.length - MAX_GRANTS_PER_USER)) {
			DB.run(ctx, Q.deleteGrant({ id: row.id }))
			evicted.push(row.id)
		}
	})
	for (const id of evicted) abortRevoked(revocationKey('oauth', id))
	return issued(pair, opts.grant)
}

export type RefreshResult = { code: 'ok'; tokens: IssuedTokens } | { code: 'err:invalid-grant' }

// Trades a refresh token for a new access token and refresh token. The old refresh token stops working.
export function refreshGrant(ctx: C.Db, refreshToken: string, clientId: string): RefreshResult {
	const parts = AT.parse(refreshToken, crc32)
	if (!parts || parts.kind !== 'refresh') return { code: 'err:invalid-grant' }
	const row = DB.get(ctx, Q.grantById({ id: parts.id }))
	if (!row || row.clientId !== clientId || !hashesMatch(row.refreshHash, hashSecret(parts.secret))) return { code: 'err:invalid-grant' }
	if (row.refreshExpiresAt.getTime() <= Date.now()) return { code: 'err:invalid-grant' }
	const pair = newTokenPair(parts.id)
	const { changes } = DB.run(
		ctx,
		Q.rotateGrant({
			id: parts.id,
			oldRefreshHash: row.refreshHash,
			accessHash: pair.accessHash,
			accessExpiresAt: pair.accessExpiresAt,
			refreshHash: pair.refreshHash,
			refreshExpiresAt: pair.refreshExpiresAt,
		}),
	)
	if (changes === 0) return { code: 'err:invalid-grant' }
	return { code: 'ok', tokens: issued(pair, AT.readStoredGrant(row.grant)) }
}

// RFC 7009: revokes the grant behind an access or refresh token. Answers the same whether or not anything was revoked.
export function revokeGrantByToken(ctx: C.Db, token: string, clientId: string | undefined) {
	const parts = AT.parse(token, crc32)
	if (!parts || parts.kind === 'pat') return
	const row = DB.get(ctx, Q.grantById({ id: parts.id }))
	if (!row || (clientId !== undefined && row.clientId !== clientId)) return
	const hash = parts.kind === 'access' ? row.accessHash : row.refreshHash
	if (!hashesMatch(hash, hashSecret(parts.secret))) return
	DB.transaction(ctx, {}, (ctx) => {
		DB.run(ctx, Q.deleteGrant({ id: parts.id }))
		recordGrantChange(ctx, row.userId, 'revoked', row.clientName, parts.id)
	})
	abortRevoked(revocationKey('oauth', parts.id))
}

export type BearerAuth =
	| { code: 'ok'; user: USR.User; credentialId: string; grant: AT.Grant; revoked: AbortSignal; expiresAt: Date | null }
	| { code: 'unauthorized:no-token' | 'unauthorized:malformed' | 'unauthorized:not-found' | 'unauthorized:expired' }
	| RBAC.PermissionDeniedResponse

// Resolves an `Authorization: Bearer <token>` header to the token's owner and grant. The owner must still be allowed to
// use SLM at all; what each call may do is checked per procedure, as for a browser session, against the permissions
// the grant leaves.
export async function authenticate(ctx: C.Db & CS.AbortSignal, authorization: string | undefined): Promise<BearerAuth> {
	const match = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization) : null
	if (!match) return { code: 'unauthorized:no-token' }
	const parts = AT.parse(match[1], crc32)
	if (!parts || parts.kind === 'refresh') return { code: 'unauthorized:malformed' }

	const now = new Date()
	let found: { userId: bigint; grant: AT.Grant; expiresAt: Date | null }
	if (parts.kind === 'pat') {
		const row = DB.get(ctx, Q.tokenById({ id: parts.id }))
		if (!row || !hashesMatch(row.secretHash, hashSecret(parts.secret))) return { code: 'unauthorized:not-found' }
		if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS) {
			DB.run(ctx, Q.touchToken({ id: parts.id, lastUsedAt: now }))
		}
		found = { userId: row.userId, grant: AT.readStoredGrant(row.grant), expiresAt: null }
	} else {
		const row = DB.get(ctx, Q.grantById({ id: parts.id }))
		if (!row || !hashesMatch(row.accessHash, hashSecret(parts.secret))) return { code: 'unauthorized:not-found' }
		if (row.accessExpiresAt.getTime() <= now.getTime()) return { code: 'unauthorized:expired' }
		if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS) {
			DB.run(ctx, Q.touchGrant({ id: parts.id, lastUsedAt: now }))
		}
		found = { userId: row.userId, grant: AT.readStoredGrant(row.grant), expiresAt: row.accessExpiresAt }
	}

	const owner = await tokenOwner(ctx, found.userId)
	if (owner.code !== 'ok') return owner
	return {
		code: 'ok',
		user: owner.user,
		credentialId: AT.displayPrefix(parts.id, parts.kind),
		grant: found.grant,
		revoked: revocationSignal(revocationKey(parts.kind === 'pat' ? 'pat' : 'oauth', parts.id)),
		expiresAt: found.expiresAt,
	}
}

// The user a token acts as, who must still be allowed to use SLM at all
export async function tokenOwner(
	ctx: C.Db & CS.AbortSignal,
	userId: bigint,
): Promise<{ code: 'ok'; user: USR.User } | { code: 'unauthorized:not-found' } | RBAC.PermissionDeniedResponse> {
	const denied = await Rbac.tryDenyPermissionsForUser({ ...ctx, user: { discordId: userId } }, RBAC.perm('site:authorized'))
	if (denied) return denied
	const dbUser = Users.getDbUser(ctx, userId)
	if (!dbUser) return { code: 'unauthorized:not-found' }
	return { code: 'ok', user: await Users.buildUser(dbUser) }
}

function hashesMatch(stored: string, given: string) {
	const a = Buffer.from(stored, 'hex')
	const b = Buffer.from(given, 'hex')
	return a.length === b.length && Crypto.timingSafeEqual(a, b)
}
