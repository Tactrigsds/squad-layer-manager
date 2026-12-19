import * as Obj from '@/lib/object-utils'
import { cn } from '@/lib/utils'
import { BaseZIndexContext, useZIndex, ZI_OFFSETS } from '@/models/zindex.models'
import {
	DraggableWindowContext,
	type DraggableWindowContextValue,
	DraggableWindowOutletContext,
	DraggableWindowStore,
	useDraggableWindow,
	useDraggableWindowContext,
	useOpenWindows,
	useOutletKey,
	useWindowDefinitions,
	type WindowDefinition,
	type WindowState,
} from '@/systems/draggable-window.client'
import * as KBClient from '@/systems/keybinds.client'
import * as OverlayHistory from '@/systems/overlay-history.client'

export { useDraggableWindow, useDraggableWindowContext }
import {
	ChevronLeftIcon,
	Cross2Icon,
	DrawingPinFilledIcon,
	DrawingPinIcon,
	EnterFullScreenIcon,
	ExitFullScreenIcon,
	ExternalLinkIcon,
} from '@radix-ui/react-icons'
import * as React from 'react'
import { createPortal, flushSync } from 'react-dom'

import * as Browser from '@/lib/browser'
import * as UI_Msgs from '@/messages/ui.messages'
import * as DW from '@/models/draggable-windows.models'
import { tr } from '@/systems/messages.client'
import * as SubmitChordClient from '@/systems/submit-chord.client'

// ============================================================================
// Window Instance
// ============================================================================

type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

// Edge strips (thin) and corner squares (on top), positioned absolutely within the fixed content box.
const RESIZE_HANDLES: { dir: ResizeDir; className: string }[] = [
	{ dir: 'n', className: 'top-0 inset-s-0 inset-e-0 h-1 cursor-ns-resize' },
	{ dir: 's', className: 'bottom-0 inset-s-0 inset-e-0 h-1 cursor-ns-resize' },
	{ dir: 'e', className: 'top-0 bottom-0 inset-e-0 w-1 cursor-ew-resize' },
	{ dir: 'w', className: 'top-0 bottom-0 inset-s-0 w-1 cursor-ew-resize' },
	{ dir: 'nw', className: 'top-0 inset-s-0 h-2 w-2 cursor-nwse-resize' },
	{ dir: 'se', className: 'bottom-0 inset-e-0 h-2 w-2 cursor-nwse-resize' },
	{ dir: 'ne', className: 'top-0 inset-e-0 h-2 w-2 cursor-nesw-resize' },
	{ dir: 'sw', className: 'bottom-0 inset-s-0 h-2 w-2 cursor-nesw-resize' },
]

const BAR_CONTROLS_SELECTOR = 'button, a, input, [role="button"]'
// how far a press on a maximized window's drag bar moves before it restores the window and drags it
const RESTORE_DRAG_THRESHOLD_PX = 4

type WindowMeasure = { size: { width: number; height: number }; dragBarHeight: number }

function clampMoved(pos: { x: number; y: number }, m: WindowMeasure) {
	return DW.clampMovedWindow(pos, m.size, { width: window.innerWidth, height: window.innerHeight }, m.dragBarHeight)
}

interface DraggableWindowInstanceProps {
	window: WindowState
	definition: WindowDefinition
}

