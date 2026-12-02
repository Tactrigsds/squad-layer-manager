// Styles and hooks shared by the node tree editors: the layer filter editor and the history page's advanced
// query builder (see node-tree.tsx).

import React from 'react'

export const DEPTH_COLORS = [
	{ border: 'border-danger dark:border-danger', background: 'bg-danger dark:bg-red-700' },
	{ border: 'border-ok dark:border-ok', background: 'bg-ok dark:bg-ok' },
	{ border: 'border-info dark:border-info', background: 'bg-blue-500 dark:bg-info' },
	{ border: 'border-warn dark:border-warn', background: 'bg-yellow-500 dark:bg-yellow-700' },
] satisfies { border: string; background: string }[]

export function depthBackground(depth: number) {
	return DEPTH_COLORS[depth % DEPTH_COLORS.length].background
}

// the red treatment of a column, value or filter that an error names, in the compact view and in the pickers
export const INVALID_PART_CLASS =
	'bg-destructive/15 text-destructive outline-1 outline-destructive/60 underline decoration-wavy decoration-destructive underline-offset-3'
export const INVALID_PICKER_CLASS = 'border-destructive ring-1 ring-destructive/60'

// standard compact display for the operator (comparison-type) select: its options are short symbols
// (=, [..], not in), so it gets tight padding, a collapsed chevron gap, and a smaller chevron. px-1 is
// important so container padding rules (e.g. the filter menu grid) can't stretch it back out.
export const OPERATOR_SELECT_CLASS = 'px-1! gap-0.5 [&_svg]:ms-0 [&_svg]:size-3'

// Escape returns the open node to its compact form. It listens on the document because clicking a
// compact row destroys the button that was focused, leaving focus on the body; a popover or dialog
// gets the key first, so the first press dismisses that and the second closes the editor.
export function useEscapeClosesNode(open: boolean, close: () => void) {
	React.useEffect(() => {
		if (!open) return
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key !== 'Escape' || e.defaultPrevented) return
			if ((e.target as Element | null)?.closest('[data-radix-popper-content-wrapper],[role="dialog"]')) return
			close()
		}
		document.addEventListener('keydown', onKeyDown)
		return () => document.removeEventListener('keydown', onKeyDown)
	}, [open, close])
}
