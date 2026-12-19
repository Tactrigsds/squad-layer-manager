// Personal access tokens: the procedures a user manages their own tokens with, and the bearer check the MCP and REST
// endpoints authenticate with. Token format in api-tokens.models.ts.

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

namespace Q {
	const userP = SQL.params({ userId: Tokens.userId })
	export const tokensOfUser = SQL.def(
		'tokensOfUser',
		userP,
		SQL.select({ id: Tokens.id, name: Tokens.name, createdAt: Tokens.createdAt, lastUsedAt: Tokens.lastUsedAt })
			.from(Tokens)
			.where(E.eq(Tokens.userId, userP.userId))
			.orderBy(E.desc(Tokens.createdAt)),
	)
	const idP = SQL.params({ id: Tokens.id })
	export const tokenById = SQL.def(
		'tokenById',
		idP,
		SQL.select({ userId: Tokens.userId, secretHash: Tokens.secretHash, lastUsedAt: Tokens.lastUsedAt })
			.from(Tokens)
			.where(E.eq(Tokens.id, idP.id)),
	)
	const insertP = SQL.params({
		id: Tokens.id,
		userId: Tokens.userId,
		name: Tokens.name,
		secretHash: Tokens.secretHash,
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
	const touchP = SQL.params({ id: Tokens.id, lastUsedAt: Tokens.lastUsedAt })
	export const touchToken = SQL.def(
		'touchToken',
		touchP,
		SQL.update(Tokens).set({ lastUsedAt: touchP.lastUsedAt }).where(E.eq(Tokens.id, touchP.id)),
	)
}

// last-used is shown to the minute, so writing it more often than that is wasted
const LAST_USED_WRITE_INTERVAL_MS = 60_000

// Aborted when the token is revoked, so the streams a token holds end with it. Created on first use.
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

function toListItem(row: { id: string; name: string; createdAt: Date; lastUsedAt: Date | null }): AT.TokenListItem {
	return {
		id: row.id,
		name: row.name,
		displayPrefix: AT.displayPrefix(row.id),
		createdAt: row.createdAt.getTime(),
		lastUsedAt: row.lastUsedAt?.getTime() ?? null,
	}
}

export const router = {
	list: orpcBase.handler(async ({ context: ctx }) => {
		return { code: 'ok' as const, tokens: DB.all(ctx, Q.tokensOfUser({ userId: ctx.user.discordId })).map(toListItem) }
	}),

	// the only response that ever carries the whole token
	create: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ name: AT.TokenName }))
		.handler(async ({ input, context: ctx }) => {
			const userId = ctx.user.discordId
			const existing = DB.all(ctx, Q.tokensOfUser({ userId }))
			if (existing.length >= AT.MAX_TOKENS_PER_USER) return { code: 'err:too-many-tokens' as const, max: AT.MAX_TOKENS_PER_USER }
			const parts = { id: AT.randomBase62(AT.ID_LENGTH), secret: AT.randomBase62(AT.SECRET_LENGTH) }
			const createdAt = new Date()
			DB.run(ctx, Q.insertToken({ id: parts.id, userId, name: input.name, secretHash: hashSecret(parts.secret), createdAt }))
			recordTokenChange(ctx, userId, 'created', input.name, parts.id)
			log.info('%s created access token %s', ctx.user.username, AT.displayPrefix(parts.id))
			return {
				code: 'ok' as const,
				token: AT.format(parts, crc32),
				item: toListItem({ id: parts.id, name: input.name, createdAt, lastUsedAt: null }),
			}
		}),

	revoke: orpcBase
		.meta({ type: 'mutation' })
		.input(z.object({ id: z.string() }))
		.handler(async ({ input, context: ctx }) => {
			const removed = DB.all(ctx, Q.deleteOwnedToken({ id: input.id, userId: ctx.user.discordId }))
			if (removed.length === 0) return { code: 'err:not-found' as const }
			revoke(input.id)
			recordTokenChange(ctx, ctx.user.discordId, 'revoked', removed[0].name, input.id)
			log.info('%s revoked access token %s', ctx.user.username, AT.displayPrefix(input.id))
			return { code: 'ok' as const }
		}),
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

function revoke(tokenId: string) {
	revocations.get(tokenId)?.abort()
	revocations.delete(tokenId)
}

// aborts when the token is revoked
export function revocationSignal(tokenId: string) {
	let controller = revocations.get(tokenId)
	if (!controller) {
		controller = new AbortController()
		revocations.set(tokenId, controller)
	}
	return controller.signal
}

export type BearerAuth =
	| { code: 'ok'; user: USR.User; tokenId: string }
	| { code: 'unauthorized:no-token' | 'unauthorized:malformed' | 'unauthorized:not-found' }
	| RBAC.PermissionDeniedResponse

// Resolves an `Authorization: Bearer <token>` header to the token's owner. The owner must still be allowed to use SLM
// at all; what each call may do is checked per procedure, as for a browser session.
export async function authenticate(ctx: C.Db & CS.AbortSignal, authorization: string | undefined): Promise<BearerAuth> {
	const match = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization) : null
	if (!match) return { code: 'unauthorized:no-token' }
	const parts = AT.parse(match[1], crc32)
	if (!parts) return { code: 'unauthorized:malformed' }
	const row = DB.get(ctx, Q.tokenById({ id: parts.id }))
	if (!row || !hashesMatch(row.secretHash, hashSecret(parts.secret))) return { code: 'unauthorized:not-found' }

	const owner = await tokenOwner(ctx, row.userId)
	if (owner.code !== 'ok') return owner

	const now = new Date()
	if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS) {
		DB.run(ctx, Q.touchToken({ id: parts.id, lastUsedAt: now }))
	}
	return { code: 'ok', user: owner.user, tokenId: parts.id }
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
