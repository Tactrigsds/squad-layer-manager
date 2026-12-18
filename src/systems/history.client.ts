import { useMutation } from '@tanstack/react-query'
import * as TSR from '@tanstack/react-router'
import React from 'react'

import type * as RC from '@/components/feed/render-context'
import * as Selection from '@/components/feed/selection'
import * as TZ from '@/lib/time-zones'
import * as Zus from '@/lib/zustand'
import * as I18n from '@/messages/i18n'
import * as HQ from '@/models/history.models'
import * as Msgs from '@/models/messages.models'
import * as RPC from '@/orpc.client'
import * as RbacClient from '@/systems/rbac.client'
import * as SettingsClient from '@/systems/settings.client'

export type QueryPageInput = {
	query: HQ.Query
	cursor?: { time: number; serverEventId?: number; appEventId?: string }
	page?: number
	// events rows are rendered server-side, so the viewer's display settings ride along
	render?: RenderInput
	includeMatchBoundaries?: boolean
}

export type RenderInput = { displayTeamsNormalized: boolean; locale: string; viewerTimeZone: string }

/** HQ.zoneFor a query's `tz`, against the server zones this client was sent. */
export function useResultZone(tz: string | undefined): string {
	const servers = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.servers)
	return HQ.zoneFor(tz, { local: TZ.local, ofServer: (id) => servers?.find((server) => server.id === id)?.timeZone })
}

export function renderInput(displayTeamsNormalized: boolean): RenderInput {
	return { displayTeamsNormalized, locale: I18n.getAmbientLocale(), viewerTimeZone: TZ.local() }
}

/**
 * An absolute url to the history page showing `search`, for pasting outside the app. Serialized the way the router
 * serializes a search (it is given no serializer of its own), without asking the router: a draggable window renders
 * outside the router's context, and a link is built from there too.
 */
export function historyUrl(search: HQ.Search): string {
	return new URL(`/history${TSR.defaultStringifySearch(HQ.compactSearch(search))}`, window.location.origin).href
}

export type RowsLinkTarget = {
	query: HQ.Query
	// the ends to link to, where they differ from the selection's own
	ends?: RC.RowSelection
	caveat?: string
}

/**
 * A render ctx's `linkToRows`, for a feed that can name its rows as a history query, or none for a user who may not
 * open the history page. `target` is read when a link is asked for rather than closed over, so it may read anything
 * current without costing the feed a new ctx, which would rebuild its rows.
 *
 * The link is bounded in time at the selected rows (see HQ.boundToSelection), read off their drawn timestamps.
 */
export function useRowsLink(
	target: (selection: RC.RowSelection, rows: Element[], group: string | undefined) => RowsLinkTarget | undefined,
): RC.RenderCtx['linkToRows'] {
	const denied = RbacClient.useAccess('history.query') !== null
	const targetRef = React.useRef(target)
	targetRef.current = target
	const link = React.useCallback<NonNullable<RC.RenderCtx['linkToRows']>>((selection, rows, group) => {
		const res = targetRef.current(selection, rows, group)
		if (!res) return undefined
		const ends = res.ends ?? selection
		const span = Selection.timeSpanOf(rows)
		const query = span ? HQ.boundToSelection(res.query, span) : res.query
		return { url: historyUrl({ ...query, sel: [ends.anchor, ends.head] }), caveat: res.caveat }
	}, [])
	return denied ? undefined : link
}

export const queryPageBase = (input: QueryPageInput) =>
	RPC.orpc.history.query.queryOptions({
		input,
		staleTime: 30_000,
	})

/**
 * Why a results query has nothing to show, if anything.
 *
 * Both an error code the server returned and an error thrown on the way: a query that fails and renders
 * nothing at all reads as one that is still loading, forever.
 */
export function queryFailure(res: { code: string; message?: unknown } | undefined, error: unknown): string | undefined {
	if (error instanceof Error) return error.message
	// react-query hands back whatever was thrown, which need not be an Error and need not stringify usefully
	if (error) return typeof error === 'string' ? error : JSON.stringify(error)
	if (!res || res.code === 'ok') return undefined
	if (Msgs.isTString(res.message)) return I18n.ambient.text(res.message)
	return typeof res.message === 'string' ? `${res.code}: ${res.message}` : res.code
}

export const savedQueriesBase = () =>
	RPC.orpc.history.listSaved.queryOptions({
		input: undefined,
		staleTime: 30_000,
	})

