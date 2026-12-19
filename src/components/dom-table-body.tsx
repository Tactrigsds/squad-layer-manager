import React from 'react'
import { createPortal } from 'react-dom'

import * as DomTable from '@/lib/dom-table'
import { cn } from '@/lib/utils'

// Renders a DomTable.Body: the body places the rows, and this renders each row's cells into its `<tr>`. renderRow
// should be stable: every row re-renders when it changes.
export function DomTableBody<R>(
	props: { body: DomTable.Body<R>; renderRow: (row: R) => React.ReactNode } & React.HTMLAttributes<HTMLTableSectionElement>,
) {
	const { body, renderRow, ...rest } = props
	const entries = React.useSyncExternalStore(body.subscribeMembership, body.getMembership)
	return (
		<tbody ref={body.attach} {...rest}>
			{entries.map((entry) =>
				createPortal(<RowCells key={entry.key} body={body} entry={entry} renderRow={renderRow} />, entry.tr, entry.key),
			)}
		</tbody>
	)
}

function RowCellsView<R>(props: { body: DomTable.Body<R>; entry: DomTable.Entry<R>; renderRow: (row: R) => React.ReactNode }) {
	const { body, entry } = props
	const row = React.useSyncExternalStore(entry.subscribe, entry.get)
	React.useLayoutEffect(() => body.mounted(entry), [body, entry])
	return props.renderRow(row)
}

const RowCells = React.memo(RowCellsView) as typeof RowCellsView

// A checkbox whose state DomTable.writeCheckbox writes from the enclosing row, so checking it renders nothing.
// Without onToggle a click passes through to the row.
export function RowCheckbox(props: { onToggle?: () => void; disabled?: boolean; className?: string; 'aria-label': string }) {
	return (
		<button
			type="button"
			role="checkbox"
			data-row-checkbox=""
			aria-label={props['aria-label']}
			ref={syncFromRow}
			disabled={props.disabled}
			className={cn('fd-cbx fd-cbx-mark peer', props.className)}
			onClick={
				props.onToggle &&
				((e) => {
					e.stopPropagation()
					props.onToggle!()
				})
			}
		/>
	)
}

function syncFromRow(box: HTMLButtonElement | null) {
	if (box) DomTable.syncCheckbox(box)
}
