/**
 * Table bodies whose rows React does not render.
 *
 * A `Body` owns one `<tr>` per row and keeps them in the order of the last `setRows` call, moving elements with
 * `insertBefore` rather than re-rendering. React renders each row's cells into its `<tr>` through a portal
 * (components/dom-table-body.tsx), and a row's cells re-render only when its row object changes identity. A change to
 * one row therefore costs one row render, a reorder costs no render, and only a change to which rows exist re-renders
 * the component holding the body, to add or drop portals.
 *
 * Per-row state that changes often and shows only as styling, such as selection, is a flag: `setFlag` diffs it
 * against what each row last showed and writes attributes straight to the elements that changed.
 *
 * Sorting is a pure function over the rows (`sortRows`), run by whatever selector produces them.
 */

export type Sort = { id: string; desc: boolean }[]

export type SortKey<T> = {
	compare: (a: T, b: T) => number
	// the direction the first click on the column sorts in
	descFirst?: boolean
	// rows that sort last in both directions
	last?: (row: T) => boolean
}

export function sortRows<T>(rows: readonly T[], sort: Sort, keys: Record<string, SortKey<T> | undefined>): readonly T[] {
	const active: { key: SortKey<T>; dir: number }[] = []
	for (const s of sort) {
		const key = keys[s.id]
		if (key) active.push({ key, dir: s.desc ? -1 : 1 })
	}
	if (active.length === 0) return rows
	// Array.prototype.sort is stable, so rows every key ties on keep their input order
	return [...rows].sort((a, b) => {
		for (const { key, dir } of active) {
			if (key.last) {
				const lastA = key.last(a)
				if (lastA !== key.last(b)) return lastA ? 1 : -1
				if (lastA) continue
			}
			const c = key.compare(a, b)
			if (c !== 0) return c * dir
		}
		return 0
	})
}

/**
 * The sort after a click on column `id`'s header. A click cycles the column through its first direction, the other
 * direction, and off. Without `multi` the click replaces the sort, except that clicking the last column of a multi-column
 * sort cycles that column in place. With `multi` (a shift-click) the column is added to the sort or cycled within it.
 */
export function toggleSort(sort: Sort, id: string, opts: { descFirst?: boolean; multi?: boolean }): Sort {
	const index = sort.findIndex((s) => s.id === id)
	const existing = index === -1 ? undefined : sort[index]
	const first = opts.descFirst ? 'desc' : 'asc'
	const current = existing ? (existing.desc ? 'desc' : 'asc') : null
	const next = current === null ? first : current !== first ? null : current === 'desc' ? 'asc' : 'desc'
	const desc = next === 'desc'

	let action: 'add' | 'cycle' | 'replace'
	if (opts.multi) action = existing ? 'cycle' : 'add'
	else action = existing && index === sort.length - 1 ? 'cycle' : 'replace'

	switch (action) {
		case 'add':
			return [...sort, { id, desc }]
		case 'cycle':
			return next === null ? sort.filter((s) => s.id !== id) : sort.map((s) => (s.id === id ? { id, desc } : s))
		case 'replace':
			return [{ id, desc }]
	}
}

export function removeSort(sort: Sort, id: string): Sort {
	return sort.some((s) => s.id === id) ? sort.filter((s) => s.id !== id) : sort
}

export function sortDir(sort: Sort, id: string): false | 'asc' | 'desc' {
	const entry = sort.find((s) => s.id === id)
	return entry ? (entry.desc ? 'desc' : 'asc') : false
}

export function sameSort(a: Sort, b: Sort) {
	return a.length === b.length && a.every((s, i) => s.id === b[i].id && s.desc === b[i].desc)
}

export type Entry<R> = {
	readonly key: string
	readonly tr: HTMLTableRowElement
	readonly get: () => R
	readonly subscribe: (listener: () => void) => () => void
}

type EntryState<R> = Entry<R> & {
	row: R
	flags: number
	generation: number
	listeners: Set<() => void>
}

// Writes a flag's state onto a row: to the `<tr>`, and to any element inside it that shows the flag. An element that
// mounts inside the row later reads the state back off the `<tr>`, as RowCheckbox does.
export type FlagWriter = (tr: HTMLTableRowElement, on: boolean) => void

export type BodyOptions<R> = {
	key: (row: R) => string
	// writes the row's own attributes onto its element, on creation and whenever the row object changes
	decorate: (tr: HTMLTableRowElement, row: R) => void
	flags?: Record<string, FlagWriter>
}

const NO_FLAG = () => false

export class Body<R> {
	private readonly entries = new Map<string, EntryState<R>>()
	private order: EntryState<R>[] = []
	private membership: readonly Entry<R>[] = []
	private readonly membershipListeners = new Set<() => void>()
	private tbody: HTMLTableSectionElement | null = null
	private generation = 0
	private readonly flagNames: string[]
	private readonly flagWriters: FlagWriter[]
	private readonly flagTests: ((key: string) => boolean)[]

	constructor(private readonly opts: BodyOptions<R>) {
		this.flagNames = Object.keys(opts.flags ?? {})
		this.flagWriters = this.flagNames.map((name) => opts.flags![name])
		this.flagTests = this.flagNames.map(() => NO_FLAG)
	}