// a needle shorter than the trigram index's three characters scans the players table, so it is not sent
export const MIN_PLAYER_NEEDLE = 3

export const playerSearchBase = (needle: string) =>
	RPC.orpc.history.searchPlayers.queryOptions({
		input: { needle },
		enabled: needle.trim().length >= MIN_PLAYER_NEEDLE,
		staleTime: 60_000,
	})

export const playerInfoBase = (playerId: string | undefined) =>
	RPC.orpc.history.playerInfo.queryOptions({
		input: { playerId: playerId ?? '' },
		enabled: !!playerId,
		staleTime: Infinity,
	})

// the whole (small) user table, filtered client-side: see history.server's listUsers
export const usersBase = () =>
	RPC.orpc.history.listUsers.queryOptions({
		input: undefined,
		staleTime: 5 * 60_000,
	})

export const playerLabelsBase = (playerIds: string[]) =>
	RPC.orpc.history.playerLabels.queryOptions({
		input: { playerIds },
		enabled: playerIds.length > 0,
		staleTime: Infinity,
	})

function invalidateSaved() {
	void RPC.queryClient.invalidateQueries({ queryKey: savedQueriesBase().queryKey })
}

export function useSaveQuery() {
	return useMutation(RPC.orpc.history.save.mutationOptions({ onSuccess: invalidateSaved }))
}

export function useDeleteSavedQuery() {
	return useMutation(RPC.orpc.history.deleteSaved.mutationOptions({ onSuccess: invalidateSaved }))
}

// -------- the builder rail's width --------
// same reasoning as recents: a per-browser convenience, and nothing else should inherit it

const RAIL_WIDTH_KEY = 'slm:history:railWidth'
export const RAIL_WIDTH = { min: 220, max: 560, default: 288 }

export function loadRailWidth(): number {
	try {
		// an unset key reads as null, and Number(null) is 0, which would clamp to the minimum rather than
		// falling back to the default
		const stored = localStorage.getItem(RAIL_WIDTH_KEY)
		const raw = stored === null ? Number.NaN : Number(stored)
		if (!Number.isFinite(raw)) return RAIL_WIDTH.default
		return Math.min(RAIL_WIDTH.max, Math.max(RAIL_WIDTH.min, raw))
	} catch {
		return RAIL_WIDTH.default
	}
}

export function saveRailWidth(width: number) {
	try {
		localStorage.setItem(RAIL_WIDTH_KEY, String(Math.round(width)))
	} catch {
		// a browser with storage denied still resizes, it just does not remember
	}
}

// -------- recents --------
// purely a convenience, so localStorage is the right home: per browser, survives nothing it shouldn't

const RECENTS_KEY = 'slm:history:recents:v2'
// written while an events query without a feed meant ALL, where it now means DEFAULT; read once, then replaced
const LEGACY_RECENTS_KEY = 'slm:history:recents'
const MAX_RECENTS = 20

export type Recent = { query: HQ.Query; at: number }

export function loadRecents(): Recent[] {
	try {
		const current = localStorage.getItem(RECENTS_KEY)
		const raw = current ?? localStorage.getItem(LEGACY_RECENTS_KEY)
		if (!raw) return []
		const parsed = JSON.parse(raw)
		if (!Array.isArray(parsed)) return []
		const recents: Recent[] = []
		for (const entry of parsed) {
			const stored = entry?.query
			const legacyAll = current === null && stored && (stored.type ?? 'events') === 'events' && stored.feed === undefined
			const query = HQ.QuerySchema.safeParse(HQ.withPrefixedAppEventTypes(legacyAll ? { ...stored, feed: 'ALL' } : stored))
			if (query.success && typeof entry.at === 'number') recents.push({ query: query.data, at: entry.at })
		}
		return recents
	} catch {
		return []
	}
}

export function pushRecent(query: HQ.Query) {
	const key = JSON.stringify(query)
	const rest = loadRecents().filter((r) => JSON.stringify(r.query) !== key)
	const next = [{ query, at: Date.now() }, ...rest].slice(0, MAX_RECENTS)
	try {
		localStorage.setItem(RECENTS_KEY, JSON.stringify(next))
		localStorage.removeItem(LEGACY_RECENTS_KEY)
	} catch {
		// storage full or unavailable: recents are a convenience, not state
	}
}
