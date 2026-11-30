import type * as TSR from '@tanstack/react-router'

import * as Zus from '@/lib/zustand'

/**
 * Which layout a phone gets. `desktop` widens the viewport meta on every page, so a phone renders the desktop layout
 * and pinches through it. `auto` follows the viewport on the server pages (below 640px the phone layout, above it the
 * desktop one), which are the only pages with a phone layout.
 *
 * In `auto`, every other page is desktop-only. A phone is first shown a portal in place of such a page, and once the
 * user continues past it the page is remembered in `seenPages` and opens as the desktop page from then on. Both
 * choices are remembered per device.
 */
export type SiteMode = 'auto' | 'desktop'

type State = {
	mode: SiteMode
	seenPages: ReadonlySet<string>
	// first path segment of the current location, or null on the server pages, which have a phone layout
	desktopOnlyPage: string | null
}

const MODE_STORAGE_KEY = 'site-mode:v1'
const SEEN_PAGES_STORAGE_KEY = 'desktop-only-seen:v1'
const DESKTOP_VIEWPORT_WIDTH = 1280

export let Store!: Zus.StoreApi<State>

function desktopOnlyPageOf(pathname: string): string | null {
	const segment = pathname.split('/')[1] ?? ''
	return segment === 'servers' ? null : segment
}

function wantsDesktopViewport(state: State) {
	if (state.mode === 'desktop') return true
	return state.desktopOnlyPage !== null && state.seenPages.has(state.desktopOnlyPage)
}

function applyViewport(desktop: boolean) {
	const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
	if (!meta) return
	const content = desktop
		? `width=${DESKTOP_VIEWPORT_WIDTH}, initial-scale=0.3, minimum-scale=0.25`
		: 'width=device-width, initial-scale=1.0, interactive-widget=resizes-content'
	if (meta.content !== content) meta.content = content
}

function readSeenPages(): Set<string> {
	try {
		const parsed: unknown = JSON.parse(localStorage.getItem(SEEN_PAGES_STORAGE_KEY) ?? '[]')
		return new Set(Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : [])
	} catch {
		return new Set()
	}
}

export function setup(router: TSR.AnyRouter) {
	Store = Zus.createStore<State>(() => ({
		mode: localStorage.getItem(MODE_STORAGE_KEY) === 'desktop' ? 'desktop' : 'auto',
		seenPages: readSeenPages(),
		desktopOnlyPage: desktopOnlyPageOf(window.location.pathname),
	}))
	applyViewport(wantsDesktopViewport(Store.getState()))
	Store.subscribe((state) => applyViewport(wantsDesktopViewport(state)))
	// before load, so the viewport is right by the time the new page renders
	router.subscribe('onBeforeLoad', (event) => {
		if (!event.pathChanged) return
		const desktopOnlyPage = desktopOnlyPageOf(event.toLocation.pathname)
		if (desktopOnlyPage !== Store.getState().desktopOnlyPage) Store.setState({ desktopOnlyPage })
	})
}

export namespace Sel {
	export const mode = (s: State) => s.mode
	export const onPhoneLayoutPage = (s: State) => s.desktopOnlyPage === null
	export const showDesktopOnlyPortal = (s: State) => s.mode === 'auto' && s.desktopOnlyPage !== null && !s.seenPages.has(s.desktopOnlyPage)
}

export namespace Actions {
	export function setMode(mode: SiteMode) {
		localStorage.setItem(MODE_STORAGE_KEY, mode)
		Store.setState({ mode })
	}

	export function continueToDesktopPage() {
		const { desktopOnlyPage, seenPages } = Store.getState()
		if (desktopOnlyPage === null || seenPages.has(desktopOnlyPage)) return
		const next = new Set(seenPages).add(desktopOnlyPage)
		localStorage.setItem(SEEN_PAGES_STORAGE_KEY, JSON.stringify([...next]))
		Store.setState({ seenPages: next })
	}
}

/** a touch device with a phone user agent, whichever layout it is showing */
export function isMobileDevice() {
	const hasTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0
	return hasTouch && /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent)
}
