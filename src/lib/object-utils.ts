// explicit file rather than the directory: bundlers resolve `fast-deep-equal/es6` fine, but node's
// ESM resolver rejects directory imports, which breaks anything importing this module under plain node
import fastDeepEqual from 'fast-deep-equal/es6/index.js'
import { current, isDraft } from 'immer'

export function deepClone<T>(obj: T) {
	// Unwrap Immer draft if necessary before cloning
	const unwrapped = isDraft(obj) ? current(obj) : obj
	return structuredClone(unwrapped)
}

export function deref<Entry extends { [key: string]: unknown }>(key: keyof Entry, arr: Entry[]) {
	return arr.map((entry) => entry[key])
}

export function omit<T extends object, K extends keyof T>(obj: T, keys: K[]): Omit<T, K> {
	const result = { ...obj }
	for (const key of keys) {
		delete result[key]
	}
	return result
}

export function selectProps<T extends object, K extends keyof T>(obj: T, selected: readonly K[]) {
	const result: Partial<T> = {}
	for (const key of selected) {
		result[key] = obj[key]
	}
	return result as Pick<T, K>
}

export function partition<T extends object, K extends keyof T>(obj: T, ...selected: K[]): [Pick<T, K>, Omit<T, K>] {
	const selectedSet = new Set(selected)
	const picked: Partial<T> = {}
	const omitted: Partial<T> = {}
	for (const key of Object.keys(obj)) {
		if (selectedSet.has(key as K)) {
			picked[key as keyof T] = obj[key as unknown as keyof T]
		} else {
			omitted[key as keyof T] = obj[key as unknown as keyof T]
		}
	}
	return [picked as Pick<T, K>, omitted as Omit<T, K>]
}

export const deepEqual = fastDeepEqual

// for when you walso want to assert that b is assignable to a
export const deepEqualStrict = <A, B extends A>(a: A, b: B): a is B => fastDeepEqual(a, b)

export function objKeys<T extends object>(obj: T) {
	return Object.keys(obj) as (keyof T)[]
}

export function objValues<T extends object>(obj: T) {
	return Object.values(obj) as T[keyof T][]
}

export function objEntries<T extends object>(obj: T) {
	return Object.entries(obj) as [keyof T, T[keyof T]][]
}

export function revLookup<T extends { [key: string]: any }>(obj: T, key: T[keyof T]): keyof T {
	for (const [k, v] of Object.entries(obj)) {
		if (v === key) {
			return k
		}
	}
	return undefined as unknown as keyof T
}

const revLookupCache = new WeakMap<object, Map<any, string>>()

// revLookup for objects that are never mutated after creation (e.g. generated abbreviation maps).
// keeps revLookup's first-match semantics for duplicate values.
export function revLookupCached<T extends { [key: string]: any }>(obj: T, key: T[keyof T]): keyof T {
	let map = revLookupCache.get(obj)
	if (!map) {
		map = new Map()
		for (const [k, v] of Object.entries(obj)) {
			if (!map.has(v)) map.set(v, k)
		}
		revLookupCache.set(obj, map)
	}
	return map.get(key) as keyof T
}

// An otel attribute value. Anything else has to be coerced to one of these or dropped, or the SDK
// silently discards the attribute.
export type AttrValue = string | number | boolean

// Only plain objects and arrays get walked. Dates, Errors, Maps and class instances have no own
// enumerable keys worth flattening (a walked Date would vanish entirely), so they are coerced to a leaf value
// instead.
function isTraversable(v: unknown): boolean {
	if (v === null || typeof v !== 'object') return false
	if (Array.isArray(v)) return true
	const proto = Object.getPrototypeOf(v)
	return proto === Object.prototype || proto === null
}

function toAttrValue(v: unknown): AttrValue | undefined {
	switch (typeof v) {
		case 'string':
		case 'boolean':
			return v
		// NaN/Infinity aren't representable in OTLP, so they'd be dropped: keep them as text
		case 'number':
			return Number.isFinite(v) ? v : String(v)
		case 'bigint':
			return v.toString()
		case 'undefined':
			return undefined
		case 'object': {
			if (v === null) return undefined
			if (v instanceof Date) return v.toISOString()
			if (v instanceof Error) return v.stack ?? v.message
			// reachable when a plain object/array sits at maxDepth, or for a Map/Set/class instance at any
			// depth. JSON is lossy but legible, where String() yields a literal "[object Object]".
			// Object.prototype.toString names the type when JSON can't cope (circular refs, BigInt members).
			try {
				return JSON.stringify(v) ?? Object.prototype.toString.call(v)
			} catch {
				return Object.prototype.toString.call(v)
			}
		}
		// a function or symbol in a log object is a mistake rather than data: name it, don't inline its source
		case 'function':
			return `[Function: ${v.name || 'anonymous'}]`
		case 'symbol':
			return v.toString()
		default:
			return undefined
	}
}

