import React from 'react'

import GrantPicker, { GrantLayout } from '@/components/grant-picker'
import { Button } from '@/components/ui/button'
import { useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager'
import * as GrantPickerFrame from '@/frames/grant-picker.frame'
import * as Zus from '@/lib/zustand'
import * as AT_Msgs from '@/messages/api-tokens.messages'
import type * as AT from '@/models/api-tokens.models'
import { tr } from '@/systems/messages.client'
import * as OauthClient from '@/systems/oauth.client'
import * as UsersClient from '@/systems/users.client'

export default function OauthConsentPage(props: { params: OauthClient.AuthorizeParams; request: OauthClient.LoadedRequest }) {
	const { request } = props
	return (
		<main className="mx-auto w-full max-w-lg space-y-4 lg:max-w-5xl overflow-y-auto p-4">
			<h1 className="text-xl font-semibold">{tr.text(AT_Msgs.consentTitle())}</h1>
			{request.code === 'ok' ? (
				<Consent
					params={props.params}
					clientName={request.clientName}
					redirectOrigin={request.redirectOrigin}
					requested={request.requested}
				/>
			) : request.code === 'redirecting' ? null : (
				<p role="alert" className="text-destructive">
					{tr.text(request.code === 'err:invalid-client' ? AT_Msgs.consentInvalidClient() : AT_Msgs.consentInvalidRedirect())}
				</p>
			)}
		</main>
	)
}

function Consent(props: { params: OauthClient.AuthorizeParams; clientName: string; redirectOrigin: string; requested: AT.Grant }) {
	const user = UsersClient.useLoggedInUser()
	const pickerInput = React.useMemo(() => GrantPickerFrame.createInput(props.requested), [props.requested])
	const grantPicker = useFrameLifecycle(GrantPickerFrame.frame, { input: pickerInput })
	useFrameTeardownOnUnmount(grantPicker)
	const stores = React.useMemo(() => ({ grantPicker }), [grantPicker])
	const valid = Zus.useStore(grantPicker, GrantPickerFrame.Sel.isValid)
	const [answering, setAnswering] = React.useState(false)

	const answer = async (allow: boolean) => {
		setAnswering(true)
		try {
			if (allow) await OauthClient.Actions.approve(props.params, stores)
			else await OauthClient.Actions.deny(props.params)
		} catch (err) {
			console.error('failed to answer an OAuth request', err)
			setAnswering(false)
		}
	}

	return (
		<GrantLayout
			stores={stores}
			className="text-sm"
			form={
				<>
					<p className="text-base">{tr.text(AT_Msgs.consentRequest(props.clientName, user?.displayName ?? ''))}</p>
					<p className="text-muted-foreground">{tr.text(AT_Msgs.consentBlurb())}</p>
					<GrantPicker stores={stores} />
					<p className="text-muted-foreground">{tr.text(AT_Msgs.consentRedirect(props.redirectOrigin))}</p>
					<div className="flex flex-wrap gap-2">
						<Button submitChord="manual" variant="primary" onClick={() => answer(true)} disabled={!valid || answering}>
							{tr.text(AT_Msgs.allow())}
						</Button>
						<Button variant="outline" onClick={() => answer(false)} disabled={answering}>
							{tr.text(AT_Msgs.deny())}
						</Button>
					</div>
				</>
			}
		/>
	)
}
