import { createFileRoute } from '@tanstack/react-router'

import OauthConsentPage from '@/components/oauth-consent-page'
import * as OauthClient from '@/systems/oauth.client'

export const Route = createFileRoute('/_app/oauth/authorize')({
	validateSearch: OauthClient.parseAuthorizeSearch,
	loaderDeps: ({ search }) => ({ search }),
	loader: ({ deps }) => OauthClient.loadRequest(deps.search),
	component: RouteComponent,
})

function RouteComponent() {
	const search = Route.useSearch()
	const request = Route.useLoaderData()
	return <OauthConsentPage params={search} request={request} />
}
