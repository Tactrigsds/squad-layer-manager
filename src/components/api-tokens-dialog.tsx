import * as Icons from 'lucide-react'
import React from 'react'

import * as AR from '@/app-routes'
import GrantPicker, { GrantLayout } from '@/components/grant-picker'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import * as DialogFrame from '@/frames/api-access-dialog.frame'
import { useFrameLifecycle, useFrameTeardownOnUnmount } from '@/frames/frame-manager'
import * as GrantPickerFrame from '@/frames/grant-picker.frame'
import * as RSel from '@/lib/reselect'
import { toast } from '@/lib/toast'
import * as Zus from '@/lib/zustand'
import * as AT_Msgs from '@/messages/api-tokens.messages'
import * as AT from '@/models/api-tokens.models'
import * as DS from '@/models/docs-site.models'
import * as EXP from '@/models/procedure-exposure.models'
import * as ApiTokensClient from '@/systems/api-tokens.client'
import * as Clipboard from '@/systems/clipboard.client'
import * as ConfigClient from '@/systems/config.client'
import { tr } from '@/systems/messages.client'

// `startCreating` opens it on a new token for the REST API, for callers that need one
export default function ApiTokensDialog(props: {
	children?: React.ReactNode
	open?: boolean
	onOpenChange?: (newState: boolean) => void
	startCreating?: boolean
}) {
	return (
		<Dialog modal open={props.open} onOpenChange={props.onOpenChange}>
			{props.children && <DialogTrigger asChild>{props.children}</DialogTrigger>}
			{/* the access view marks itself data-wide-view, which widens the dialog for its permissions column */}
			<DialogContent className="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-lg lg:has-[[data-wide-view]]:max-w-5xl">
				{/* DialogContent unmounts on close, so a created token is never shown again after the dialog closes */}
				<ApiTokensDialogBody onClose={() => props.onOpenChange?.(false)} startCreating={props.startCreating ?? false} />
			</DialogContent>
		</Dialog>
	)
}