export function flattenObjToAttrs(obj: any, delimiter: string = '_', maxDepth?: number): Record<string, AttrValue> {
	const output: Record<string, AttrValue> = {}
	const stack: Array<[any, string, number]> = [[obj, '', 0]]

	while (stack.length > 0) {
		const [current, prefix, depth] = stack.pop()!
		const atDepthLimit = maxDepth !== undefined && depth >= maxDepth

		if (isTraversable(current) && !atDepthLimit) {
			if (Array.isArray(current)) {
				for (let i = current.length - 1; i >= 0; i--) {
					stack.push([current[i], prefix ? `${prefix}${delimiter}${i}` : String(i), depth + 1])
				}
			} else {
				for (const key of Object.keys(current)) {
					stack.push([current[key], prefix ? `${prefix}${delimiter}${key}` : key, depth + 1])
				}
			}
			continue
		}

		const value = toAttrValue(current)
		// undefined/null attributes are dropped by the SDK anyway; omitting them keeps the console output
		// (which renders this same object) free of noise
		if (value !== undefined) output[prefix] = value
	}

	return output
}

export function map<O extends object, R>(obj: O, callback: (value: O[keyof O], key: keyof O) => R): { [K in keyof O]: R } {
	const output: { [K in keyof O]: R } = {} as { [K in keyof O]: R }
	for (const [key, value] of Object.entries(obj)) {
		output[key as keyof O] = callback(value, key as keyof O)
	}
	return output
}

export function filterRecord<O extends Record<string, any>, R>(
	obj: O,
	callback: (value: O[keyof O], key: keyof O) => boolean,
): { [K in keyof O]: R } {
	const output: { [K in keyof O]: R } = {} as { [K in keyof O]: R }
	for (const [key, value] of Object.entries(obj)) {
		if (callback(value, key as keyof O)) {
			output[key as keyof O] = value as R
		}
	}
	return output
}

export function isPartial(obj: object, target: object, exclude?: string[]) {
	for (const key of Object.keys(trimUndefined(obj))) {
		if (exclude && exclude.includes(key)) continue
		if ((obj as Record<string, unknown>)[key] !== (target as Record<string, unknown>)[key]) return false
	}
	return true
}

export function trimUndefined<T extends object>(obj: T) {
	const result = {} as T
	for (const key in obj) {
		if (obj[key] !== undefined) {
			result[key] = obj[key]
		}
	}
	return result
}

/**
 * Performs a structural merge between two values, maintaining referential equality
 * when possible. This function recursively compares and merges objects and arrays,
 * returning the original reference if no changes are detected.
 *
 * Key features:
 * - Preserves original object references when no changes are needed
 * - Handles both objects and arrays recursively
 * - Returns updated value directly if types don't match or values are primitives
 *
 * @param original - The original value to merge into
 * @param updated - The updated value to merge from
 * @returns Either the original reference (if no changes) or a new merged value
 */
export function structuralMerge<T>(original: T, updated: T): T {
	if (original === updated) return original
	if (!original || !updated) return updated
	if (typeof original !== 'object' || typeof updated !== 'object') return updated
	if (Array.isArray(original) !== Array.isArray(updated)) return updated

	if (Array.isArray(original) && Array.isArray(updated)) {
		if (original.length !== updated.length) return updated
		const result = [] as any[]
		let changed = false
		for (let i = 0; i < updated.length; i++) {
			const merged = structuralMerge(original[i], updated[i])
			result[i] = merged
			if (merged !== original[i]) changed = true
		}
		return (changed ? result : original) as T
	}

	// built from `updated`'s keys rather than spreading `original`, so a key the update dropped is a removal rather
	// than something carried over
	const result = {} as T
	let changed = false
	let keyCount = 0
	for (const key in updated) {
		keyCount++
		const originalValue = original[key as keyof T]
		const updatedValue = updated[key as keyof T]
		const merged = structuralMerge(originalValue, updatedValue)
		result[key as keyof T] = merged
		if (merged !== originalValue) changed = true
	}
	if (keyCount !== Object.keys(original).length) changed = true

	return changed ? result : original
}

export function isEmpty(obj: unknown): boolean {
	if (!obj) return true
	if (typeof obj !== 'object') return false
	if (Array.isArray(obj)) return obj.length === 0
	return Object.keys(obj as object).length === 0
}

export type StrictUnion<A extends object, B extends object> = A | B extends object
	? keyof A & keyof B extends never
		? A | B
		: never
	: A | B

export type OptionalKeys<T extends object, Keys extends keyof T> = Omit<T, Keys> & Partial<Pick<T, Keys>>

