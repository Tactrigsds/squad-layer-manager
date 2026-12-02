// The pieces the node tree editors share: the layer filter editor (filter-card.tsx) and the history page's
// advanced query builder (history-advanced-editor.tsx). A node reads as one compact line until it is opened
// for editing, sits in a row marked with its depth's colour, and keeps its copy and delete buttons out of
// the way until the row is pointed at.

import * as Icons from 'lucide-react'
import React from 'react'

import { cn } from '@/lib/utils.ts'
import * as F_Msgs from '@/messages/filter.messages'
import * as I18n from '@/messages/i18n'
import { tr } from '@/systems/messages.client'

import { depthBackground, INVALID_PART_CLASS } from './node-tree.helpers.ts'
import { Button } from './ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.tsx'

// -------- the row --------

// One node's row: its depth's coloured bar, then its content. The root has no bar. `gripRef` makes the bar a
// drag handle; without one it is only a marker. `header` renders above the content, at full width.
export function NodeRow(props: {
	depth: number
	// a leaf node's compact row is barely taller than the full grip is wide, so leaf nodes take a narrow grip in
	// both their compact and editing forms, which keeps the row from shifting as it opens
	narrowGrip?: boolean
	invalid?: boolean
	className?: string
	header?: React.ReactNode
	children: React.ReactNode
	ref?: React.Ref<HTMLDivElement>
	gripRef?: React.Ref<HTMLButtonElement>
	rowProps?: React.HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, unknown>
}) {
	const gripClass = cn(depthBackground(props.depth), 'rounded', props.narrowGrip && 'w-3 [&_svg]:size-3', props.depth === 0 && 'hidden')
	return (
		<div
			ref={props.ref}
			{...props.rowProps}
			className={cn(
				'bg-background flex gap-1 min-h-[20px] min-w-[40px] data-[is-dragging=true]:outline-solid rounded-md',
				props.invalid && 'bg-destructive/10 ring-1 ring-inset ring-destructive/60',
			)}
		>
			{props.gripRef ? (
				<button type="button" ref={props.gripRef} className={cn(gripClass, 'cursor-grab')}>
					<Icons.GripVertical />
				</button>
			) : (
				<span aria-hidden className={cn(gripClass, 'shrink-0', props.narrowGrip ? 'w-1.5' : 'w-2')} />
			)}
			<div className="flex min-w-0 flex-1 flex-col">
				{props.header}
				<div className={cn('min-w-0', props.className)}>{props.children}</div>
			</div>
		</div>
	)
}

// The gap between two children: a place to add a node at that exact position rather than at the end of the
// block, and in an editor that reorders by dragging, a drop target. `depth` colours the line it shows.
export function InsertGap(props: {
	depth: number
	label: string
	onClick: () => void
	dropRef?: React.Ref<HTMLButtonElement>
	// a drag is in flight, so every gap shows where it would land
	dragging?: boolean
	isOver?: boolean
}) {
	const dragging = !!props.dragging
	return (
		<div className="relative h-3 w-full min-w-0">
			<button
				type="button"
				ref={props.dropRef}
				aria-label={props.label}
				onClick={props.onClick}
				data-is-over={props.isOver}
				className={cn(
					'group absolute inset-x-0 top-1/2 flex -translate-y-1/2 items-center gap-1',
					// while dragging the target grows over the rows either side rather than pushing them apart,
					// which would move the row the pointer is already aiming at.
					dragging ? 'h-7' : 'h-3',
				)}
			>
				<Icons.Plus className={cn('size-3 shrink-0 text-muted-foreground opacity-0', !dragging && 'group-hover:opacity-100')} />
				<span
					className={cn(
						depthBackground(props.depth),
						'h-1.5 w-full min-w-0 rounded-full transition-opacity',
						// dim while dragging so every landing spot is visible, solid once this one is the target
						dragging ? 'opacity-30' : 'opacity-0 group-hover:opacity-60',
						'group-data-[is-over=true]:opacity-100',
					)}
				/>
			</button>
		</div>
	)
}

// the gap once it is clicked, holding the add menu open at that position
export function InsertGapOpen(props: { children: React.ReactNode }) {
	return <div className="flex min-w-0 items-center py-1">{props.children}</div>
}