function DraggableWindowInstance({ window: windowState, definition }: DraggableWindowInstanceProps) {
	const contentRef = React.useRef<HTMLDivElement | null>(null)
	const kbScope = KBClient.useScope('window', {})
	const dragBarRef = React.useRef<HTMLElement | null>(null)
	const positionRef = React.useRef<{ x: number; y: number } | null>(null)
	const dragStartRef = React.useRef<{ mouseX: number; mouseY: number; elementX: number; elementY: number; measure: WindowMeasure } | null>(
		null,
	)
	const isDraggingRef = React.useRef(false)
	// a press on a maximized window's drag bar, which becomes a drag once it moves far enough
	const restoreGrabRef = React.useRef<{ mouseX: number; mouseY: number } | null>(null)
	const isResizingRef = React.useRef(false)
	const [dragBarNode, setDragBarNode] = React.useState<HTMLElement | null>(null)

	const offset = definition.offset ?? 8
	const collisionPadding = definition.collisionPadding ?? 16
	const initialPosition = definition.initialPosition ?? 'below'
	// On a phone a floating window has nowhere to float: it fills the screen, with the drag bar as a title bar
	// carrying a back button. Dragging and resizing are off, and the body scrolls inside it.
	const phone = Browser.useIsSmallViewport()
	// the maximized classes override the inline position and size without clearing them, so restoring returns the
	// window to where it was
	const maximized = windowState.isMaximized && !phone

	const applyPosition = React.useCallback((pos: { x: number; y: number }) => {
		const content = contentRef.current
		if (!content) return
		content.style.left = `${pos.x}px`
		content.style.top = `${pos.y}px`
		content.style.visibility = 'visible'
		positionRef.current = pos
	}, [])

	// measured once per gesture, since reading layout after each position write would force a reflow per mousemove
	const measure = React.useCallback((): WindowMeasure => {
		const size = contentRef.current!.getBoundingClientRect()
		return { size, dragBarHeight: dragBarRef.current?.offsetHeight ?? size.height }
	}, [])

	const clampToViewport = React.useCallback(() => {
		const content = contentRef.current
		const currentPos = positionRef.current
		// a maximized window measures as the viewport, which would clamp the position it restores to
		if (!content || !currentPos || isResizingRef.current || content.dataset.maximized !== undefined) return

		const clamped = clampMoved(currentPos, measure())
		if (clamped.x !== currentPos.x || clamped.y !== currentPos.y) {
			applyPosition(clamped)
		}
	}, [measure, applyPosition])

	const close = React.useCallback(() => {
		DraggableWindowStore.getState().closeWindow(windowState.id)
	}, [windowState.id])
	OverlayHistory.useBackDismiss(true, close)

	const bringToFront = React.useCallback(() => {
		DraggableWindowStore.getState().bringToFront(windowState.id)
	}, [windowState.id])

	const setIsPinned = React.useCallback(
		(pinned: boolean) => {
			DraggableWindowStore.getState().setIsPinned(windowState.id, pinned)
		},
		[windowState.id],
	)

	const setIsMaximized = React.useCallback(
		(maximized: boolean) => {
			DraggableWindowStore.getState().setIsMaximized(windowState.id, maximized)
		},
		[windowState.id],
	)

	const registerDragBar = React.useCallback((element: HTMLElement | null) => {
		dragBarRef.current = element
		setDragBarNode(element)
	}, [])

	// Calculate initial position once when content is measured
	React.useLayoutEffect(() => {
		if (positionRef.current !== null) return
		if (phone) {
			positionRef.current = { x: 0, y: 0 }
			if (contentRef.current) contentRef.current.style.visibility = 'visible'
			return
		}

		const content = contentRef.current
		if (!content) return

		if (definition.resizable) {
			// the default size is a preference, not a demand: a viewport too small to hold it opens the window at
			// whatever does fit, down to the minimum
			const fit = (preferred: number, min: number, available: number) =>
				Math.max(min, Math.min(preferred, available - collisionPadding * 2))
			const body = definition.initialSize?.(windowState.props)
			// a body size leaves room for what surrounds the body: the window's border and its drag bar
			const width = body ? body.width + content.offsetWidth - content.clientWidth : definition.defaultWidth
			const height = body
				? body.height + content.offsetHeight - content.clientHeight + (dragBarRef.current?.offsetHeight ?? 0)
				: definition.defaultHeight
			if (width) content.style.width = `${fit(width, definition.minWidth ?? 240, window.innerWidth)}px`
			if (height) content.style.height = `${fit(height, definition.minHeight ?? 160, window.innerHeight)}px`
		}

		const pos = DW.solveInitialPosition({
			anchor: windowState.anchorRect,
			size: content.getBoundingClientRect(),
			preferred: initialPosition,
			offset,
			padding: collisionPadding,
			viewport: { width: window.innerWidth, height: window.innerHeight },
			rtl: document.documentElement.dir === 'rtl',
		})
		applyPosition(pos)
	}, [
		phone,
		windowState.anchorRect,
		initialPosition,
		offset,
		collisionPadding,
		applyPosition,
		definition.resizable,
		definition.defaultWidth,
		definition.defaultHeight,
		definition.initialSize,
		windowState.props,
		definition.minWidth,
		definition.minHeight,
		definition,
	])

	// Handle click outside
	React.useEffect(() => {
		if (windowState.isPinned) return

		const handleClickOutside = (e: MouseEvent) => {
			const content = contentRef.current
			if (!content) return

			const target = e.target as Element
			if (content.contains(target)) {
				return
			}
			// popovers, combo boxes and dialogs render in portals at body level, outside the window's DOM node;
			// a mousedown inside one of them is not a click on the page behind the window. The tutorial tour's
			// overlay is the same case: it narrates the window, so pressing Next on its card must not dismiss it.
			if (target.closest?.('[data-radix-popper-content-wrapper], [role="dialog"], [data-tour-overlay]')) {
				return
			}

			close()
		}

		// Delay to avoid closing immediately on the same click that opened
		const timeoutId = setTimeout(() => {
			document.addEventListener('mousedown', handleClickOutside)
		}, 0)

		return () => {
			clearTimeout(timeoutId)
			document.removeEventListener('mousedown', handleClickOutside)
		}
	}, [windowState.isPinned, close])

	// Handle escape key
	React.useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				const content = contentRef.current
				if (content?.contains(document.activeElement) || document.activeElement === content) {
					close()
				}
			}
		}

		document.addEventListener('keydown', handleKeyDown)
		return () => document.removeEventListener('keydown', handleKeyDown)
	}, [close])

	React.useEffect(() => {
		const content = contentRef.current
		if (!content) return
		return Browser.containWheel(content)
	}, [])

	// Keep window in bounds when viewport or content resizes
	React.useEffect(() => {
		const content = contentRef.current
		if (!content) return

		const resizeObserver = new ResizeObserver(clampToViewport)
		resizeObserver.observe(content)

		window.addEventListener('resize', clampToViewport)
		return () => {
			resizeObserver.disconnect()
			window.removeEventListener('resize', clampToViewport)
		}
	}, [clampToViewport])

	// Handle dragging
	React.useEffect(() => {
		const content = contentRef.current
		if (!dragBarNode || !content || phone) return

		const isMaximized = () => content.dataset.maximized !== undefined
		// a window can be maximized only when it shows a maximize toggle
		const canMaximize = () => content.querySelector('[data-window-control="maximize"]') !== null

		const startDrag = (mouseX: number, mouseY: number, elementPos: { x: number; y: number }, windowMeasure: WindowMeasure) => {
			isDraggingRef.current = true
			content.classList.add('select-none')
			dragStartRef.current = { mouseX, mouseY, elementX: elementPos.x, elementY: elementPos.y, measure: windowMeasure }
		}

		const handleMouseDown = (e: MouseEvent) => {
			if (!positionRef.current) return
			if (e.button !== 0) return
			// a press on the bar's own controls is theirs. Taken as a drag, its mouseup would pin the window before the
			// pin toggle's click unpinned it again.
			if ((e.target as Element).closest(BAR_CONTROLS_SELECTOR)) {
				bringToFront()
				return
			}

			e.preventDefault()
			bringToFront()
			if (isMaximized()) {
				restoreGrabRef.current = { mouseX: e.clientX, mouseY: e.clientY }
				return
			}
			startDrag(e.clientX, e.clientY, positionRef.current, measure())
		}

		// Restores the window under the cursor, keeping the cursor at the same relative spot along the drag bar, and
		// carries on the press as a drag.
		const restoreIntoDrag = (grab: { mouseX: number; mouseY: number }, e: MouseEvent) => {
			const maximizedRect = content.getBoundingClientRect()
			const grabRatioX = (grab.mouseX - maximizedRect.left) / maximizedRect.width
			const grabOffsetY = grab.mouseY - maximizedRect.top
			// flushed so the restored size can be measured before the first move is applied
			flushSync(() => setIsMaximized(false))
			const windowMeasure = measure()
			const pos = clampMoved({ x: e.clientX - grabRatioX * windowMeasure.size.width, y: e.clientY - grabOffsetY }, windowMeasure)
			applyPosition(pos)
			startDrag(e.clientX, e.clientY, pos, windowMeasure)
		}

		const handleMouseMove = (e: MouseEvent) => {
			const grab = restoreGrabRef.current
			if (grab) {
				if (Math.hypot(e.clientX - grab.mouseX, e.clientY - grab.mouseY) < RESTORE_DRAG_THRESHOLD_PX) return
				restoreGrabRef.current = null
				restoreIntoDrag(grab, e)
				return
			}
			if (!isDraggingRef.current || !dragStartRef.current) return

			const deltaX = e.clientX - dragStartRef.current.mouseX
			const deltaY = e.clientY - dragStartRef.current.mouseY

			applyPosition(
				clampMoved(
					{
						x: dragStartRef.current.elementX + deltaX,
						y: dragStartRef.current.elementY + deltaY,
					},
					dragStartRef.current.measure,
				),
			)
		}

		const handleMouseUp = () => {
			restoreGrabRef.current = null
			if (!isDraggingRef.current) return
			isDraggingRef.current = false
			content.classList.remove('select-none')
			if (dragStartRef.current) {
				setIsPinned(true)
			}
			dragStartRef.current = null
		}

		const handleDoubleClick = (e: MouseEvent) => {
			if (e.button !== 0 || !canMaximize()) return
			if ((e.target as Element).closest(BAR_CONTROLS_SELECTOR)) return
			setIsMaximized(!isMaximized())
		}

		dragBarNode.addEventListener('mousedown', handleMouseDown)
		dragBarNode.addEventListener('dblclick', handleDoubleClick)
		document.addEventListener('mousemove', handleMouseMove)
		document.addEventListener('mouseup', handleMouseUp)

		return () => {
			dragBarNode.removeEventListener('mousedown', handleMouseDown)
			dragBarNode.removeEventListener('dblclick', handleDoubleClick)
			document.removeEventListener('mousemove', handleMouseMove)
			document.removeEventListener('mouseup', handleMouseUp)
		}
	}, [dragBarNode, bringToFront, applyPosition, measure, setIsPinned, setIsMaximized, phone])

	const handleMouseDown = React.useCallback(() => {
		bringToFront()
	}, [bringToFront])

	// Imperative edge/corner resizing. Mirrors the drag effect: no React state during the gesture, position/size
	// are written straight to the DOM. Size is session-only (lives on the DOM node for the window's lifetime).
	const minWidth = definition.minWidth ?? 240
	const minHeight = definition.minHeight ?? 160
	const beginResize = React.useCallback(
		(e: React.MouseEvent, dir: ResizeDir) => {
			const content = contentRef.current
			const pos = positionRef.current
			if (!content || !pos || e.button !== 0) return

			e.preventDefault()
			e.stopPropagation()
			bringToFront()
			isResizingRef.current = true
			content.classList.add('select-none')

			const rect = content.getBoundingClientRect()
			const start = { mouseX: e.clientX, mouseY: e.clientY, width: rect.width, height: rect.height, x: pos.x, y: pos.y }

			const onMove = (ev: MouseEvent) => {
				const dx = ev.clientX - start.mouseX
				const dy = ev.clientY - start.mouseY
				let { width, height, x, y } = start
				if (dir.includes('e')) width = Math.max(minWidth, start.width + dx)
				if (dir.includes('w')) {
					width = Math.max(minWidth, start.width - dx)
					x = start.x + start.width - width
				}
				if (dir.includes('s')) height = Math.max(minHeight, start.height + dy)
				if (dir.includes('n')) {
					height = Math.max(minHeight, start.height - dy)
					y = start.y + start.height - height
				}
				content.style.width = `${width}px`
				content.style.height = `${height}px`
				content.style.left = `${x}px`
				content.style.top = `${y}px`
				positionRef.current = { x, y }
			}

			const onUp = () => {
				isResizingRef.current = false
				content.classList.remove('select-none')
				setIsPinned(true)
				clampToViewport()
				document.removeEventListener('mousemove', onMove)
				document.removeEventListener('mouseup', onUp)
			}

			document.addEventListener('mousemove', onMove)
			document.addEventListener('mouseup', onUp)
		},
		[bringToFront, setIsPinned, clampToViewport, minWidth, minHeight],
	)

	const Component = definition.component
	const effectiveZIndex = useZIndex(ZI_OFFSETS.DRAGGABLE_WINDOW_FLOOR + windowState.stackOrder)

	const contextValue = React.useMemo<DraggableWindowContextValue>(
		() => ({
			windowId: windowState.id,
			close,
			isPinned: windowState.isPinned,
			setIsPinned,
			isMaximized: windowState.isMaximized,
			setIsMaximized,
			bringToFront,
			registerDragBar,
			zIndex: effectiveZIndex,
		}),
		[
			windowState.id,
			windowState.isPinned,
			windowState.isMaximized,
			effectiveZIndex,
			close,
			setIsPinned,
			setIsMaximized,
			bringToFront,
			registerDragBar,
		],
	)

	return (
		<DraggableWindowContext.Provider value={contextValue}>
			<div
				ref={(node) => {
					contentRef.current = node
					kbScope.ref(node)
				}}
				role="dialog"
				tabIndex={-1}
				data-maximized={maximized || undefined}
				onMouseDown={handleMouseDown}
				className={cn(
					// w-max: a fixed box with auto width shrinks to the space between its left edge and the viewport's
					// right edge, so it would squeeze as it is dragged past the right edge
					'fd-win fixed w-max outline-none invisible',
					definition.resizable && 'flex flex-col overflow-hidden',
					(phone || maximized) &&
						// physical: overrides the dragged position, which is kept as style.left in screen coordinates
						'inset-0 top-0! left-0! flex h-full! w-full! max-w-none! flex-col overflow-hidden rounded-none border-0',
				)}
				style={{ zIndex: effectiveZIndex, maxWidth: `calc(100vw - ${collisionPadding * 2}px)` }}
			>
				<KBClient.Context.Provider value={kbScope.id}>
					<BaseZIndexContext.Provider value={effectiveZIndex}>
						<Component {...windowState.props} />
					</BaseZIndexContext.Provider>
				</KBClient.Context.Provider>
				{definition.resizable &&
					!phone &&
					!maximized &&
					RESIZE_HANDLES.map((h) => (
						<div
							key={h.dir}
							onMouseDown={(e) => beginResize(e, h.dir)}
							className={cn('absolute ', h.className)}
							style={{ zIndex: effectiveZIndex + ZI_OFFSETS.MINOR_CEILING }}
						/>
					))}
			</div>
		</DraggableWindowContext.Provider>
	)
}

