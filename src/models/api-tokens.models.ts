// Bearer tokens for the MCP server and the REST API: `<prefix><id>_<secret><checksum>`.
//
// The prefix names the token's kind, so a log scrubber or a secret scanner can match it. The id is random and not
// secret: it is the row's key and the part a token list shows. Only a hash of the secret is stored. The checksum
// covers everything before it, so a mistyped or truncated token is refused without a database read.
//
// A personal access token's id keys its row in apiTokens. An OAuth access or refresh token's id keys its grant in
// oauthGrants, so both tokens of one grant share an id.
//
// Every token carries a Grant, which narrows what its user's permissions allow it (see RBAC.narrowToGrant).

import * as CD from '@/lib/ctx-def'
import { z } from '@/lib/zod'
import type * as CS from '@/models/context-shared.models'
import * as RBAC from '@/rbac.models'

export const PREFIXES = { pat: 'slm_pat_', access: 'slm_oat_', refresh: 'slm_ort_' } as const
export type Kind = keyof typeof PREFIXES

export const ID_LENGTH = 8
export const SECRET_LENGTH = 32
export const CHECKSUM_LENGTH = 6
export const NAME_MAX_LENGTH = 64
export const MAX_TOKENS_PER_USER = 25

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

const KIND_BY_PREFIX = new Map<string, Kind>(Object.entries(PREFIXES).map(([kind, prefix]) => [prefix, kind as Kind]))

export const PATTERN = new RegExp(
	`^(${Object.values(PREFIXES).join('|')})([0-9A-Za-z]{${ID_LENGTH}})_([0-9A-Za-z]{${SECRET_LENGTH}})([0-9A-Za-z]{${CHECKSUM_LENGTH}})$`,
)

export const TokenName = z.string().trim().min(1).max(NAME_MAX_LENGTH)

// What a token may do, within what its user may do. `permissions` and `serverIds` are null when unrestricted.
// `serverIds` narrows server-scoped permissions only.
export const Grant = z.object({
	readOnly: z.boolean(),
	permissions: z.array(RBAC.PERMISSION_TYPE).min(1).nullable(),
	serverIds: z.array(z.string().min(1)).min(1).nullable(),
})
export type Grant = z.infer<typeof Grant>

export const FULL_GRANT: Grant = { readOnly: false, permissions: null, serverIds: null }
export const READ_ONLY_GRANT: Grant = { readOnly: true, permissions: null, serverIds: null }

// A grant as stored. A permission that no longer exists is dropped, never widened to all of them.
export function readStoredGrant(stored: { readOnly: boolean; permissions: string[] | null; serverIds: string[] | null }): Grant {
	return {
		readOnly: stored.readOnly,
		permissions:
			stored.permissions && stored.permissions.filter((p): p is RBAC.PermissionType => RBAC.PERMISSION_TYPE.safeParse(p).success),
		serverIds: stored.serverIds,
	}
}

export function isFullGrant(grant: Grant) {
	return !grant.readOnly && grant.permissions === null && grant.serverIds === null
}

export namespace Ctx {
	// set on the context of a call made with a token; absent for a browser session
	export type Grant = CS.Ctx & { apiGrant?: z.infer<typeof Grant> }
	export const GrantDef = CD.defCtx<Grant>()(['apiGrant'], { name: 'apiGrant' })
}

// OAuth scopes are the grant written out: `slm:full` or `slm:read`, then `slm:perm:<type>` and `slm:server:<id>` for
// each permission and server it is narrowed to.
export const SCOPE_FULL = 'slm:full'
export const SCOPE_READ = 'slm:read'
const SCOPE_PERM = 'slm:perm:'
const SCOPE_SERVER = 'slm:server:'

export function grantToScope(grant: Grant): string {
	const parts = [grant.readOnly ? SCOPE_READ : SCOPE_FULL]
	for (const perm of grant.permissions ?? []) parts.push(SCOPE_PERM + perm)
	for (const serverId of grant.serverIds ?? []) parts.push(SCOPE_SERVER + serverId)
	return parts.join(' ')
}

// A requested scope the user will be offered. Unknown scopes are ignored, as RFC 6749 allows. No scope asks for full
// access.
export function grantFromScope(scope: string | undefined): Grant {
	const words = (scope ?? '').split(' ').filter(Boolean)
	const permissions: RBAC.PermissionType[] = []
	const serverIds: string[] = []
	for (const word of words) {
		if (word.startsWith(SCOPE_PERM)) {
			const parsed = RBAC.PERMISSION_TYPE.safeParse(word.slice(SCOPE_PERM.length))
			if (parsed.success) permissions.push(parsed.data)
		} else if (word.startsWith(SCOPE_SERVER) && word.length > SCOPE_SERVER.length) {
			serverIds.push(word.slice(SCOPE_SERVER.length))
		}
	}
	return {
		readOnly: words.includes(SCOPE_READ) && !words.includes(SCOPE_FULL),
		permissions: permissions.length > 0 ? permissions : null,
		serverIds: serverIds.length > 0 ? serverIds : null,
	}
}

// what a token list shows of a token: the prefix and id, which is how the token itself begins
export function displayPrefix(id: string, kind: Kind = 'pat') {
	return `${PREFIXES[kind]}${id}`
}

export type Parsed = { kind: Kind; id: string; secret: string }

// `crc32` is passed in because node's zlib is server-only and this module is shared
export function parse(token: string, crc32: (data: string) => number): Parsed | null {
	const match = PATTERN.exec(token.trim())
	if (!match) return null
	const [, prefix, id, secret, checksum] = match
	if (checksumOf(`${prefix}${id}_${secret}`, crc32) !== checksum) return null
	return { kind: KIND_BY_PREFIX.get(prefix)!, id, secret }
}

export function format(parts: Parsed, crc32: (data: string) => number) {
	const body = `${PREFIXES[parts.kind]}${parts.id}_${parts.secret}`
	return body + checksumOf(body, crc32)
}

export function randomBase62(length: number) {
	// 248 is the largest multiple of 62 below 256; bytes at or above it are dropped so every character is equally likely
	const out: string[] = []
	while (out.length < length) {
		const bytes = new Uint8Array(length * 2)
		crypto.getRandomValues(bytes)
		for (const b of bytes) {
			if (b >= 248) continue
			out.push(BASE62[b % 62])
			if (out.length === length) break
		}
	}
	return out.join('')
}

function checksumOf(body: string, crc32: (data: string) => number) {
	let n = crc32(body) >>> 0
	const out: string[] = []
	for (let i = 0; i < CHECKSUM_LENGTH; i++) {
		out.push(BASE62[n % 62])
		n = Math.floor(n / 62)
	}
	return out.reverse().join('')
}

// a token as its owner's list shows it; never carries the secret or its hash
export type TokenListItem = {
	id: string
	name: string
	displayPrefix: string
	grant: Grant
	createdAt: number
	lastUsedAt: number | null
}

// an OAuth client the user has authorized, as their list shows it
export type GrantListItem = {
	id: string
	clientName: string
	grant: Grant
	createdAt: number
	lastUsedAt: number | null
}