export function AddNodeButton(props: { label: string; compact?: boolean } & React.ComponentProps<typeof Button>) {
	const { label, compact, className, ...rest } = props
	return (
		<Button
			className={cn('min-h-0', compact && 'size-6 [&_svg]:size-3.5', className)}
			size="icon"
			variant="outline"
			aria-label={label}
			{...rest}
		>
			<Icons.Plus />
		</Button>
	)
}

// -------- the compact node view --------

// the compact row itself. Its own text is its accessible name, so it carries no label of its own.
export function NodeSummaryButton(props: { onClick: () => void; children: React.ReactNode }) {
	return (
		<button
			type="button"
			data-node-summary=""
			onClick={props.onClick}
			className="min-w-0 rounded-sm px-1 text-start text-sm leading-6 hover:bg-accent"
		>
			{props.children}
		</button>
	)
}

// move/copy/delete stay reachable on a compact row, but stay out of the way until it is pointed at: the
// point of the row is that it can be read. They keep their box either way, so nothing shifts. The row must
// carry `group/row`.
export function CompactOpCluster(props: { children: React.ReactNode }) {
	return (
		<div
			// the buttons are what a row's height actually is, so they shrink with it. Overriding them here
			// rather than threading a size through each one keeps the compact sizing in one place.
			className="flex items-center opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 [&_button]:size-6 [&_svg]:size-3.5"
		>
			{props.children}
		</div>
	)
}

// Each part carries the space that follows it. A flex gap is not whitespace, so a row laid out with one
// reads as "Gamemode=RAAS" when it is copied or read aloud; the trailing space at the end of a row
// collapses in inline flow, so nothing shows for it.
export function ValueChip(props: { children: React.ReactNode; invalid?: boolean }) {
	return (
		<span
			data-invalid={props.invalid || undefined}
			className={cn('rounded-sm bg-muted px-1 py-px font-mono text-xs text-foreground', props.invalid && INVALID_PART_CLASS)}
		>
			{props.children}
		</span>
	)
}

export function OpWord(props: { children: React.ReactNode }) {
	return <span className="text-muted-foreground">{props.children}</span>
}

export function ColumnWord(props: { children: React.ReactNode; invalid?: boolean }) {
	return (
		<span
			data-invalid={props.invalid || undefined}
			className={cn('font-medium', props.invalid && cn('rounded-sm px-1', INVALID_PART_CLASS))}
		>
			{props.children}
		</span>
	)
}

export function Incomplete() {
	return <span className="italic text-muted-foreground">{tr.text(F_Msgs.incompleteNode())}</span>
}

export function BlockWord(props: { children: React.ReactNode }) {
	return <span className="font-semibold">{props.children}</span>
}

// the items of a summary's run of values, separated the way the locale separates a list read aloud as one unit
export function ValueRun(props: { items: React.ReactNode[] }) {
	return I18n.nodeList(props.items, tr.locale, { type: 'unit', style: 'narrow' })
}

const trSummary = tr.withTags({
	op: (chunks) => <OpWord>{chunks}</OpWord>,
	value: (chunks) => <ValueChip>{chunks}</ValueChip>,
})

// a summary message, with its <op> and <value> tags rendered as OpWord and ValueChip
export function SummaryText(props: { msg: Parameters<typeof trSummary.richText>[0] }) {
	return trSummary.richText(props.msg)
}

// -------- the node's buttons --------

export function DoneButton(props: { onClick: () => void }) {
	return (
		<Button size="sm" variant="outline" onClick={props.onClick}>
			{tr.text(F_Msgs.doneEditing())}
		</Button>
	)
}

// on a block this copies the whole subtree, and the copy lands directly below the original
export function DuplicateButton(props: { onClick: () => void }) {
	const label = tr.text(F_Msgs.duplicateNode())
	return (
		<Tooltip help>
			<TooltipTrigger asChild>
				<Button size="icon" variant="ghost" aria-label={label} onClick={props.onClick}>
					<Icons.Copy color="hsl(var(--muted-foreground))" />
				</Button>
			</TooltipTrigger>
			<TooltipContent>
				<p>{label}</p>
			</TooltipContent>
		</Tooltip>
	)
}

export function RemoveButton(props: { onClick: () => void }) {
	return (
		<Button size="icon" variant="ghost" aria-label={tr.text(F_Msgs.removeNode())} onClick={props.onClick}>
			<Icons.Minus color="hsl(var(--destructive))" />
		</Button>
	)
}