export function shallowEquals<T extends object>(a: T, b: T): boolean {
	if (a === b) return true
	if (!a || !b) return false
	if (typeof a !== 'object' || typeof b !== 'object') return false

	const keysA = Object.keys(a)
	const keysB = Object.keys(b)

	if (keysA.length !== keysB.length) return false

	for (const key of keysA) {
		if (a[key as keyof T] !== b[key as keyof T]) return false
	}

	return true
}

export function destrNullable<T extends object>(obj: T | undefined) {
	if (obj) return obj
	return {} as T | { [k in keyof T]: undefined }
}

// Replaces every string in a JSON-derived structure with one canonical instance per distinct value, in place.
// JSON.parse allocates a fresh string per occurrence, so a structure with a small vocabulary repeated across many
// records (layer components: 14893 faction/unit entries drawn from 25 values) pays for each one separately.
export function internStrings<T>(value: T): T {
	const canonical = new Map<string, string>()
	const canon = (s: string) => {
		const hit = canonical.get(s)
		if (hit !== undefined) return hit
		canonical.set(s, s)
		return s
	}
	const walk = (node: any): any => {
		if (typeof node === 'string') return canon(node)
		// Frozen means someone is sharing this deliberately -- the layer availability pool freezes its pooled
		// entries and the per-layer lists of them (expandLayerFactionAvailability) precisely so that the sharing
		// cannot be mutated out from under itself. Writing into one throws, and there is nothing here to win:
		// pooling has already collapsed the duplicates interning would have caught.
		if (Object.isFrozen(node)) return node
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) node[i] = walk(node[i])
			return node
		}
		if (node !== null && typeof node === 'object') {
			for (const key of Object.keys(node)) node[key] = walk(node[key])
			return node
		}
		return node
	}
	return walk(value)
}

// false for arrays, Maps, Dates and class instances
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false
	const proto = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

export type LeafChange = { path: string; from: unknown; to: unknown }

// a LeafChange keyed by path segments, for documents whose keys can contain dots, such as the settings comments map
export type SegmentedLeafChange = { segments: string[]; from: unknown; to: unknown }

// a leaf-level diff of two values. Objects recurse; arrays and scalars are leaves, so a changed array is a single entry.
export function diffLeafSegments(from: any, to: any, path: string[] = [], out: SegmentedLeafChange[] = []): SegmentedLeafChange[] {
	const isPlainObj = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v)
	if (isPlainObj(from) && isPlainObj(to)) {
		for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
			diffLeafSegments(from[key], to[key], [...path, key], out)
		}
	} else if (!deepEqual(from, to)) {
		out.push({ segments: path, from, to })
	}
	return out
}

// diffLeafSegments keyed by dotted path
export function diffLeaves(from: any, to: any): LeafChange[] {
	return diffLeafSegments(from, to).map((c) => ({ path: c.segments.join('.'), from: c.from, to: c.to }))
}

// undefined where the path leaves the value's plain objects and arrays
export function valueAtSegments(value: unknown, segments: readonly (string | number)[]): unknown {
	let current = value
	for (const key of segments) {
		if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined
		current = (current as Record<string | number, unknown>)[key]
	}
	return current
}

// deepEqual as the values would compare after a JSON round trip, where a key holding undefined is simply absent
export function jsonEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (a === undefined || b === undefined) return false
	return deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)))
}

// One step into a value: an object key, or an array element. An element's `index` is its position in the array the
// row reads it from, and `id` is its identity field's value when its array is matched by one (see diffDetailed).
export type DiffStep = { key: string } | { index: number; id?: string }

export type DetailedChange =
	| { kind: 'changed'; path: DiffStep[]; from: unknown; to: unknown }
	| { kind: 'added'; path: DiffStep[]; value: unknown }
	| { kind: 'removed'; path: DiffStep[]; value: unknown }
	| { kind: 'moved'; path: DiffStep[]; value: unknown; fromIndex: number }

// fields that name an element of an array of objects, tried in order
const IDENTITY_KEYS = ['id', 'label', 'name', 'prefix', 'string']
// the alignment table's size limit; a larger pair of arrays is reported as one changed value
const MAX_ALIGN_CELLS = 250_000

// The smallest changes that turn `from` into `to`, for showing a person exactly what changed. Unlike diffLeaves it
// descends into arrays. Elements are matched by an identity field when every element of both arrays has a distinct one,
// and otherwise by equality. Between matched elements, objects and arrays left over on both sides are paired up and
// diffed in place; with identity fields, only when the counts on both sides agree, which reads as a rename. What stays
// unpaired is added or removed, or moved when an equal (or same-identity) element turns up elsewhere.
export function diffDetailed(from: unknown, to: unknown, path: DiffStep[] = [], out: DetailedChange[] = []): DetailedChange[] {
	if (deepEqual(from, to)) return out
	if (isPlainObject(from) && isPlainObject(to)) {
		for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) diffDetailed(from[key], to[key], [...path, { key }], out)
	} else if (Array.isArray(from) && Array.isArray(to)) {
		diffArrays(from, to, path, out)
	} else {
		out.push({ kind: 'changed', path, from, to })
	}
	return out
}

