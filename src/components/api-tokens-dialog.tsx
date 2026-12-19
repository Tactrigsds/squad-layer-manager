import * as Icons from 'lucide-react'
import React from 'react'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toast } from '@/lib/toast'
import * as AT_Msgs from '@/messages/api-tokens.messages'
import type * as AT from '@/models/api-tokens.models'
import * as ApiTokensClient from '@/systems/api-tokens.client'
import { tr } from '@/systems/messages.client'

export default function ApiTokensDialog(props: { children?: React.ReactNode; open?: boolean; onOpenChange?: (newState: boolean) => void }) {
	return (
		<Dialog modal open={props.open} onOpenChange={props.onOpenChange}>
			{props.children && <DialogTrigger asChild>{props.children}</DialogTrigger>}
			<DialogContent className="sm:max-w-lg">
				{/* DialogContent unmounts on close, so a created token is never shown again after the dialog closes */}
				<ApiTokensDialogBody onClose={() => props.onOpenChange?.(false)} />
			</DialogContent>
		</Dialog>
	)
}

function ApiTokensDialogBody(props: { onClose: () => void }) {
	const [createdToken, setCreatedToken] = React.useState<string | null>(null)
	if (createdToken !== null) return <CreatedToken token={createdToken} onDone={() => setCreatedToken(null)} />
	return <TokenManager onClose={props.onClose} onCreated={setCreatedToken} />
}

function TokenManager(props: { onClose: () => void; onCreated: (token: string) => void }) {
	const tokensQuery = ApiTokensClient.useMyTokens()
	const createMutation = ApiTokensClient.useCreateTokenMutation()
	const inputRef = React.useRef<HTMLInputElement>(null)
	const [hasInput, setHasInput] = React.useState(false)

	const tokens = tokensQuery.data?.code === 'ok' ? tokensQuery.data.tokens : []
	const result = createMutation.data

	const create = async () => {
		const name = inputRef.current?.value.trim()
		if (!name) return
		const res = await createMutation.mutateAsync({ name })
		if (res.code === 'ok') props.onCreated(res.token)
	}

	return (
		<>
			<DialogHeader>
				<DialogTitle>{tr.text(AT_Msgs.dialogTitle())}</DialogTitle>
				<DialogDescription>{tr.text(AT_Msgs.dialogBlurb())}</DialogDescription>
			</DialogHeader>

			<div className="space-y-4 text-sm">
				{tokens.length === 0 ? (
					<p className="text-muted-foreground">{tr.text(AT_Msgs.noTokens())}</p>
				) : (
					<ul className="divide-y rounded-md border" aria-label={tr.text(AT_Msgs.dialogTitle())}>
						{tokens.map((item) => (
							<TokenRow key={item.id} item={item} />
						))}
					</ul>
				)}

				<div className="space-y-2">
					<Label htmlFor="api-token-name">{tr.text(AT_Msgs.nameLabel())}</Label>
					<div className="flex flex-wrap gap-2">
						<Input
							id="api-token-name"
							ref={inputRef}
							className="min-w-0 flex-1"
							autoComplete="off"
							maxLength={64}
							placeholder={tr.text(AT_Msgs.namePlaceholder())}
							onInput={(e) => setHasInput(e.currentTarget.value.trim() !== '')}
							onKeyDown={(e) => {
								if (e.key !== 'Enter') return
								e.preventDefault()
								void create()
							}}
							disabled={createMutation.isPending}
						/>
						<Button submitChord="manual" variant="primary" onClick={create} disabled={!hasInput || createMutation.isPending}>
							{createMutation.isPending && <Icons.Loader2 className="me-2 h-4 w-4 animate-spin" />}
							{tr.text(AT_Msgs.create())}
						</Button>
					</div>
					{result?.code === 'err:too-many-tokens' && <p className="text-destructive">{tr.text(AT_Msgs.tooMany(result.max))}</p>}
				</div>
			</div>

			<DialogFooter>
				<Button variant="outline" onClick={props.onClose}>
					{tr.text(AT_Msgs.done())}
				</Button>
			</DialogFooter>
		</>
	)
}

function TokenRow(props: { item: AT.TokenListItem }) {
	const { item } = props
	const revokeMutation = ApiTokensClient.useRevokeTokenMutation()
	const [confirming, setConfirming] = React.useState(false)

	const revoke = async () => {
		if (!confirming) {
			setConfirming(true)
			return
		}
		try {
			await revokeMutation.mutateAsync({ id: item.id })
			toast(...tr.toast(AT_Msgs.revokedToast()))
		} catch (err) {
			console.error('Error revoking access token:', err)
			toast.error(...tr.toast(AT_Msgs.revokeFailed()))
		}
	}

	return (
		<li className="flex flex-wrap items-center gap-x-4 gap-y-1 p-2" data-token-id={item.id}>
			<div className="min-w-0 flex-1">
				<div className="truncate font-medium">{item.name}</div>
				<code className="text-xs text-muted-foreground">{item.displayPrefix}…</code>
				<div className="text-xs text-muted-foreground">
					{tr.text(AT_Msgs.created(new Date(item.createdAt).toLocaleString()))}
					{' · '}
					{item.lastUsedAt === null
						? tr.text(AT_Msgs.neverUsed())
						: tr.text(AT_Msgs.lastUsed(new Date(item.lastUsedAt).toLocaleString()))}
				</div>
			</div>
			<Button
				variant={confirming ? 'destructive' : 'outline'}
				size="sm"
				onClick={revoke}
				onBlur={() => setConfirming(false)}
				disabled={revokeMutation.isPending}
			>
				{tr.text(confirming ? AT_Msgs.confirmRevoke() : AT_Msgs.revoke())}
			</Button>
		</li>
	)
}

function CreatedToken(props: { token: string; onDone: () => void }) {
	const copy = async () => {
		await navigator.clipboard.writeText(props.token)
		toast(...tr.toast(AT_Msgs.copiedToast()))
	}
	return (
		<>
			<DialogHeader>
				<DialogTitle>{tr.text(AT_Msgs.dialogTitle())}</DialogTitle>
				<DialogDescription>{tr.text(AT_Msgs.createdBlurb())}</DialogDescription>
			</DialogHeader>
			<h3 className="font-medium text-sm">{tr.text(AT_Msgs.createdHeading())}</h3>
			<div className="flex flex-wrap items-center gap-2">
				<code className="min-w-0 flex-1 break-all rounded-md border bg-muted p-2 text-xs" data-test-id="created-api-token">
					{props.token}
				</code>
				<Button variant="outline" onClick={copy}>
					<Icons.Copy className="me-2 h-4 w-4" />
					{tr.text(AT_Msgs.copy())}
				</Button>
			</div>
			<DialogFooter>
				<Button submitChord="manual" variant="primary" onClick={props.onDone}>
					{tr.text(AT_Msgs.done())}
				</Button>
			</DialogFooter>
		</>
	)
}
