import { createFileRoute, useNavigate } from '@tanstack/react-router'
import React from 'react'

import HistoryPage from '@/components/history-page'
import { useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager'
import * as HistoryFrame from '@/frames/history.frame'
import * as Zus from '@/lib/zustand'
import * as APP_Msgs from '@/messages/app.messages'
import * as HistoryMsgs from '@/messages/history.messages'
import * as HQ from '@/models/history.models'
import { tr } from '@/systems/messages.client'
import * as SettingsClient from '@/systems/settings.client'

// The whole query lives in the url's search params: running a query navigates, and loading a saved or
// recent one is nothing but a navigation. The frame holds only the in-progress draft, and follows the url
// (see HistoryFrame.Actions.followExecuted). `sel` rides alongside the query without being part of it
// (see HQ.SearchExtras).
export const Route = createFileRoute('/_app/history')({
	component: RouteComponent,
	validateSearch: (search): HQ.Search => HQ.parseSearch(search),
	// runs on the validated search, defaults filled in, just before it is written to the url
	search: { middlewares: [({ search, next }) => HQ.compactSearch(next(search)) as HQ.Search] },
	head: () => ({
		meta: [{ title: tr.text(APP_Msgs.pageTitle(tr.text(HistoryMsgs.pageTitle()))) }],
	}),
})

// A bare visit lands scoped to the default server and on the DEFAULT quick filter, since a cross-server
// search over every event kind is rarely the question and the whole history is the expensive one. Only a
// bare visit: a shared link, a saved query, or a search the user has already narrowed all carry their own
// scope (or deliberately none), and are left alone. Returns true while the redirect is pending, so the page does not
// start the unscoped query it is about to replace.
function useBareVisitDefaults(search: HQ.Search): boolean {
	const navigate = useNavigate()
	const defaultServer = Zus.useStore(SettingsClient.PublicSettingsStore, (s) => s?.servers.find((server) => server.defaultServer)?.id)
	const bare = search.servers === undefined && JSON.stringify(search) === JSON.stringify(HQ.DEFAULT_QUERY)
	React.useEffect(() => {
		if (!bare || !defaultServer) return
		void navigate({ to: '/history', search: { ...HQ.DEFAULT_QUERY, servers: [defaultServer] }, replace: true })
	}, [bare, defaultServer, navigate])
	return bare && !!defaultServer
}

function RouteComponent() {
	const search = Route.useSearch()
	const navigate = useNavigate()
	const redirecting = useBareVisitDefaults(search)
	// the page loads further results in place, so a url's cursor only means something to a text request
	const { query: rest, sel } = HQ.splitSearch(search)
	// Keyed by its json so a selection change leaves the query's identity, and so the frame's draft and the
	// results, alone. Re-serialized because the router hands back null-prototype objects, which the frame's
	// deep-equal over queries chokes on.
	const queryJson = JSON.stringify(rest)
	const query = React.useMemo(() => JSON.parse(queryJson) as HQ.Query, [queryJson])
	// the frame is seeded from the url it opened on, and follows the url from there
	const [input] = React.useState(() => ({ initial: query }))
	const frameKey = useFrameLifecycle(HistoryFrame.frame, { input })
	useFrameTeardownOnUnmount(frameKey)
	React.useLayoutEffect(() => HistoryFrame.Actions.followExecuted({ history: frameKey }, query), [frameKey, query])
	if (redirecting) return null
	return (
		<HistoryPage
			stores={{ history: frameKey }}
			executed={query}
			selection={sel}
			onRun={(query) => void navigate({ to: '/history', search: query })}
			onSelect={(sel) => void navigate({ to: '/history', search: { ...query, sel }, replace: true, resetScroll: false })}
		/>
	)
}
