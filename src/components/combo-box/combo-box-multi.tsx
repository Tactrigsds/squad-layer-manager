import { Check, CheckCheck, ChevronDown, ListMinus, ListPlus, LoaderCircle, SquareCheck, Trash2, Undo2, X } from 'lucide-react'
import React, { useEffect, useImperativeHandle, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command.tsx'
import { SubmitChordKbd } from '@/components/ui/kbd'
import * as MenuSizing from '@/components/ui/menu-sizing.ts'
import { Popover, PopoverTrigger } from '@/components/ui/popover.tsx'
import { cn } from '@/lib/utils'
import * as UI_Msgs from '@/messages/ui.messages'
import * as DH from '@/models/display-helpers.models'
import * as KEYS from '@/models/keybinds.models'
import { tr } from '@/systems/messages.client'

import ComboBox, { type ComboBoxHandle, type ComboBoxOption } from './combo-box.tsx'
import { LOADING, POPOVER_SIZING_CLASSES } from './constants.ts'
import { DescriptionBox, type DescriptionBoxHandle } from './description-box.tsx'
import { useComboBoxDismissal } from './dismissal.ts'
import { GroupDrillIn, GroupDrillInHeader, GroupingBar, PrefixedLabel } from './groupings.tsx'
import { clearOnMiddleClickProps } from './middle-click.ts'
import {
	ALL_GROUPS,
	type ComboBoxGroupingDef,
	descriptionTitle,
	groupCounts,
	type GroupingBarEntry,
	groupingBarEntries,
	groupPrefixOf,
	type GroupPrefixRenderer,
	groupRuns,
	type GroupSelection,
	normalizeOptions,
	optionRows,
	optionsInSelection,
	rankRuns,
	resolveGroupings,
	searchKeywords,
	selectableCount,
	VIRTUALIZE_MIN_OPTIONS,
} from './options.ts'
import { useIsComboBoxSheet } from './sheet.ts'
import { useGrowOnlyWidth } from './sizing.ts'
import { ComboBoxSurface } from './surface.tsx'
import { VirtualOptionRows } from './virtual-rows.tsx'

export type ComboBoxMultiProps<T extends string | null = string | null> = {
	className?: string
	// the noun this picks, used in prose ("Selected Factions (3)")
	title?: string
	// the trigger's accessible name, where the noun alone does not identify the picker. Defaults to `title`
	ariaLabel?: string
	inputValue?: string
	setInputValue?: (value: string) => void
	values: T[]
	// trigger text when nothing is selected. Defaults to a prompt, but callers where an empty selection
	// is itself meaningful (a matchup dimension left unconstrained) can say what it means instead
	emptyLabel?: string
	searchPlaceholder?: string
	selectionLimit?: number
	disabled?: boolean
	sort?: boolean
	// the dimensions the list can be narrowed by, in display order; see options.ts. Each gets a control once
	// two or more of its groups are live, and they intersect. The first also orders, prefixes and heads the list.
	groupings?: readonly ComboBoxGroupingDef[]
	// the group each grouping opens on. Defaults to "all"; a grouping named here whose group has no live
	// options falls back to "all".
	defaultGroups?: GroupSelection
	// how a group reads ahead of an option's label. false drops the prefix entirely.
	renderGroupPrefix?: GroupPrefixRenderer | false
	options: (ComboBoxOption<T> | T)[] | typeof LOADING
	onSelect?: React.Dispatch<React.SetStateAction<T[]>>
	ref?: React.ForwardedRef<ComboBoxHandle>
	restrictValueSize?: boolean
	// How the selection reads in the trigger: chips wrapping onto as many rows as they need, growing the
	// trigger (or, with restrictValueSize, capping its height and scrolling), against one ellipsis-clipped
	// line. Off by default, because a trigger that grows with its selection is wrong wherever it sits in a
	// toolbar of fixed height -- a column picker naming fifteen columns, say.
	chipDisplay?: boolean
	selectOnClose?: boolean
	reset?: boolean | T[]
	confirm?: boolean | string
	onConfirm?: (values: T[]) => void
	children?: React.ReactNode
	// picks one value through a ComboBox, with a button ahead of the trigger to switch to the full picker and one
	// ahead of the full picker to switch back, keeping the first value, for pickers where one value is the common
	// case. A selection of two or more arriving from outside shows the full picker.
	singleByDefault?: boolean
}

export default function ComboBoxMulti<T extends string | null>(props: ComboBoxMultiProps<T>) {
	// latched, so removing values from the full picker down to one does not swap it out from under the user
	const [expanded, setExpanded] = useState<'button' | 'selection' | false>(false)
	if (props.singleByDefault && !expanded && props.values.length > 1) setExpanded('selection')
	if (!props.singleByDefault) return <FullComboBoxMulti {...props} />

	const select = (next: T[]) => {
		if (props.confirm) props.onConfirm?.(next)
		else props.onSelect?.(next)
	}

	if (expanded || props.values.length > 1) {
		return (
			<div className={cn('flex min-w-0 items-start gap-1', props.className)}>
				<Button
					variant="ghost"
					size="icon"
					className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
					disabled={props.disabled}
					title={tr.text(UI_Msgs.selectOne())}
					aria-label={tr.text(UI_Msgs.selectOne())}
					onClick={() => {
						if (props.values.length > 1) select(props.values.slice(0, 1))
						setExpanded(false)
					}}
				>
					<ListMinus className="size-4" />
				</Button>
				<FullComboBoxMulti {...props} className="min-w-0 flex-1" initialOpen={expanded === 'button'} />
			</div>
		)
	}

	return (
		<div className={cn('flex min-w-0 items-start gap-1', props.className)}>
			<Button
				variant="ghost"
				size="icon"
				className="size-7 shrink-0 text-muted-foreground hover:text-foreground"
				disabled={props.disabled}
				title={tr.text(UI_Msgs.selectMultiple())}
				aria-label={tr.text(UI_Msgs.selectMultiple())}
				onClick={() => setExpanded('button')}
			>
				<ListPlus className="size-4" />
			</Button>
			<ComboBox
				title={props.ariaLabel ?? props.title ?? ''}
				placeholder={props.emptyLabel}
				searchPlaceholder={props.searchPlaceholder}
				allowEmpty
				emptyLabel={props.emptyLabel}
				className="min-w-0 flex-1"
				inputValue={props.inputValue}
				setInputValue={props.setInputValue}
				value={props.values[0]}
				options={props.options}
				onSelect={(value) => select(value === undefined ? [] : [value])}
				disabled={props.disabled}
				sort={props.sort}
				groupings={props.groupings}
				defaultGroups={props.defaultGroups}
				renderGroupPrefix={props.renderGroupPrefix}
				ref={props.ref}
			>
				{props.children}
			</ComboBox>
		</div>
	)
}

// `initialOpen` mounts the picker open, for the single picker's expand button, whose click is the only one the
// user should need
function FullComboBoxMulti<T extends string | null>(props: ComboBoxMultiProps<T> & { initialOpen?: boolean }) {
	// stands in for a null option value, where a react key or a cmdk value has to be a string
	const NULL = React.useId()
	const { values, selectionLimit, disabled, onSelect: _onSelect = () => {}, selectOnClose = false, reset } = props
	const useInternalState = selectOnClose || !!props.confirm
	const [open, _setOpen] = useState(props.initialOpen ?? false)
	const sheet = useIsComboBoxSheet()
	const [selection, setSelection] = useState<GroupSelection>(props.defaultGroups ?? {})
	const [drillInto, setDrillInto] = useState<string | null>(null)
	const [drillQuery, setDrillQuery] = useState('')
	const [query, setQuery] = useState('')
	const [internalValues, setInternalValues] = useState<T[]>(values)
	const [initialValues, setInitialValues] = useState<T[]>(values)
	const selectOnCloseRef = useRef(selectOnClose)

	// Throw error if selectOnClose flag changes during component lifecycle
	useEffect(() => {
		if (selectOnCloseRef.current !== selectOnClose) {
			throw new Error('selectOnClose flag cannot be changed during component lifecycle')
		}
	}, [selectOnClose])

	const setOpen = React.useCallback(
		(value: boolean) => {
			if (value) {
				setSelection(props.defaultGroups ?? {})
				setDrillInto(null)
				setDrillQuery('')
				setQuery('')
				// reseed the working copy from the props on each open. While open it is the source of truth, so an
				// incoming `values` change must not clobber a selection in progress.
				if (useInternalState) {
					setInternalValues(values)
				}
				// When opening, store the initial values for potential reset (only if reset is true, not an array)
				if (reset === true) {
					setInitialValues(useInternalState ? internalValues : values)
				}
			} else {
				// When closing, if selectOnClose is true, apply internal state to props
				if (selectOnClose) {
					_onSelect(internalValues)
				}
			}
			_setOpen(value)
		},
		[_onSelect, internalValues, selectOnClose, useInternalState, reset, values, props.defaultGroups],
	)

	// opt-in, as the name says: an unset prop leaves the trigger free to use the width its container
	// gives it, and the label's ellipsis cuts only when it actually runs out
	const restrictValueSize = props.restrictValueSize ?? false
	useImperativeHandle(
		props.ref,
		() => ({
			focus: () => {
				setOpen(true)
			},
			get isFocused() {
				return open
			},
			clear: (ephemeral) => {
				if (selectOnClose) {
					setInternalValues([])
					if (!ephemeral) _onSelect([])
				} else {
					if (!ephemeral) _onSelect([])
				}
			},
		}),
		[open, _onSelect, selectOnClose, setOpen],
	)

	const toggled = (prev: T[], value: T): T[] => {
		if (prev.includes(value)) return prev.filter((v) => v !== value)
		if (selectionLimit && prev.length >= selectionLimit) return prev
		return [...prev, value]
	}

	function onSelect(updater: React.SetStateAction<T[]>) {
		if (useInternalState) {
			setInternalValues((currentValues) => {
				const newValues = typeof updater === 'function' ? updater(currentValues) : updater
				if (selectionLimit && newValues.length > selectionLimit) {
					return currentValues
				}
				return newValues
			})
		} else {
			_onSelect((currentValues) => {
				const newValues = typeof updater === 'function' ? updater(currentValues) : updater
				if (selectionLimit && newValues.length > selectionLimit) {
					return currentValues
				}
				return newValues
			})
		}
	}

	const groupings = React.useMemo(() => resolveGroupings(props.groupings), [props.groupings])
	const primary = groupings.at(0)
	const options = React.useMemo(
		() =>
			normalizeOptions(
				'ComboBoxMulti',
				props.options,
				props.sort ?? true,
				primary && { key: primary.key, order: primary.groups.map((g) => g.key) },
			),
		[props.options, props.sort, primary],
	)
	const barEntries = React.useMemo(
		() => (options === LOADING ? [] : groupingBarEntries(options, groupings, selection)),
		[options, groupings, selection],
	)
	// see ComboBox: the picks are stored raw and coerced to live groups at render, so a default naming a
	// group with no options degrades to "all" instead of showing an empty list
	const narrowing = React.useMemo(() => Object.fromEntries(barEntries.map((e) => [e.grouping.key, e.narrowed])), [barEntries])
	const visibleOptions = React.useMemo(
		() => (options === LOADING ? options : optionsInSelection(options, narrowing)),
		[options, narrowing],
	)

	const drillEntry = barEntries.find((entry) => entry.grouping.key === drillInto)
	const openDrill = (grouping: string) => {
		setDrillQuery('')
		setDrillInto(grouping)
	}
	const closeDrill = () => {
		setDrillInto(null)
		setDrillQuery('')
	}
	const pickGroup = (grouping: string, group: string) => setSelection((prev) => ({ ...prev, [grouping]: group }))
	const cycleGroup = (entry: GroupingBarEntry, delta: number) => {
		const keys = [ALL_GROUPS, ...entry.live.map((g) => g.key)]
		const next = (keys.indexOf(entry.narrowed) + delta + keys.length) % keys.length
		pickGroup(entry.grouping.key, keys[next])
	}

	// the primary grouping's own control names it, so only the un-narrowed view prefixes
	const primaryEntry = barEntries.find((entry) => entry.grouping.key === primary?.key)
	const prefixInList = !!primaryEntry && primaryEntry.narrowed === ALL_GROUPS && props.renderGroupPrefix !== false
	const prefixRenderer = props.renderGroupPrefix === false ? undefined : props.renderGroupPrefix
	const suppressHeadings = !!primaryEntry && (primaryEntry.narrowed !== ALL_GROUPS || prefixInList)
	// a selection is read outside the list, where no control or heading says which group it came from
	const selectedPrefix = (option: ComboBoxOption<T> | undefined) =>
		option && props.renderGroupPrefix !== false ? groupPrefixOf(option, primary) : undefined

	// the search input drives whichever list is showing. A caller only ever owns the option query, so a
	// drill-in filters through its own state and hands the option query back untouched on the way out.
	const callerControlsInput = props.setInputValue !== undefined
	const inputValue = drillEntry ? drillQuery : callerControlsInput ? props.inputValue : query
	const onInputChange = drillEntry ? setDrillQuery : callerControlsInput ? props.setInputValue : setQuery

	// what "select all" reaches: the rows the current narrowing leaves, minus the ones nothing can pick
	const selectableVisible = React.useMemo(
		() => (visibleOptions === LOADING ? [] : visibleOptions.filter((option) => !option.disabled).map((option) => option.value)),
		[visibleOptions],
	)
	const optionsByValue = React.useMemo(() => {
		const map = new Map<T, ComboBoxOption<T>>()
		if (options !== LOADING) {
			for (const option of options) map.set(option.value, option)
		}
		return map
	}, [options])

	// the option the mouse is over (in either column) is pushed straight into the description box rather than
	// held in state: hovering restated as a render would rebuild the whole option list for every row crossed
	const descriptionBoxRef = useRef<DescriptionBoxHandle | null>(null)
	const triggerRef = useRef<HTMLButtonElement | null>(null)
	const popoverRef = useGrowOnlyWidth<HTMLDivElement>()
	const hasDescriptions = options !== LOADING && options.some((o) => o.description != null)
	const showDescription = (value: T) => {
		const option = optionsByValue.get(value)
		if (option?.description == null) descriptionBoxRef.current?.hide()
		else descriptionBoxRef.current?.show(descriptionTitle(option), option.description)
	}
	const hideDescription = () => descriptionBoxRef.current?.hide()

	const displayValues = useInternalState ? internalValues : values

	const visibleRuns = React.useMemo(
		() => (visibleOptions === LOADING ? [] : groupRuns(visibleOptions, primary, suppressHeadings)),
		[visibleOptions, primary, suppressHeadings],
	)
	const virtual = options !== LOADING && options.length >= VIRTUALIZE_MIN_OPTIONS
	const virtualRows = React.useMemo(
		() => (virtual ? optionRows(callerControlsInput ? visibleRuns : rankRuns(visibleRuns, query)) : undefined),
		[virtual, callerControlsInput, visibleRuns, query],
	)
	const itemValue = React.useCallback((option: ComboBoxOption<T>) => (option.value === null ? NULL : option.value), [NULL])
	const renderOption = (option: ComboBoxOption<T>) => (
		<CommandItem
			key={itemValue(option)}
			className="fd-mi-chord"
			value={itemValue(option)}
			keywords={searchKeywords(option)}
			onMouseEnter={() => showDescription(option.value)}
			onMouseLeave={hideDescription}
			disabled={option.disabled || (selectionLimit ? values.length >= selectionLimit && !values.includes(option.value) : false)}
			onSelect={() => {
				if (option.disabled) return
				onSelect((prevValues) => toggled(prevValues, option.value))
			}}
		>
			<Check className={cn('me-2 h-4 w-4 shrink-0', displayValues.includes(option.value) ? 'opacity-100' : 'opacity-0')} />
			<span className={cn('min-w-0 flex-1', sheet && option.description ? 'flex flex-col' : 'truncate')}>
				<PrefixedLabel
					prefix={prefixInList ? groupPrefixOf(option, primary) : undefined}
					label={option.label ?? (option.value === null ? DH.NULL_DISPLAY : option.value)}
					render={prefixRenderer}
				/>
				{sheet && option.description && <span className="text-xs font-normal whitespace-normal text-text-2">{option.description}</span>}
			</span>
		</CommandItem>
	)

	const confirmedSet = props.confirm ? new Set(values) : null
	const hasChanges =
		confirmedSet !== null && (displayValues.length !== confirmedSet.size || displayValues.some((v) => !confirmedSet.has(v)))

	// Ctrl+Enter: toggle the highlighted option, apply the result as the confirm button would, and close. cmdk
	// keeps the highlight in the DOM only, as the row's aria-selected, keyed by its data-value.
	const submitHighlighted = (list: HTMLElement) => {
		let next = displayValues
		const item = drillEntry ? null : list.querySelector('[cmdk-item][aria-selected="true"]:not([aria-disabled="true"])')
		const raw = item?.getAttribute('data-value')
		if (raw != null) {
			const value = (raw === NULL ? null : raw) as T
			if (optionsByValue.has(value)) next = toggled(displayValues, value)
		}
		if (props.confirm) {
			const changed = next.length !== values.length || next.some((v) => !values.includes(v))
			if (changed) props.onConfirm?.(next)
		}
		if (selectOnClose || (!useInternalState && next !== displayValues)) _onSelect(next)
		_setOpen(false)
	}

	const chipDisplay = props.chipDisplay ?? false
	let valuesDisplay = ''
	// chip mode renders each selection as its own node, so only the empty-state text is precomputed here
	if (!props.children && !(chipDisplay && displayValues.length > 0)) {
		if (displayValues.length > 0) {
			const displayText = displayValues
				.map((value) => {
					const option = optionsByValue.get(value)
					const displayValue = option ? (option.chipLabel ?? option.label ?? option.value) : value
					const text = typeof displayValue === 'object' ? JSON.stringify(displayValue) : String(displayValue)
					const prefix = selectedPrefix(option)
					return prefix ? `${prefix} ${text}` : text
				})
				.join(', ')

			valuesDisplay = selectionLimit ? `${displayText} (${displayValues.length}/${selectionLimit})` : displayText
		} else {
			valuesDisplay = props.emptyLabel ?? 'Select...'
		}
	}
	const showChips = chipDisplay && displayValues.length > 0
	// while open the working copy holds the selection, and confirm or close applies it as usual
	const clearValues = () => {
		if (open && useInternalState) setInternalValues([])
		else if (props.confirm) props.onConfirm?.([])
		else _onSelect([])
	}
	const trigger = (
		<PopoverTrigger
			ref={triggerRef}
			asChild
			data-combobox-trigger=""
			{...clearOnMiddleClickProps(disabled || displayValues.length === 0 ? undefined : clearValues)}
		>
			{React.isValidElement(props.children) ? (
				props.children
			) : (
				<Button
					data-combobox-trigger=""
					variant="outline"
					disabled={disabled}
					role="combobox"
					aria-expanded={open}
					// the trigger's text is the selection, which two pickers of the same dimension share (the
					// matchup's two sides read alike until one is filled), so it is named rather than left to it
					aria-label={props.ariaLabel || props.title || undefined}
					// truncation is left to the ellipsis on the label below: it cuts at the width actually
					// available, where a character count would cut at a guess about it
					// min-w-0: a flex item defaults to min-width:auto and so refuses to shrink below its
					// content, which would leave the label's ellipsis with nothing to do and let the trigger
					// push out of a flex container instead of truncating inside it.
					// props.className goes last so a caller's width can beat these defaults -- cn merges
					// tailwind conflicts last-wins, so the old ordering silently dropped them
					// chip mode grows multiline as the selection wraps, so let the button size to its content
					// (h-auto) and top-align the chevron; the parent decides how much room it gets
					className={cn(
						restrictValueSize ? 'max-w-[400px]' : 'max-w-full',
						'min-w-0 justify-between',
						// the placeholder reads like ComboBox's, the selection in mono
						displayValues.length > 0 ? 'font-mono' : 'font-normal',
						showChips && 'h-auto min-h-9 items-start py-1',
						props.className,
					)}
				>
					{showChips ? (
						// min-w-0 on both the strip and each chip: a flex item defaults to min-width:auto and so
						// refuses to shrink below its content, which is what let a chip whose label is wider than
						// the trigger overflow it instead of truncating inside it
						<span className="flex min-w-0 grow flex-wrap items-center gap-1">
							{displayValues.map((value) => {
								const option = optionsByValue.get(value)
								const label = option ? (option.chipLabel ?? option.label ?? option.value) : value
								return (
									<span
										key={value === null ? NULL : value}
										className="fd-tok h-4 min-w-0 max-w-full overflow-hidden px-1.5 text-2xs"
									>
										<span className="truncate">
											<PrefixedLabel
												prefix={selectedPrefix(option)}
												label={label === null ? DH.NULL_DISPLAY : label}
												render={prefixRenderer}
											/>
										</span>
									</span>
								)
							})}
							{selectionLimit && (
								<span className="self-center text-xs text-muted-foreground">
									({displayValues.length}/{selectionLimit})
								</span>
							)}
						</span>
					) : (
						<span className="grow overflow-hidden text-ellipsis">{valuesDisplay}</span>
					)}
					<ChevronDown className={cn('size-2.5! shrink-0', showChips && 'mt-1 self-start')} />
				</Button>
			)}
		</PopoverTrigger>
	)

	const guardCloseAutoFocus = useComboBoxDismissal(
		open,
		triggerRef,
		() => setOpen(false),
		() => {
			if (drillInto === null) return false
			closeDrill()
			return true
		},
	)

	const selectionHeader = (
		<div className="flex h-[41px] shrink-0 items-center justify-between border-b px-2">
			<span className="truncate text-sm font-medium">
				{tr.text(UI_Msgs.selectedCount(props.title, displayValues.length, selectionLimit))}
			</span>
			<span className="flex items-center space-x-1">
				{reset &&
					(() => {
						const resetToValues = Array.isArray(reset) ? reset : initialValues
						const resetValues = resetToValues.filter((val) => optionsByValue.has(val))
						const currentSet = new Set(displayValues)
						const resetSet = new Set(resetValues)
						const isIdentical = currentSet.size === resetSet.size && [...currentSet].every((val) => resetSet.has(val))
						return (
							<Button
								variant="ghost"
								size="sm"
								onClick={() => onSelect(resetValues)}
								disabled={isIdentical}
								className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground disabled:opacity-30"
								title={tr.text(UI_Msgs.resetToInitial())}
							>
								<Undo2 className="h-4 w-4 rtl:-scale-x-100" />
							</Button>
						)
					})()}
				{!drillEntry && selectableVisible.some((val) => !displayValues.includes(val)) && (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							// adds the rows on screen to the selection rather than replacing it: under a
							// narrowed grouping the rest of the catalog is not what the user is looking at,
							// and dropping their earlier picks to reach it would be a trap
							const allValues = [...displayValues]
							for (const val of selectableVisible) {
								if (allValues.includes(val)) continue
								if (selectionLimit && allValues.length >= selectionLimit) break
								allValues.push(val)
							}
							onSelect(allValues)
						}}
						className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
						title={tr.text(UI_Msgs.selectAll())}
					>
						<CheckCheck className="h-4 w-4" />
					</Button>
				)}
				{displayValues.length > 0 && (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => onSelect([])}
						className="h-8 w-8 p-0 text-destructive hover:text-destructive"
						title={tr.text(UI_Msgs.clearAll())}
					>
						<Trash2 className="h-4 w-4" />
					</Button>
				)}
				{!props.confirm && !sheet && (
					<Button
						variant="ghost"
						size="sm"
						onClick={() => setOpen(false)}
						className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
						title={tr.text(UI_Msgs.close())}
					>
						<X className="h-4 w-4" />
					</Button>
				)}
			</span>
		</div>
	)

	return (
		<Popover open={open} onOpenChange={setOpen}>
			{trigger}
			<ComboBoxSurface
				title={props.ariaLabel ?? props.title ?? ''}
				onClose={() => setOpen(false)}
				popoverProps={{
					align: 'start',
					ref: popoverRef,
					className: cn('relative p-0', POPOVER_SIZING_CLASSES),
					// see ComboBox
					onEscapeKeyDown: (e) => e.preventDefault(),
					onCloseAutoFocus: guardCloseAutoFocus,
				}}
			>
				{/* gate on open so the option elements aren't built on every render while closed --
				    option lists can be thousands of entries long */}
				{open && !sheet && hasDescriptions && <DescriptionBox ref={descriptionBoxRef} placement="top" />}
				{open && (
					<Command
						shouldFilter={drillEntry ? true : !virtual && !props.setInputValue}
						className={cn('min-h-0', sheet && 'flex-1')}
						onKeyDown={(e) => {
							if (KEYS.matches(e, 'combo-box-commit')) {
								// claimed here, before cmdk would toggle the option without closing
								e.preventDefault()
								submitHighlighted(e.currentTarget)
								return
							}
							if (e.key !== 'Tab') return
							const tabbed = barEntries.find((entry) => entry.control === 'tabs')
							if (!tabbed) return
							e.preventDefault()
							cycleGroup(tabbed, e.shiftKey ? -1 : 1)
						}}
					>
						<div className={cn('flex min-h-0', sheet && 'flex-1')}>
							<div
								className={cn(
									'flex grow shrink flex-col',
									sheet ? 'min-h-0' : ['border-e', MenuSizing.MENU_MIN_WIDTH_CLASS, MenuSizing.MENU_MAX_WIDTH_CLASS],
								)}
							>
								{/* the sheet has no room for the selection pane, so the checks in the list stand for it */}
								{sheet && selectionHeader}
								<div className="shrink-0 border-b">
									<CommandInput
										value={inputValue}
										onValueChange={onInputChange}
										placeholder={props.searchPlaceholder ?? tr.text(UI_Msgs.searchOptions())}
									/>
								</div>
								{drillEntry ? (
									<GroupDrillInHeader grouping={drillEntry.grouping} onBack={closeDrill} />
								) : (
									<GroupingBar groupings={barEntries} onPick={pickGroup} onDrill={openDrill} />
								)}
								<CommandList className={cn('min-h-0', sheet ? 'flex-1 max-h-none' : MenuSizing.MENU_LIST_MAX_HEIGHT_CLASS)}>
									<CommandEmpty>{tr.text(UI_Msgs.noResults())}</CommandEmpty>
									{drillEntry && options !== LOADING && (
										<GroupDrillIn
											grouping={drillEntry.grouping}
											live={drillEntry.live}
											counts={groupCounts(options, drillEntry.grouping, narrowing)}
											narrowed={drillEntry.narrowed}
											total={selectableCount(options, narrowing, drillEntry.grouping.key)}
											onPick={(group) => {
												pickGroup(drillEntry.grouping.key, group)
												closeDrill()
											}}
										/>
									)}
									{!drillEntry && options === LOADING && (
										<CommandGroup>
											<CommandItem>
												<LoaderCircle className="me-2 h-4 w-4 animate-spin" />
												{tr.text(UI_Msgs.loadingEllipsis())}
											</CommandItem>
										</CommandGroup>
									)}
									{!drillEntry && virtualRows && (
										<VirtualOptionRows rows={virtualRows} itemValue={itemValue} rowKey={itemValue} renderOption={renderOption} />
									)}
									{!drillEntry &&
										!virtualRows &&
										visibleRuns.map((run, i) => (
											<CommandGroup key={run.heading ?? `run-${i}`} heading={run.heading}>
												{run.options.map(renderOption)}
											</CommandGroup>
										))}
								</CommandList>
							</div>

							{/* on a narrow screen this pane gives up its width before the option pane does */}
							{!sheet && (
								<div className="flex w-64 min-w-32 shrink-[8] flex-col">
									{selectionHeader}
									{/* out of flow, so a long selection scrolls here instead of heightening the option pane beside it */}
									<div className="relative min-h-[calc(var(--mi-h)*4)] flex-1">
										<div className="absolute inset-0 space-y-1 overflow-y-auto p-2">
											{displayValues.length === 0 ? (
												<div className="text-sm text-muted-foreground text-center py-8">
													{tr.text(UI_Msgs.nothingSelected())}
												</div>
											) : (
												displayValues.map((value) => {
													const option = optionsByValue.get(value)
													const displayText = option ? (option.label ?? option.value) : value
													return (
														<div
															key={value}
															className="flex items-center justify-between p-2 bg-muted rounded-sm text-sm cursor-pointer"
															onMouseEnter={() => showDescription(value)}
															onMouseLeave={hideDescription}
															onMouseDown={(e) => {
																if (e.button === 1) {
																	e.preventDefault()
																	onSelect((prevValues) => prevValues.filter((v) => v !== value))
																}
															}}
														>
															<span className="flex-1 truncate">
																<PrefixedLabel
																	prefix={selectedPrefix(option)}
																	label={displayText === null ? DH.NULL_DISPLAY : displayText}
																	render={prefixRenderer}
																/>
															</span>
															<Button
																variant="ghost"
																size="sm"
																onClick={() => onSelect((prevValues) => prevValues.filter((v) => v !== value))}
																className="h-6 w-6 p-0 text-muted-foreground hover:text-destructive ms-2"
															>
																<X className="h-3 w-3" />
															</Button>
														</div>
													)
												})
											)}
										</div>
									</div>
								</div>
							)}
						</div>

						{sheet && !props.confirm && (
							<div className="shrink-0 border-t p-2">
								<Button className="w-full" onClick={() => setOpen(false)}>
									{tr.text(UI_Msgs.done())}
								</Button>
							</div>
						)}
						{/* Full-width confirm button */}
						{props.confirm && (
							<div className="border-t shrink-0">
								<Button
									variant="ghost"
									onClick={() => {
										props.onConfirm?.(displayValues)
										setOpen(false)
									}}
									disabled={!hasChanges}
									className="w-full rounded-none h-9 text-primary hover:text-primary hover:bg-primary/10 flex items-center justify-center gap-2 disabled:opacity-40"
								>
									<SquareCheck className="h-4 w-4" />
									<span className="text-sm">{typeof props.confirm === 'string' ? props.confirm : tr.text(UI_Msgs.confirm())}</span>
									<SubmitChordKbd className="pointer-coarse:hidden" />
								</Button>
							</div>
						)}
					</Command>
				)}
			</ComboBoxSurface>
		</Popover>
	)
}