function ApiTokensDialogBody(props: { onClose: () => void; startCreating: boolean }) {
	const input = React.useMemo(
		() => DialogFrame.createInput(props.startCreating ? { tab: 'rest', creating: true } : {}),
		[props.startCreating],
	)
	const apiAccessDialog = useFrameLifecycle(DialogFrame.frame, { input })
	useFrameTeardownOnUnmount(apiAccessDialog)
	const stores = React.useMemo(() => ({ apiAccessDialog }), [apiAccessDialog])
	const view = Zus.useStore(apiAccessDialog, DialogFrame.Sel.view)
	switch (view.kind) {
		case 'main':
			return <MainView stores={stores} onClose={props.onClose} />
		case 'create':
			return <AccessView stores={stores} target={null} />
		case 'edit':
			return <AccessView key={view.target.id} stores={stores} target={view.target} />
		case 'created':
			return <CreatedView stores={stores} token={view.token} />
	}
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

function MainView(props: { stores: DialogFrame.KeyProp; onClose: () => void }) {
	const tab = Zus.useStore(props.stores.apiAccessDialog, DialogFrame.Sel.tab)
	const docsUrl = ConfigClient.useDocsUrl()
	const urls = endpointUrls()
	const guidePage = DS.PAGES.find((p) => p.file === 'docs/guide/connecting/mcp_and_rest.md')!
	return (
		<>
			<DialogHeader>
				<DialogTitle>{tr.text(AT_Msgs.dialogTitle())}</DialogTitle>
				<DialogDescription>{tr.text(AT_Msgs.dialogBlurb())}</DialogDescription>
			</DialogHeader>

			<div className="min-h-0 flex-1 space-y-5 overflow-y-auto text-sm">
				<Tabs value={tab} onValueChange={(value) => DialogFrame.Actions.setTab(props.stores, value as DialogFrame.Tab)}>
					<TabsList>
						<TabsTrigger value="mcp">{tr.text(AT_Msgs.tabMcp())}</TabsTrigger>
						<TabsTrigger value="rest">{tr.text(AT_Msgs.tabRest())}</TabsTrigger>
					</TabsList>
					<TabsContent value="mcp" className="space-y-3 pt-3">
						<CopyableValue label={tr.text(AT_Msgs.mcpUrl())} value={urls.mcp} />
						<p className="text-muted-foreground">{tr.text(AT_Msgs.mcpOauthBlurb())}</p>
						<CopyableValue label={tr.text(AT_Msgs.claudeCode())} value={claudeCodeCommand(urls.mcp)} />
						<p className="text-muted-foreground">
							{tr.text(AT_Msgs.noOauth())}{' '}
							<Button variant="link" className="h-auto p-0" onClick={() => DialogFrame.Actions.openCreate(props.stores)}>
								{tr.text(AT_Msgs.createTokenLink())}
							</Button>
						</p>
					</TabsContent>
					<TabsContent value="rest" className="space-y-3 pt-3">
						<CopyableValue label={tr.text(AT_Msgs.restUrl())} value={urls.rest} />
						<p className="text-muted-foreground">{tr.text(AT_Msgs.restBlurb())}</p>
						<Button variant="primary" onClick={() => DialogFrame.Actions.openCreate(props.stores)}>
							{tr.text(AT_Msgs.createTokenButton())}
						</Button>
					</TabsContent>
				</Tabs>

				<ClientList stores={props.stores} />
			</div>

			<DialogFooter className="flex-wrap items-center gap-2 sm:justify-between">
				<nav className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
					<ExternalLink href={urls.mcpTools}>{tr.text(AT_Msgs.mcpTools())}</ExternalLink>
					<ExternalLink href={urls.openApi}>{tr.text(AT_Msgs.openApi())}</ExternalLink>
					{docsUrl && <ExternalLink href={`${docsUrl}${guidePage.slug}/`}>{tr.text(AT_Msgs.guide())}</ExternalLink>}
				</nav>
				<Button variant="outline" onClick={props.onClose}>
					{tr.text(AT_Msgs.done())}
				</Button>
			</DialogFooter>
		</>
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

function CopyableValue(props: { label: string; value: string; multiline?: boolean; testId?: string }) {
	return (
		<div className="space-y-1">
			<div className="text-xs text-muted-foreground">{props.label}</div>
			<div className="flex items-start gap-1">
				<code
					data-test-id={props.testId}
					className={
						props.multiline
							? 'min-w-0 flex-1 whitespace-pre-wrap break-all rounded-md border bg-muted p-2 text-xs ltr-isolate'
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

type ClientRow = DialogFrame.EditTarget & { detail: string | null; createdAt: number; lastUsedAt: number | null }

function ClientList(props: { stores: DialogFrame.KeyProp }) {
	const query = ApiTokensClient.useMyTokens()
	const rows = Sel.clientRows(query.data)
	return (
		<section className="space-y-2" aria-labelledby="api-access-clients-heading">
			<h3 id="api-access-clients-heading" className="font-medium">
				{tr.text(AT_Msgs.clientsHeading())}
			</h3>
			{rows.length === 0 ? (
				<p className="text-muted-foreground">{tr.text(AT_Msgs.noClients())}</p>
			) : (
				<ul className="divide-y rounded-md border" aria-label={tr.text(AT_Msgs.clientsHeading())}>
					{rows.map((row) => (
						<ClientItem key={`${row.kind}:${row.id}`} stores={props.stores} row={row} />
					))}
				</ul>
			)}
		</section>
	)
}

function ClientItem(props: { stores: DialogFrame.KeyProp; row: ClientRow }) {
	const { row } = props
	const revokeToken = ApiTokensClient.useRevokeTokenMutation()
	const revokeApp = ApiTokensClient.useRevokeGrantMutation()
	const [confirming, setConfirming] = React.useState(false)
	const pending = revokeToken.isPending || revokeApp.isPending

	const revoke = async () => {
		if (!confirming) {
			setConfirming(true)
			return
		}
		try {
			if (row.kind === 'token') {
				await revokeToken.mutateAsync({ id: row.id })
				toast(...tr.toast(AT_Msgs.revokedToast()))
			} else {
				await revokeApp.mutateAsync({ id: row.id })
				toast(...tr.toast(AT_Msgs.grantRevokedToast()))
			}
		} catch (err) {
			console.error('Error revoking an API client:', err)
			toast.error(...tr.toast(row.kind === 'token' ? AT_Msgs.revokeFailed() : AT_Msgs.grantRevokeFailed()))
		}
	}

	return (
		<li className="flex flex-wrap items-center gap-x-3 gap-y-1 p-2" data-client-kind={row.kind} data-client-id={row.id}>
			<div className="min-w-0 flex-1">
				<div className="flex flex-wrap items-baseline gap-x-2">
					<span className="truncate font-medium">{row.name}</span>
					<span className="text-xs text-muted-foreground">
						{row.detail === null ? tr.text(AT_Msgs.kindApp()) : tr.text(AT_Msgs.kindToken(row.detail))}
					</span>
				</div>
				<div className="text-xs text-muted-foreground">
					{grantSummary(row.grant)}
					{' · '}
					{row.lastUsedAt === null
						? tr.text(AT_Msgs.neverUsed())
						: tr.text(AT_Msgs.lastUsed(new Date(row.lastUsedAt).toLocaleString()))}
				</div>
			</div>
			<Button variant="outline" size="sm" onClick={() => DialogFrame.Actions.openEdit(props.stores, row)}>
				{tr.text(AT_Msgs.editAccess())}
			</Button>
			<Button
				variant={confirming ? 'destructive' : 'outline'}
				size="sm"
				onClick={revoke}
				onBlur={() => setConfirming(false)}
				disabled={pending}
			>
				{tr.text(confirming ? AT_Msgs.confirmRevoke() : AT_Msgs.revoke())}
			</Button>
		</li>
	)
}

function grantSummary(grant: AT.Grant) {
	if (AT.isFullGrant(grant)) return tr.text(AT_Msgs.presetFull())
	if (grant.readOnly && grant.permissions === null && grant.serverIds === null) return tr.text(AT_Msgs.presetRead())
	return tr.text(AT_Msgs.grantSummaryCustom(grant))
}

// target null creates a token; otherwise edits the target's access
function AccessView(props: { stores: DialogFrame.KeyProp; target: DialogFrame.EditTarget | null }) {
	const pickerInput = React.useMemo(() => GrantPickerFrame.createInput(props.target?.grant), [props.target])
	const grantPicker = useFrameLifecycle(GrantPickerFrame.frame, { input: pickerInput })
	useFrameTeardownOnUnmount(grantPicker)
	const stores = React.useMemo(() => ({ ...props.stores, grantPicker }), [props.stores, grantPicker])
	const grantValid = Zus.useStore(grantPicker, GrantPickerFrame.Sel.isValid)
	const pending = Zus.useStore(props.stores.apiAccessDialog, DialogFrame.Sel.pending)
	const tooMany = Zus.useStore(props.stores.apiAccessDialog, DialogFrame.Sel.tooManyTokens)
	const inputRef = React.useRef<HTMLInputElement>(null)
	const [hasName, setHasName] = React.useState(false)
	const target = props.target

	const submit = async () => {
		try {
			if (target) await DialogFrame.Actions.saveAccess(stores, target)
			else await DialogFrame.Actions.create(stores, inputRef.current?.value.trim() ?? '')
		} catch (err) {
			console.error('Error saving API access:', err)
			toast.error(...tr.toast(target ? AT_Msgs.saveFailed() : AT_Msgs.createFailed()))
		}
	}

	return (
		<div data-wide-view="" className="flex min-h-0 flex-1 flex-col gap-4">
			<DialogHeader className="flex-row items-center gap-2 space-y-0">
				<Button
					variant="outline"
					size="sm"
					className="h-8 w-8 p-0"
					aria-label={tr.text(AT_Msgs.back())}
					onClick={() => DialogFrame.Actions.backToMain(props.stores)}
				>
					<Icons.ChevronLeft className="h-4 w-4" />
				</Button>
				<DialogTitle>{target ? tr.text(AT_Msgs.editAccessTitle(target.name)) : tr.text(AT_Msgs.newTokenTitle())}</DialogTitle>
				<DialogDescription className="sr-only">{tr.text(AT_Msgs.dialogBlurb())}</DialogDescription>
			</DialogHeader>
			<GrantLayout
				stores={stores}
				className="min-h-0 flex-1 overflow-y-auto text-sm"
				form={
					<>
						{!target && (
							<div className="space-y-2">
								<Label htmlFor="api-token-name">{tr.text(AT_Msgs.nameLabel())}</Label>
								<Input
									id="api-token-name"
									ref={inputRef}
									autoComplete="off"
									maxLength={64}
									placeholder={tr.text(AT_Msgs.namePlaceholder())}
									onInput={(e) => setHasName(e.currentTarget.value.trim() !== '')}
									onKeyDown={(e) => {
										if (e.key !== 'Enter') return
										e.preventDefault()
										void submit()
									}}
									disabled={pending}
								/>
							</div>
						)}
						<GrantPicker stores={stores} />
						<div className="flex flex-wrap gap-2">
							<Button variant="outline" onClick={() => DialogFrame.Actions.backToMain(props.stores)}>
								{tr.text(AT_Msgs.cancel())}
							</Button>
							<Button
								submitChord="manual"
								variant="primary"
								onClick={submit}
								disabled={(!target && !hasName) || !grantValid || pending}
							>
								{pending && <Icons.Loader2 className="me-2 h-4 w-4 animate-spin" />}
								{tr.text(target ? AT_Msgs.save() : AT_Msgs.create())}
							</Button>
						</div>
						{tooMany !== null && <p className="text-destructive">{tr.text(AT_Msgs.tooMany(tooMany))}</p>}
					</>
				}
			/>
		</div>
	)
}

// without a token, the client signs in over OAuth
function claudeCodeCommand(mcpUrl: string, token?: string) {
	const command = `claude mcp add --transport http slm ${mcpUrl}`
	return token ? `${command} --header "Authorization: Bearer ${token}"` : command
}

function mcpJsonConfig(mcpUrl: string, token: string) {
	const config = { mcpServers: { slm: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }
	return JSON.stringify(config, null, 2)
}

function curlExample(restUrl: string, token: string) {
	return `curl ${restUrl}/me \\\n  -H "Authorization: Bearer ${token}"`
}

function CreatedView(props: { stores: DialogFrame.KeyProp; token: string }) {
	const tab = Zus.useStore(props.stores.apiAccessDialog, DialogFrame.Sel.tab)
	const urls = endpointUrls()
	return (
		<>
			<DialogHeader>
				<DialogTitle>{tr.text(AT_Msgs.createdTitle())}</DialogTitle>
				<DialogDescription>{tr.text(AT_Msgs.createdWarning())}</DialogDescription>
			</DialogHeader>
			<div className="min-h-0 flex-1 space-y-4 overflow-y-auto text-sm">
				<CopyableValue label={tr.text(AT_Msgs.tokenLabel())} value={props.token} testId="created-api-token" />
				{tab === 'mcp' ? (
					<>
						<CopyableValue label={tr.text(AT_Msgs.claudeCodeCommand())} value={claudeCodeCommand(urls.mcp, props.token)} />
						<CopyableValue label={tr.text(AT_Msgs.mcpJsonConfig())} value={mcpJsonConfig(urls.mcp, props.token)} multiline />
					</>
				) : (
					<CopyableValue label={tr.text(AT_Msgs.exampleRequest())} value={curlExample(urls.rest, props.token)} multiline />
				)}
			</div>
			<DialogFooter>
				<Button submitChord="manual" variant="primary" onClick={() => DialogFrame.Actions.backToMain(props.stores)}>
					{tr.text(AT_Msgs.done())}
				</Button>
			</DialogFooter>
		</>
	)
}

namespace Sel {
	const EMPTY: ClientRow[] = []

	// tokens and OAuth apps in one list, most recently used first
	export const clientRows = RSel.createSelector(
		[(data: Awaited<ReturnType<typeof ApiTokensClient.useMyTokens>>['data']) => data],
		(data): ClientRow[] => {
			if (data?.code !== 'ok') return EMPTY
			const rows: ClientRow[] = [
				...data.tokens.map((t) => ({
					kind: 'token' as const,
					id: t.id,
					name: t.name,
					detail: t.displayPrefix,
					grant: t.grant,
					createdAt: t.createdAt,
					lastUsedAt: t.lastUsedAt,
				})),
				...data.grants.map((g) => ({
					kind: 'app' as const,
					id: g.id,
					name: g.clientName,
					detail: null,
					grant: g.grant,
					createdAt: g.createdAt,
					lastUsedAt: g.lastUsedAt,
				})),
			]
			return rows.sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt))
		},
	)
}