// ============================================================================
// Window Outlet (renders all open windows)
// ============================================================================

export function DraggableWindowOutlet(props: {
	outletKey: unknown
	getElement?: () => HTMLElement | null | undefined
	children: React.ReactNode
}) {
	const openWindows = useOpenWindows()
	const definitions = useWindowDefinitions()

	const outletKeyRef = React.useRef(props.outletKey)
	outletKeyRef.current = props.outletKey

	React.useEffect(() => {
		return () => {
			const state = DraggableWindowStore.getState()
			for (const win of state.windows) {
				if (Obj.deepEqual(win.outletKey, outletKeyRef.current)) {
					state.closeWindow(win.id)
				}
			}
		}
	}, [])

	const element = props.getElement?.() ?? document.body
	const outletContextValue = React.useMemo(
		() => ({ outletKey: props.outletKey, getElement: props.getElement }),
		[props.outletKey, props.getElement],
	)
	return (
		<DraggableWindowOutletContext.Provider value={outletContextValue}>
			{createPortal(
				<React.Suspense fallback={null}>
					{openWindows.map((windowState) => {
						if (!Obj.deepEqual(windowState.outletKey, props.outletKey)) return null
						const def = definitions.find((d) => d.type === windowState.type)
						if (!def) return null
						return <DraggableWindowInstance key={windowState.id} window={windowState} definition={def} />
					})}
				</React.Suspense>,
				element,
			)}
			{props.children}
		</DraggableWindowOutletContext.Provider>
	)
}