	// a ref callback for the `<tbody>`
	attach = (tbody: HTMLTableSectionElement | null) => {
		this.tbody = tbody
		if (tbody) this.place()
	}

	// the rows' keys in display order
	keys(): string[] {
		return this.order.map((e) => e.key)
	}

	rows(): R[] {
		return this.order.map((e) => e.row)
	}

	each(fn: (row: R, tr: HTMLTableRowElement) => void) {
		for (const entry of this.order) fn(entry.row, entry.tr)
	}

	indexOf(key: string): number {
		return this.order.findIndex((e) => e.key === key)
	}

	setRows(rows: readonly R[]) {
		const generation = ++this.generation
		const next: EntryState<R>[] = Array.from({ length: rows.length })
		const changed: EntryState<R>[] = []
		let membershipChanged = false
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i]
			const key = this.opts.key(row)
			let entry = this.entries.get(key)
			if (!entry) {
				entry = this.createEntry(key, row)
				membershipChanged = true
			} else if (entry.row !== row) {
				entry.row = row
				this.opts.decorate(entry.tr, row)
				changed.push(entry)
			}
			entry.generation = generation
			next[i] = entry
		}
		for (const entry of this.order) {
			if (entry.generation === generation) continue
			entry.tr.remove()
			this.entries.delete(entry.key)
			membershipChanged = true
		}
		this.order = next
		this.place()
		if (membershipChanged) {
			this.membership = next
			for (const listener of this.membershipListeners) listener()
		}
		for (const entry of changed) {
			for (const listener of entry.listeners) listener()
		}
	}

	// Shows the flag on the rows `has` holds and clears it from the rest, touching only rows whose state changed.
	setFlag(name: string, has: (key: string) => boolean) {
		const index = this.flagNames.indexOf(name)
		if (index === -1) throw new Error(`no flag named ${name}`)
		this.flagTests[index] = has
		const bit = 1 << index
		for (const entry of this.order) {
			const on = has(entry.key)
			if (on === ((entry.flags & bit) !== 0)) continue
			entry.flags ^= bit
			this.flagWriters[index](entry.tr, on)
		}
	}

	// called once a row's cells have committed, to show the row
	mounted(entry: Entry<R>) {
		entry.tr.hidden = false
	}

	// the rows as React sees them: a new array only when rows are added or removed
	getMembership = () => this.membership

	subscribeMembership = (listener: () => void) => {
		this.membershipListeners.add(listener)
		return () => {
			this.membershipListeners.delete(listener)
		}
	}

	private createEntry(key: string, row: R): EntryState<R> {
		const tr = document.createElement('tr')
		tr.dataset.rowKey = key
		// shown once React has rendered its cells, so the row never paints empty
		tr.hidden = true
		const listeners = new Set<() => void>()
		const entry: EntryState<R> = {
			key,
			tr,
			row,
			flags: 0,
			generation: 0,
			listeners,
			get: () => entry.row,
			subscribe: (listener) => {
				listeners.add(listener)
				return () => {
					listeners.delete(listener)
				}
			},
		}
		this.opts.decorate(tr, row)
		for (let i = 0; i < this.flagTests.length; i++) {
			if (!this.flagTests[i](key)) continue
			entry.flags |= 1 << i
			this.flagWriters[i](tr, true)
		}
		this.entries.set(key, entry)
		return entry
	}

	// puts the elements in display order, moving only those out of place
	private place() {
		const tbody = this.tbody
		if (!tbody) return
		let cursor = tbody.firstChild
		for (const entry of this.order) {
			if (entry.tr === cursor) cursor = cursor.nextSibling
			else tbody.insertBefore(entry.tr, cursor)
		}
	}
}

// the key of the row a DOM event landed in, if any
export function rowKeyOf(target: EventTarget | null): string | null {
	if (!(target instanceof Element)) return null
	return target.closest<HTMLElement>('tr[data-row-key]')?.dataset.rowKey ?? null
}

export type CheckState = boolean | 'mixed'

/**
 * Checks the row's RowCheckbox (components/dom-table-body.tsx), which renders no checked state of its own. The state is
 * also kept on the `<tr>`, for a checkbox that mounts later.
 */
export function writeCheckbox(tr: HTMLTableRowElement, state: CheckState) {
	tr.dataset.checked = String(state)
	const box = tr.querySelector<HTMLElement>('[data-row-checkbox]')
	if (box) applyCheckState(box, state)
}

// gives a checkbox mounting into a row the state writeCheckbox last wrote to that row
export function syncCheckbox(box: HTMLElement) {
	const state = box.closest<HTMLElement>('tr')?.dataset.checked
	applyCheckState(box, state === 'true' ? true : state === 'mixed' ? 'mixed' : false)
}

function applyCheckState(box: HTMLElement, state: CheckState) {
	box.setAttribute('aria-checked', String(state))
	box.dataset.state = state === 'mixed' ? 'indeterminate' : state ? 'checked' : 'unchecked'
}

// A FlagWriter for selection: marks the row `data-state="selected"` and checks its RowCheckbox.
export const writeSelected: FlagWriter = (tr, on) => {
	if (on) tr.dataset.state = 'selected'
	else delete tr.dataset.state
	writeCheckbox(tr, on)
}
