import { describe, expect, test } from 'vitest'

import * as Obj from './object-utils'

const shorthand = (label: string, keywords: string[], broadcast = 'Type !admin.') => ({
	label,
	keywords,
	actionTexts: { broadcast },
})

describe('diffDetailed', () => {
	test('one field changed inside an element matched by its identity', () => {
		const from = [shorthand('Teamkilling', ['tk']), shorthand('Report', ['report'])]
		const to = [shorthand('Teamkilling', ['tk']), shorthand('Report', ['report'], 'Type !admin to report.')]
		expect(Obj.diffDetailed(from, to)).toEqual([
			{
				kind: 'changed',
				path: [{ index: 1, id: 'Report' }, { key: 'actionTexts' }, { key: 'broadcast' }],
				from: 'Type !admin.',
				to: 'Type !admin to report.',
			},
		])
	})

	test('scalar list items added and removed, not the whole list', () => {
		const from = [shorthand('Report', ['report', 'reports', 'rp'])]
		const to = [shorthand('Report', ['report', 'getadmin'])]
		expect(Obj.diffDetailed(from, to)).toEqual([
			{ kind: 'removed', path: [{ index: 0, id: 'Report' }, { key: 'keywords' }, { index: 1 }], value: 'reports' },
			{ kind: 'removed', path: [{ index: 0, id: 'Report' }, { key: 'keywords' }, { index: 2 }], value: 'rp' },
			{ kind: 'added', path: [{ index: 0, id: 'Report' }, { key: 'keywords' }, { index: 1 }], value: 'getadmin' },
		])
	})

	test('an element added or removed by identity is one row', () => {
		const tk = shorthand('Teamkilling', ['tk'])
		const contact = shorthand('Contact Admins', ['getadmin'])
		const report = shorthand('Report', ['report'])
		expect(Obj.diffDetailed([tk, contact], [tk])).toEqual([
			{ kind: 'removed', path: [{ index: 1, id: 'Contact Admins' }], value: contact },
		])
		expect(Obj.diffDetailed([tk, contact], [tk, contact, report])).toEqual([
			{ kind: 'added', path: [{ index: 2, id: 'Report' }], value: report },
		])
	})

	test('a renamed element is diffed in place when it is the only difference at its position', () => {
		const from = [shorthand('Teamkilling', ['tk']), shorthand('Contact Admins', ['getadmin'])]
		const to = [shorthand('Teamkilling', ['tk']), shorthand('Contact the Admins', ['getadmin'])]
		expect(Obj.diffDetailed(from, to)).toEqual([
			{
				kind: 'changed',
				path: [{ index: 1, id: 'Contact the Admins' }, { key: 'label' }],
				from: 'Contact Admins',
				to: 'Contact the Admins',
			},
		])
	})

	test('a reordered element is moved, and its own changes are still shown', () => {
		const a = shorthand('A', ['a'])
		const b = shorthand('B', ['b'])
		const c = shorthand('C', ['c'])
		const changes = Obj.diffDetailed([a, b, c], [c, a, { ...b, keywords: ['bee'] }])
		expect(changes).toContainEqual({ kind: 'moved', path: [{ index: 0, id: 'C' }], value: c, fromIndex: 2 })
		expect(changes).toContainEqual({ kind: 'removed', path: [{ index: 2, id: 'B' }, { key: 'keywords' }, { index: 0 }], value: 'b' })
		expect(changes).toContainEqual({ kind: 'added', path: [{ index: 2, id: 'B' }, { key: 'keywords' }, { index: 0 }], value: 'bee' })
		expect(changes).toHaveLength(3)
	})

	test('objects without identities are paired by position between equal elements', () => {
		const from = [
			{ string: '/b', args: 'x' },
			{ string: '/b', args: 'y' },
		]
		const to = [{ string: '/b', args: 'x' }, { string: '/b', args: 'z' }, '!b']
		expect(Obj.diffDetailed(from, to)).toEqual([
			{ kind: 'changed', path: [{ index: 1 }, { key: 'args' }], from: 'y', to: 'z' },
			{ kind: 'added', path: [{ index: 2 }], value: '!b' },
		])
	})

	test('a scalar list reorder is a move', () => {
		expect(Obj.diffDetailed(['kick', 'kill'], ['kill', 'kick'])).toEqual([
			{ kind: 'moved', path: [{ index: 1 }], value: 'kick', fromIndex: 0 },
		])
	})

	test('a key set or unset is a change from or to undefined, and an absent key equals an undefined one', () => {
		expect(Obj.diffDetailed({ a: 1, b: undefined }, { a: 1, c: 'x' })).toEqual([
			{ kind: 'changed', path: [{ key: 'c' }], from: undefined, to: 'x' },
		])
	})
})