// ============================================================================
// Window Content Components
// ============================================================================

interface DraggableWindowDragBarProps extends React.HTMLAttributes<HTMLDivElement> {
	ref?: React.Ref<HTMLDivElement>
}

export function DraggableWindowDragBar({ className, children, ref, ...props }: DraggableWindowDragBarProps) {
	const { registerDragBar, close } = useDraggableWindow()
	const phone = Browser.useIsSmallViewport()

	const combinedRef = React.useCallback(
		(node: HTMLDivElement | null) => {
			registerDragBar(node)
			if (typeof ref === 'function') {
				ref(node)
			} else if (ref) {
				ref.current = node
			}
		},
		[registerDragBar, ref],
	)

	return (
		<div ref={combinedRef} className={cn('fd-win-h shrink-0', phone && 'h-(--nav-h) cursor-default ps-0', className)} {...props}>
			{phone && (
				<button
					type="button"
					data-window-control="close"
					{...SubmitChordClient.closeAttrs}
					onClick={close}
					className="fd-btn fd-btn-ghost fd-btn-ico"
					aria-label={tr.text(UI_Msgs.closeWindow())}
				>
					<ChevronLeftIcon className="rtl:-scale-x-100" />
				</button>
			)}
			{children}
		</div>
	)
}

interface DraggableWindowTitleProps extends React.HTMLAttributes<HTMLHeadingElement> {
	ref?: React.Ref<HTMLHeadingElement>
}

