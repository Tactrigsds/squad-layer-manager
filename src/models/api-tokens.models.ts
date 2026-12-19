// Personal access tokens: `slm_pat_<id>_<secret><checksum>`.
//
// The prefix names the token's kind, so a log scrubber or a secret scanner can match it. The id is random and not
// secret: it is the row's key and the part the token list shows. Only a hash of the secret is stored. The checksum
// covers everything before it, so a mistyped or truncated token is refused without a database read.

import { z } from '@/lib/zod'

export const PREFIX = 'slm_pat_'
export const ID_LENGTH = 8
export const SECRET_LENGTH = 32
export const CHECKSUM_LENGTH = 6
export const NAME_MAX_LENGTH = 64
export const MAX_TOKENS_PER_USER = 25

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

export const PATTERN = new RegExp(`^${PREFIX}([0-9A-Za-z]{${ID_LENGTH}})_([0-9A-Za-z]{${SECRET_LENGTH}})([0-9A-Za-z]{${CHECKSUM_LENGTH}})$`)

export const TokenName = z.string().trim().min(1).max(NAME_MAX_LENGTH)

// what the token list shows of a token: the prefix and id, which is how the token itself begins
export function displayPrefix(id: string) {
	return `${PREFIX}${id}`
}

export type Parsed = { id: string; secret: string }

// `crc32` is passed in because node's zlib is server-only and this module is shared
export function parse(token: string, crc32: (data: string) => number): Parsed | null {
	const match = PATTERN.exec(token.trim())
	if (!match) return null
	const [, id, secret, checksum] = match
	if (checksumOf(`${PREFIX}${id}_${secret}`, crc32) !== checksum) return null
	return { id, secret }
}

export function format(parts: Parsed, crc32: (data: string) => number) {
	const body = `${PREFIX}${parts.id}_${parts.secret}`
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
	createdAt: number
	lastUsedAt: number | null
}
