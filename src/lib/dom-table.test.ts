// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'

import * as DomTable from '@/lib/dom-table'

type Row = { id: string; n: number }

function setup() {
	const tbody = document.createElement('tbody')
	const decorate = vi.fn((tr: HTMLTableRowElement, row: Row) => {
		tr.dataset.n = String(row.n)
	})
	const body = new DomTable.Body<Row>({ key: (r) => r.id, decorate, flags: { selected: DomTable.writeSelected } })
	body.attach(tbody)
	const order = () => [...tbody.children].map((tr) => (tr as HTMLElement).dataset.rowKey)
	return { tbody, body, decorate, order }
}

describe('DomTable.Body', () => {
	it('moves rows into the new order without recreating them', () => {
		const { tbody, body, order } = setup()
		const a = { id: 'a', n: 1 }
		const b = { id: 'b', n: 2 }
		const c = { id: 'c', n: 3 }
		body.setRows([a, b, c])
		const elements = [...tbody.children]
		body.setRows([c, a, b])
		expect(order()).toEqual(['c', 'a', 'b'])
		expect(new Set(tbody.children)).toEqual(new Set(elements))
	})

	it('announces membership only when rows are added or removed', () => {
		const { body, order } = setup()
		const a = { id: 'a', n: 1 }
		const b = { id: 'b', n: 2 }
		const membership = vi.fn()
		body.subscribeMembership(membership)
		body.setRows([a, b])
		expect(membership).toHaveBeenCalledTimes(1)
		const before = body.getMembership()
		body.setRows([b, a])
		expect(membership).toHaveBeenCalledTimes(1)
		expect(body.getMembership()).toBe(before)
		body.setRows([b])
		expect(membership).toHaveBeenCalledTimes(2)
		expect(order()).toEqual(['b'])
	})

	it('notifies only the rows whose object changed', () => {
		const { body, decorate } = setup()
		const a = { id: 'a', n: 1 }
		const b = { id: 'b', n: 2 }
		body.setRows([a, b])
		const [entryA, entryB] = body.getMembership()
		const listenA = vi.fn()
		const listenB = vi.fn()
		entryA.subscribe(listenA)
		entryB.subscribe(listenB)
		decorate.mockClear()
		const b2 = { id: 'b', n: 5 }
		body.setRows([a, b2])
		expect(listenA).not.toHaveBeenCalled()
		expect(listenB).toHaveBeenCalledTimes(1)
		expect(entryB.get()).toBe(b2)
		expect(entryB.tr.dataset.n).toBe('5')
		expect(decorate).toHaveBeenCalledTimes(1)
	})

	it('writes flags to changed rows and to rows created later', () => {
		const { body } = setup()
		body.setRows([
			{ id: 'a', n: 1 },
			{ id: 'b', n: 2 },
		])
		const selected = new Set(['b', 'c'])
		body.setFlag('selected', (key) => selected.has(key))
		const [a, b] = body.getMembership()
		expect(a.tr.dataset.state).toBeUndefined()
		expect(b.tr.dataset.state).toBe('selected')
		body.setRows([
			{ id: 'a', n: 1 },
			{ id: 'b', n: 2 },
			{ id: 'c', n: 3 },
		])
		const c = body.getMembership().find((e) => e.key === 'c')!
		expect(c.tr.dataset.state).toBe('selected')
		expect(c.tr.dataset.checked).toBe('true')
	})

	it('hides a new row until its cells mount', () => {
		const { body } = setup()
		body.setRows([{ id: 'a', n: 1 }])
		const [entry] = body.getMembership()
		expect(entry.tr.hidden).toBe(true)
		body.mounted(entry)
		expect(entry.tr.hidden).toBe(false)
	})
})

describe('DomTable.sortRows', () => {
	const keys: Record<string, DomTable.SortKey<Row>> = {
		n: { compare: (a, b) => a.n - b.n },
		id: { compare: (a, b) => a.id.localeCompare(b.id), last: (r) => r.id === 'z' },
	}

	it('sorts by each key in turn, keeping input order on ties', () => {
		const rows = [
			{ id: 'b', n: 1 },
			{ id: 'a', n: 2 },
			{ id: 'c', n: 1 },
		]
		expect(DomTable.sortRows(rows, [{ id: 'n', desc: false }], keys).map((r) => r.id)).toEqual(['b', 'c', 'a'])
		expect(DomTable.sortRows(rows, [{ id: 'n', desc: true }], keys).map((r) => r.id)).toEqual(['a', 'b', 'c'])
		expect(DomTable.sortRows(rows, [], keys)).toBe(rows)
	})

	it('keeps `last` rows last in both directions', () => {
		const rows = [
			{ id: 'z', n: 0 },
			{ id: 'a', n: 0 },
			{ id: 'b', n: 0 },
		]
		expect(DomTable.sortRows(rows, [{ id: 'id', desc: false }], keys).map((r) => r.id)).toEqual(['a', 'b', 'z'])
		expect(DomTable.sortRows(rows, [{ id: 'id', desc: true }], keys).map((r) => r.id)).toEqual(['b', 'a', 'z'])
	})
})

describe('DomTable.toggleSort', () => {
	it('cycles a column through its first direction, the other, and off', () => {
		let sort: DomTable.Sort = []
		sort = DomTable.toggleSort(sort, 'n', {})
		expect(sort).toEqual([{ id: 'n', desc: false }])
		sort = DomTable.toggleSort(sort, 'n', {})
		expect(sort).toEqual([{ id: 'n', desc: true }])
		sort = DomTable.toggleSort(sort, 'n', {})
		expect(sort).toEqual([])
		expect(DomTable.toggleSort([], 'n', { descFirst: true })).toEqual([{ id: 'n', desc: true }])
	})

	it('replaces a multi-column sort unless the click is on its last column', () => {
		const sort: DomTable.Sort = [
			{ id: 'faction', desc: false },
			{ id: 'squad', desc: false },
		]
		expect(DomTable.toggleSort(sort, 'squad', {})).toEqual([
			{ id: 'faction', desc: false },
			{ id: 'squad', desc: true },
		])
		expect(DomTable.toggleSort(sort, 'faction', {})).toEqual([{ id: 'faction', desc: true }])
		expect(DomTable.toggleSort(sort, 'name', { multi: true })).toEqual([...sort, { id: 'name', desc: false }])
	})
})
