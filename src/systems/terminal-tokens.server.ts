// Short-lived tokens for using one server's console from a terminal, minted from the console window so a user can
// paste a working command without creating an access token. A terminal token opens the console text endpoints of
// the server it was minted for and nothing else, acting as the user who minted it.
//
// They are held in memory only: a restart ends every one, which costs a user one more click. Expiry stops a token
// opening anything new. A session already open keeps running, because the user who opened it is still using it.

import * as Crypto from 'node:crypto'

export const PREFIX = 'slm_tmp_'
export const TTL_MS = 2 * 60 * 60_000
// bounds what a user can hold, since nothing persists or caps them otherwise
const MAX_PER_USER = 20

type Entry = { userId: bigint; serverId: string; expiresAt: number }

// keyed by the token's hash, so a heap dump does not hand out working tokens
const tokens = new Map<string, Entry>()

export function mint(userId: bigint, serverId: string): { token: string; expiresAt: number } {
	sweep()
	const owned = [...tokens.entries()].filter(([, entry]) => entry.userId === userId)
	if (owned.length >= MAX_PER_USER) {
		owned.sort(([, a], [, b]) => a.expiresAt - b.expiresAt)
		for (const [hash] of owned.slice(0, owned.length - MAX_PER_USER + 1)) tokens.delete(hash)
	}
	const token = PREFIX + Crypto.randomBytes(24).toString('base64url')
	const expiresAt = Date.now() + TTL_MS
	tokens.set(hash(token), { userId, serverId, expiresAt })
	return { token, expiresAt }
}

export function isTerminalToken(token: string) {
	return token.startsWith(PREFIX)
}

// the user a live token was minted by, or null when it is unknown, expired, or minted for another server
export function verify(token: string, serverId: string): { userId: bigint } | null {
	const entry = tokens.get(hash(token))
	if (!entry || entry.serverId !== serverId) return null
	if (entry.expiresAt <= Date.now()) {
		tokens.delete(hash(token))
		return null
	}
	return { userId: entry.userId }
}

function sweep() {
	const now = Date.now()
	for (const [key, entry] of tokens) if (entry.expiresAt <= now) tokens.delete(key)
}

function hash(token: string) {
	return Crypto.createHash('sha256').update(token).digest('hex')
}