export function DraggableWindowTitle({ className, ref, ...props }: DraggableWindowTitleProps) {
	return (
		<h3
			ref={ref}
			className={cn('fd-cond min-w-0 flex-1 truncate text-sm font-bold', className)}
			title={typeof props.children === 'string' ? props.children : undefined}
			{...props}
		/>
	)
}

interface DraggableWindowPinToggleProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
	ref?: React.Ref<HTMLButtonElement>
}

export function DraggableWindowPinToggle({ className, ref, ...props }: DraggableWindowPinToggleProps) {
	const { isPinned, setIsPinned } = useDraggableWindow()
	const phone = Browser.useIsSmallViewport()
	if (phone) return null

	return (
		<button
			ref={ref}
			type="button"
			onClick={() => setIsPinned(!isPinned)}
			className={cn('fd-btn fd-btn-ghost fd-btn-ico fd-btn-sm', isPinned && 'text-pri-hi', className)}
			aria-label={isPinned ? 'Unpin window' : 'Pin window'}
			{...props}
		>
			{isPinned ? <DrawingPinFilledIcon /> : <DrawingPinIcon />}
		</button>
	)
}

interface DraggableWindowMaximizeToggleProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
	ref?: React.Ref<HTMLButtonElement>
}

export function DraggableWindowMaximizeToggle({ className, ref, ...props }: DraggableWindowMaximizeToggleProps) {
	const { isMaximized, setIsMaximized } = useDraggableWindow()
	const phone = Browser.useIsSmallViewport()
	if (phone) return null

	return (
		<button
			ref={ref}
			type="button"
			data-window-control="maximize"
			aria-pressed={isMaximized}
			onClick={() => setIsMaximized(!isMaximized)}
			className={cn('fd-btn fd-btn-ghost fd-btn-ico fd-btn-sm', className)}
			aria-label={tr.text(isMaximized ? UI_Msgs.restoreWindow() : UI_Msgs.maximizeWindow())}
			{...props}
		>
			{isMaximized ? <ExitFullScreenIcon /> : <EnterFullScreenIcon />}
		</button>
	)
}

