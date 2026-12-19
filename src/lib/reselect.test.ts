import { afterEach, describe, expect, it, vi } from 'vitest'

import * as RSel from './reselect'

afterEach(() => vi.restoreAllMocks())

describe('createListSelector', () => {
	it('returns the previous array when every element is the same by reference', () => {
		const a = { id: 1 }
		const b = { id: 2 }
		const sel = RSel.createListSelector([(s: { items: { id: number }[]; other: number }) => s.items], (items) => items.filter(() => true))
		const items = [a, b]
		const first = sel({ items, other: 0 })
		expect(sel({ items: [a, b], other: 1 })).toBe(first)
		expect(sel({ items: [a, { id: 2 }], other: 1 })).not.toBe(first)
	})
})

describe('memoizeEach', () => {
	it('reuses a result while the key and every argument are unchanged', () => {
		const build = vi.fn((key: { n: number }, extra: { m: number }) => ({ sum: key.n + extra.m }))
		const each = RSel.memoizeEach(build)
		const key = { n: 1 }
		const extra = { m: 2 }
		const first = each(key, extra)
		expect(each(key, extra)).toBe(first)
		expect(each(key, { m: 2 })).not.toBe(first)
	})

	it('reports a reused result that reads something outside its arguments', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		let outside = 1
		const each = RSel.memoizeEach((key: { n: number }) => ({ v: key.n + outside }))
		const key = { n: 1 }
		each(key)
		outside = 2
		each(key)
		expect(error).toHaveBeenCalledWith(expect.stringContaining('[state-check]'))
	})
})

describe('anchoredMemoize', () => {
	it('keeps one entry per first argument', () => {
		const run = vi.fn((state: { n: number }, k: number) => ({ v: state.n + k }))
		const memo = RSel.anchoredMemoize(run)
		const a = { n: 1 }
		const b = { n: 2 }
		const ra = memo(a, 1)
		const rb = memo(b, 1)
		expect(memo(a, 1)).toBe(ra)
		expect(memo(b, 1)).toBe(rb)
		expect(run).toHaveBeenCalledTimes(2)
		expect(memo(a, 2)).not.toBe(ra)
	})

	it('returns the previous result when the equality check matches it', () => {
		const memo = RSel.anchoredMemoize((state: { items: number[] }) => state.items.map((n) => n * 2), {
			resultEqualityCheck: (x: number[], y: number[]) => x.length === y.length && x.every((v, i) => v === y[i]),
		})
		const first = memo({ items: [1, 2] })
		expect(memo({ items: [1, 2] })).toBe(first)
		expect(memo({ items: [1, 3] })).not.toBe(first)
	})

	it('keeps a single entry for a primitive first argument', () => {
		const run = vi.fn((n: number, s: { m: number }) => n + s.m)
		const memo = RSel.anchoredMemoize(run)
		const s = { m: 1 }
		memo(1, s)
		memo(1, s)
		expect(run).toHaveBeenCalledTimes(1)
		memo(2, s)
		memo(1, s)
		expect(run).toHaveBeenCalledTimes(3)
	})
})
