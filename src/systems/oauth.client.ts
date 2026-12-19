// The OAuth consent page's side of oauth.server.ts: the authorization request it reads from its url, and the answer
// it sends back, after which the browser leaves for the client's redirect.

import * as GrantPickerFrame from '@/frames/grant-picker.frame'
import * as Zus from '@/lib/zustand'
import type * as AT from '@/models/api-tokens.models'
import * as RPC from '@/orpc.client'
import type { AuthorizeParams } from '@/systems/oauth.server'

export type { AuthorizeParams }

const PARAM_KEYS = [
	'response_type',
	'client_id',
	'redirect_uri',
	'code_challenge',
	'code_challenge_method',
	'state',
	'scope',
	'resource',
] as const satisfies readonly (keyof AuthorizeParams)[]

export function parseAuthorizeSearch(search: Record<string, unknown>): AuthorizeParams {
	const out: AuthorizeParams = {}
	for (const key of PARAM_KEYS) {
		const value = search[key]
		if (typeof value === 'string') out[key] = value
		// TanStack's search parser turns a numeric-looking value into a number
		else if (typeof value === 'number') out[key] = String(value)
	}
	return out
}

export type LoadedRequest =
	| { code: 'ok'; clientName: string; redirectOrigin: string; requested: AT.Grant }
	| { code: 'err:invalid-client' | 'err:invalid-redirect-uri' }
	| { code: 'redirecting' }

// A request the server answers with a redirect is sent there at once, as RFC 6749 asks of a request with an error the
// client can be told about.
export async function loadRequest(params: AuthorizeParams): Promise<LoadedRequest> {
	const res = await RPC.orpc.oauth.describeRequest.call(params)
	if (res.code === 'err:redirect') {
		window.location.replace(res.redirectUrl)
		return { code: 'redirecting' }
	}
	return res
}

export namespace Actions {
	export async function approve(params: AuthorizeParams, stores: GrantPickerFrame.KeyProp) {
		if (!Zus.getState(stores.grantPicker, GrantPickerFrame.Sel.isValid)) return
		const grant = Zus.getState(stores.grantPicker, GrantPickerFrame.Sel.grant)
		follow(await RPC.orpc.oauth.approve.call({ params, grant }))
	}

	export async function deny(params: AuthorizeParams) {
		follow(await RPC.orpc.oauth.deny.call({ params }))
	}

	function follow(res: { code: string; redirectUrl?: string }) {
		if (res.redirectUrl) window.location.assign(res.redirectUrl)
	}
}