interface DraggableWindowPopoutProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
	// the page that shows the window's content on its own
	href: string
	ref?: React.Ref<HTMLButtonElement>
}

// Moves the window's content into a browser popup the size of the window, and closes the window.
export function DraggableWindowPopout({ href, className, ref, ...props }: DraggableWindowPopoutProps) {
	const { close } = useDraggableWindow()
	const phone = Browser.useIsSmallViewport()
	if (phone) return null

	return (
		<button
			ref={ref}
			type="button"
			data-window-control="popout"
			onClick={(e) => {
				const rect = e.currentTarget.closest('[role="dialog"]')?.getBoundingClientRect()
				const size = rect ? `,width=${Math.round(rect.width)},height=${Math.round(rect.height)}` : ''
				window.open(href, '_blank', `popup=yes${size}`)
				close()
			}}
			className={cn('fd-btn fd-btn-ghost fd-btn-ico fd-btn-sm', className)}
			aria-label={tr.text(UI_Msgs.popoutWindow())}
			title={tr.text(UI_Msgs.popoutWindow())}
			{...props}
		>
			<ExternalLinkIcon />
		</button>
	)
}

interface DraggableWindowCloseProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
	ref?: React.Ref<HTMLButtonElement>
}

export function DraggableWindowClose({ className, onClick, ref, ...props }: DraggableWindowCloseProps) {
	const { close } = useDraggableWindow()
	const phone = Browser.useIsSmallViewport()

	const handleClick = React.useCallback(
		(e: React.MouseEvent<HTMLButtonElement>) => {
			close()
			onClick?.(e)
		},
		[close, onClick],
	)

	if (phone) return null
	// data-window-control is a stable hook for whoever needs to point at this control. Not data-tour: the component
	// is shared, so that would tag every window at once, and a selector can scope to the one window it means.
	return (
		<button
			ref={ref}
			type="button"
			data-window-control="close"
			{...SubmitChordClient.closeAttrs}
			onClick={handleClick}
			className={cn('fd-btn fd-btn-ghost fd-btn-ico fd-btn-sm', className)}
			aria-label={tr.text(UI_Msgs.closeWindow())}
			{...props}
		>
			<Cross2Icon />
		</button>
	)
}