function diffArrays(from: unknown[], to: unknown[], path: DiffStep[], out: DetailedChange[]) {
	if (from.length * to.length > MAX_ALIGN_CELLS) {
		out.push({ kind: 'changed', path, from, to })
		return
	}
	const idKey = identityKey(from, to)
	const idOf = (v: unknown) => (idKey === undefined ? undefined : ((v as Record<string, unknown>)[idKey] as string))
	const same = idKey === undefined ? deepEqual : (a: unknown, b: unknown) => idOf(a) === idOf(b)
	const step = (index: number, v: unknown): DiffStep => (idKey === undefined ? { index } : { index, id: idOf(v) })

	// an element whose identity the other side also has is matched to that element, never paired as a rename
	const fromIds = idKey === undefined ? undefined : new Set(from.map(idOf))
	const toIds = idKey === undefined ? undefined : new Set(to.map(idOf))
	const renameable = (fi: number, tj: number) => !toIds!.has(idOf(from[fi])) && !fromIds!.has(idOf(to[tj]))

	const removed: number[] = []
	const added: number[] = []
	let i = 0
	let j = 0
	const closeGap = (iEnd: number, jEnd: number) => {
		const pairable = idKey === undefined || iEnd - i === jEnd - j
		while (pairable && i < iEnd && j < jEnd && sameContainerKind(from[i], to[j]) && (idKey === undefined || renameable(i, j))) {
			diffDetailed(from[i], to[j], [...path, step(j, to[j])], out)
			i++
			j++
		}
		for (; i < iEnd; i++) removed.push(i)
		for (; j < jEnd; j++) added.push(j)
	}
	for (const [fi, tj] of alignedPairs(from, to, same)) {
		closeGap(fi, tj)
		if (idKey !== undefined) diffDetailed(from[fi], to[tj], [...path, step(tj, to[tj])], out)
		i = fi + 1
		j = tj + 1
	}
	closeGap(from.length, to.length)

	for (const fi of removed) {
		const slot = added.findIndex((tj) => tj !== -1 && same(from[fi], to[tj]))
		if (slot === -1) {
			out.push({ kind: 'removed', path: [...path, step(fi, from[fi])], value: from[fi] })
			continue
		}
		const tj = added[slot]
		added[slot] = -1
		out.push({ kind: 'moved', path: [...path, step(tj, to[tj])], value: to[tj], fromIndex: fi })
		if (idKey !== undefined) diffDetailed(from[fi], to[tj], [...path, step(tj, to[tj])], out)
	}
	for (const tj of added) {
		if (tj !== -1) out.push({ kind: 'added', path: [...path, step(tj, to[tj])], value: to[tj] })
	}
}

function identityKey(from: unknown[], to: unknown[]): string | undefined {
	if (from.length === 0 && to.length === 0) return undefined
	candidates: for (const key of IDENTITY_KEYS) {
		for (const arr of [from, to]) {
			const seen = new Set<string>()
			for (const v of arr) {
				if (!isPlainObject(v)) return undefined
				const id = v[key]
				if (typeof id !== 'string' || seen.has(id)) continue candidates
				seen.add(id)
			}
		}
		return key
	}
	return undefined
}

function sameContainerKind(a: unknown, b: unknown): boolean {
	return (isPlainObject(a) && isPlainObject(b)) || (Array.isArray(a) && Array.isArray(b))
}

// index pairs of a longest common subsequence of the two arrays under `same`, in order
function alignedPairs(from: unknown[], to: unknown[], same: (a: unknown, b: unknown) => boolean): [number, number][] {
	const n = from.length
	const m = to.length
	const width = m + 1
	// lengths[i * width + j]: the LCS length of from[i..] and to[j..]
	const lengths = new Uint32Array((n + 1) * width)
	for (let i = n - 1; i >= 0; i--) {
		for (let j = m - 1; j >= 0; j--) {
			lengths[i * width + j] = same(from[i], to[j])
				? lengths[(i + 1) * width + j + 1] + 1
				: Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1])
		}
	}
	const pairs: [number, number][] = []
	let i = 0
	let j = 0
	while (i < n && j < m) {
		if (same(from[i], to[j])) {
			pairs.push([i, j])
			i++
			j++
		} else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
			i++
		} else {
			j++
		}
	}
	return pairs
}
