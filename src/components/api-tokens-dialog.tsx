import * as Icons from 'lucide-react'
import React from 'react'

import * as AR from '@/app-routes'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toast } from '@/lib/toast'
import * as AT_Msgs from '@/messages/api-tokens.messages'
import type * as AT from '@/models/api-tokens.models'
import * as DS from '@/models/docs-site.models'
import * as EXP from '@/models/procedure-exposure.models'
import * as ApiTokensClient from '@/systems/api-tokens.client'
import * as Clipboard from '@/systems/clipboard.client'
import * as ConfigClient from '@/systems/config.client'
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
					<ul className="divide-y rounded-md border" aria-label={tr.text(AT_Msgs.tokenList())}>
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

				<ConnectSection />
			</div>

			<DialogFooter>
				<Button variant="outline" onClick={props.onClose}>
					{tr.text(AT_Msgs.done())}
				</Button>
			</DialogFooter>
		</>
	)
}

function endpointUrls() {
	const origin = window.location.origin
	return {
		mcp: origin + AR.link('/mcp'),
		mcpTools: origin + AR.link('/mcp/tools.json'),
		rest: origin + EXP.REST_PREFIX,
		openApi: origin + EXP.OPENAPI_PATH,
	}
}

function ConnectSection() {
	const docsUrl = ConfigClient.useDocsUrl()
	const urls = endpointUrls()
	const guidePage = DS.PAGES.find((p) => p.file === 'docs/guide/connecting/mcp_and_rest.md')!
	return (
		<section className="space-y-2" aria-labelledby="api-tokens-connect-heading">
			<h3 id="api-tokens-connect-heading" className="font-medium">
				{tr.text(AT_Msgs.connectHeading())}
			</h3>
			<p className="text-muted-foreground">{tr.text(AT_Msgs.connectBlurb())}</p>
			<CopyableValue label={tr.text(AT_Msgs.mcpUrl())} value={urls.mcp} />
			<CopyableValue label={tr.text(AT_Msgs.restUrl())} value={urls.rest} />
			<div className="flex flex-wrap gap-x-4 gap-y-1">
				<ExternalLink href={urls.mcpTools}>{tr.text(AT_Msgs.mcpTools())}</ExternalLink>
				<ExternalLink href={urls.openApi}>{tr.text(AT_Msgs.openApi())}</ExternalLink>
				{docsUrl && <ExternalLink href={`${docsUrl}${guidePage.slug}/`}>{tr.text(AT_Msgs.guide())}</ExternalLink>}
			</div>
		</section>
	)
}

function ExternalLink(props: { href: string; children: React.ReactNode }) {
	return (
		<a
			href={props.href}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-flex items-center gap-1 underline underline-offset-2"
		>
			{props.children}
			<Icons.ExternalLink className="h-3 w-3" />
		</a>
	)
}

function CopyableValue(props: { label: string; value: string; multiline?: boolean }) {
	return (
		<div className="space-y-1">
			<div className="text-xs text-muted-foreground">{props.label}</div>
			<div className="flex items-start gap-1">
				<code
					className={
						props.multiline
							? 'min-w-0 flex-1 overflow-x-auto whitespace-pre rounded-md border bg-muted p-2 text-xs ltr-isolate'
							: 'min-w-0 flex-1 break-all rounded-md border bg-muted p-2 text-xs ltr-isolate'
					}
				>
					{props.value}
				</code>
				<Button
					variant="ghost"
					size="sm"
					className="h-8 w-8 shrink-0 p-0"
					onClick={() => void Clipboard.copy(props.value, props.label)}
					aria-label={tr.text(AT_Msgs.copyNamed(props.label))}
				>
					<Icons.Copy className="h-4 w-4" />
				</Button>
			</div>
		</div>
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

function claudeCodeCommand(mcpUrl: string, token: string) {
	return `claude mcp add --transport http slm ${mcpUrl} --header "Authorization: Bearer ${token}"`
}

function mcpJsonConfig(mcpUrl: string, token: string) {
	const config = { mcpServers: { slm: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }
	return JSON.stringify(config, null, 2)
}

function CreatedToken(props: { token: string; onDone: () => void }) {
	const urls = endpointUrls()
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
			<CopyableValue label={tr.text(AT_Msgs.claudeCodeCommand())} value={claudeCodeCommand(urls.mcp, props.token)} />
			<CopyableValue label={tr.text(AT_Msgs.mcpJsonConfig())} value={mcpJsonConfig(urls.mcp, props.token)} multiline />
			<DialogFooter>
				<Button submitChord="manual" variant="primary" onClick={props.onDone}>
					{tr.text(AT_Msgs.done())}
				</Button>
			</DialogFooter>
		</>
	)
}