// ============================================================================
// Open Window Interaction (with preloading support)
// ============================================================================

interface OpenWindowInteractionProps<TProps> {
	windowId: string
	windowProps: TProps
	preload: 'intent' | 'viewport' | 'render' | 'none'
	intentDelay?: number
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	render: React.FunctionComponent<any>
	ref?: React.Ref<Element>
	[extra: string]: unknown
}

export function OpenWindowInteraction<TProps>(_props: OpenWindowInteractionProps<TProps>) {
	const eltRef = React.useRef<Element | null>(null)
	const [props, otherEltProps] = Obj.partition(_props, 'ref', 'windowId', 'windowProps', 'preload', 'intentDelay', 'render')

	// Read at interaction time rather than subscribed: this only ever gates a redundant preload, and a
	// subscription here costs two linear scans of the definitions and the loader cache per render, on every
	// element that can open a window. The activity feed renders one per player mention.
	const isLoaded = () => {
		const state = DraggableWindowStore.getState()
		const def = state.definitions.find((d) => d.type === props.windowId)
		if (!def) return false
		const instanceId = def.getId(props.windowProps)
		return !!state.loaderCache.find((e) => e.key?.windowId === instanceId)?.data
	}

	const outletKey = useOutletKey()
	const openWindow = React.useCallback(
		(anchor?: Element | null) => {
			DraggableWindowStore.getState().openWindow(props.windowId, props.windowProps, anchor as HTMLElement | null, outletKey)
		},
		[props.windowId, props.windowProps, outletKey],
	)

	const preloadWindow = React.useCallback(() => {
		if (isLoaded()) return
		DraggableWindowStore.getState().preloadWindow(props.windowId, props.windowProps, outletKey)
		// eslint-disable-next-line react-hooks/exhaustive-deps -- isLoaded reads the store, so it is not a dep
	}, [props.windowId, props.windowProps, outletKey])

	const intentTimeout = React.useRef<NodeJS.Timeout | null>(null)

	// Preload on render
	React.useEffect(() => {
		if (props.preload === 'render') {
			preloadWindow()
		}
	}, [props.preload, preloadWindow])

	// Preload on viewport intersection
	React.useEffect(() => {
		if (props.preload !== 'viewport' || !eltRef.current || isLoaded()) return

		const observer = new IntersectionObserver(
			(entries) => {
				entries.forEach((entry) => {
					if (entry.isIntersecting) {
						preloadWindow()
					}
				})
			},
			{ threshold: 0.1 },
		)

		observer.observe(eltRef.current)

		return () => {
			observer.disconnect()
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps -- isLoaded reads the store, so it is not a dep
	}, [props.preload, preloadWindow])

	const handleMouseEnter = () => {
		if (props.preload === 'intent' && !isLoaded()) {
			intentTimeout.current = setTimeout(() => preloadWindow(), props.intentDelay ?? 150)
		}
	}

	const handleMouseLeave = () => {
		if (intentTimeout.current) {
			clearTimeout(intentTimeout.current)
			intentTimeout.current = null
		}
	}

	const handleClick = () => {
		openWindow(eltRef.current)
	}

	const childProps = {
		...otherEltProps,
		ref: eltRef,
		onClick: handleClick,
		onMouseEnter: handleMouseEnter,
		onMouseLeave: handleMouseLeave,
	} as any

	return <props.render {...childProps} />
}
