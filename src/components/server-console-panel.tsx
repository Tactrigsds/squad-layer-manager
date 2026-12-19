import * as Icons from 'lucide-react'
import React from 'react'

import { ServerConsoleTerminalHelp } from '@/components/server-console-terminal-help'
import { SubtreeFindBar } from '@/components/subtree-find-bar'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { useSubtreeFind } from '@/components/use-subtree-find'
import { WrapLinesToggle } from '@/components/wrap-lines-toggle'
import * as ConsoleFrame from '@/frames/server-console.frame'
import { assertNever } from '@/lib/type-guards'
import { useTailingScroll } from '@/lib/use-tailing-scroll'
import { cn } from '@/lib/utils'
import * as Zus from '@/lib/zustand'
import * as CHAT_Msgs from '@/messages/chat.messages'
import * as SC_Msgs from '@/messages/server-console.messages'
import type { ConsoleEvent } from '@/models/server-console.models'
import * as SC from '@/models/server-console.models'
import * as SM from '@/models/squad.models'
import { useZIndex, ZI_OFFSETS } from '@/models/zindex.models'
import { tr } from '@/systems/messages.client'
import * as RbacClient from '@/systems/rbac.client'

// The tail of what a squad server is saying and being told. The rcon tab also runs raw rcon commands for a user
// holding squad-server:write-console.

function formatEvent(event: ConsoleEvent): { prefix: string; body: string; tone?: string } {
	switch (event.type) {
		case 'rcon':
			return {
				prefix: event.dir === 'recv' ? `${event.issuer ?? 'rcon'} <-` : 'rcon ->',
				body: event.body,
				tone: event.dir === 'recv' ? 'text-info dark:text-info' : 'text-ok dark:text-ok',
			}
		case 'log':
			return { prefix: 'log', body: event.line, tone: 'text-muted-foreground' }
		case 'command':
			return { prefix: `${event.channel} ${event.player}`, body: event.message, tone: 'text-warn dark:text-warn' }
		case 'slm':
			return {
				prefix: 'slm',
				body: event.detail ? `${event.message} (${event.detail})` : event.message,
				tone: event.level === 'error' ? 'text-destructive' : event.level === 'warn' ? 'text-warn dark:text-warn' : 'text-foreground',
			}
		default:
			assertNever(event)
	}
}

// events are immutable once received, so a batch only renders its new lines
const ConsoleLine = React.memo(function ConsoleLine({ event }: { event: ConsoleEvent }) {
	const { prefix, body, tone } = formatEvent(event)
	return (
		<li className="flex items-start gap-1.5 font-mono text-[11px] leading-tight ltr-isolate">
			<span className={cn('shrink-0', tone)}>{prefix}</span>
			<span className="min-w-0 whitespace-pre-wrap break-all group-data-nowrap:whitespace-pre group-data-nowrap:break-normal">
				{body}
			</span>
		</li>
	)
})

export function ServerConsolePanel({ stores, className }: { stores: ConsoleFrame.KeyProp; className?: string }) {
	const { events, hidden } = Zus.useStore(stores.serverConsole, ConsoleFrame.Sel.view)
	const tab = Zus.useStore(stores.serverConsole, (s) => s.tab)
	const hideNoise = Zus.useStore(stores.serverConsole, (s) => s.hideNoise)
	const denied = Zus.useStore(stores.serverConsole, (s) => s.denied)
	const wrap = Zus.useStore(stores.serverConsole, (s) => s.wrap)
	const showSlmRequests = Zus.useStore(stores.serverConsole, (s) => s.showSlmRequests)
	const showEvents = Zus.useStore(stores.serverConsole, (s) => s.showEvents)
	const serverId = Zus.useStore(stores.serverConsole, (s) => s.serverId)
	const executing = Zus.useStore(stores.serverConsole, (s) => s.executing)
	const executeError = Zus.useStore(stores.serverConsole, (s) => s.executeError)
	const executeDenied = RbacClient.useAccess('serverConsole.execute', { serverId })
	const { scrollAreaRef, contentRef, showScrollButton, scrollToBottom } = useTailingScroll()
	const scrollToBottomZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)
	const outputControlsZIndex = useZIndex(ZI_OFFSETS.MINOR_CEILING)
	const { stores: findStores, scopeRef: findScopeRef } = useSubtreeFind()

	// each channel is its own tail, so switching to one starts at its end
	React.useEffect(() => {
		scrollToBottom()
	}, [tab, scrollToBottom])

	if (denied) {
		return (
			<div className={cn('flex min-h-0 items-center justify-center rounded-md border p-3', className)}>
				<p className="text-sm text-muted-foreground">{tr.text(SC_Msgs.denied())}</p>
			</div>
		)
	}

	return (
		<div className={cn('flex min-h-0 flex-col rounded-md border', className)}>
			<div className="flex flex-wrap items-center gap-1 border-b px-1 py-1">
				<div role="tablist" aria-label={tr.text(SC_Msgs.channelTablist())} className="flex flex-wrap items-center gap-1">
					{SC.CONSOLE_CHANNEL.options.map((t) => (
						<Button
							key={t}
							type="button"
							role="tab"
							aria-selected={t === tab}
							size="sm"
							variant={t === tab ? 'secondary' : 'ghost'}
							className="h-6 px-2 text-xs"
							onClick={() => ConsoleFrame.Actions.setTab(stores, t)}
						>
							{tr.text(SC_Msgs.tabNames[t])}
						</Button>
					))}
				</div>
				<div className="ms-auto flex flex-wrap items-center gap-x-3 gap-y-1 pe-1">
					{tab === 'rcon' && (
						<>
							<label
								className="flex items-center gap-1.5 text-xs text-muted-foreground"
								title={tr.text(SC_Msgs.showSlmRequestsHint())}
							>
								<Checkbox
									checked={showSlmRequests}
									aria-label={tr.text(SC_Msgs.showSlmRequests())}
									onCheckedChange={(on) => ConsoleFrame.Actions.setShowSlmRequests(stores, on)}
								/>
								{tr.text(SC_Msgs.showSlmRequests())}
							</label>
							<label className="flex items-center gap-1.5 text-xs text-muted-foreground" title={tr.text(SC_Msgs.showEventsHint())}>
								<Checkbox
									checked={showEvents}
									aria-label={tr.text(SC_Msgs.showEvents())}
									onCheckedChange={(on) => ConsoleFrame.Actions.setShowEvents(stores, on)}
								/>
								{tr.text(SC_Msgs.showEvents())}
							</label>
						</>
					)}
					{(tab === 'log' || (tab === 'rcon' && showSlmRequests)) && (
						<label className="flex items-center gap-1.5 text-xs text-muted-foreground">
							<Checkbox
								checked={hideNoise}
								aria-label={tr.text(SC_Msgs.hideNoise())}
								onCheckedChange={(on) => ConsoleFrame.Actions.setHideNoise(stores, on)}
							/>
							{tr.text(SC_Msgs.hideNoise())}
							{hideNoise && hidden > 0 && <span className="tabular-nums">({hidden})</span>}
						</label>
					)}
				</div>
				<ServerConsoleTerminalHelp stores={stores} serverId={serverId} canExecute={!executeDenied} />
				<Button
					type="button"
					size="icon"
					variant="ghost"
					className="h-6 w-6"
					title={tr.text(SC_Msgs.clear())}
					onClick={() => ConsoleFrame.Actions.clear(stores)}
				>
					<Icons.Eraser className="h-3.5 w-3.5" />
				</Button>
			</div>
			<div ref={findScopeRef} className="relative min-h-0 grow bg-muted/30">
				<div
					style={{ zIndex: outputControlsZIndex }}
					className="absolute inset-e-3 max-w-[calc(100%-1.5rem)] top-2 flex items-start gap-1"
				>
					<SubtreeFindBar stores={findStores} />
					<WrapLinesToggle
						wrap={wrap}
						onToggle={() => ConsoleFrame.Actions.setWrap(stores, !wrap)}
						className="h-7 w-7 shrink-0 max-phone:size-(--ctl-sm) shadow-md"
					/>
				</div>
				<ScrollArea ref={scrollAreaRef} role="tabpanel" aria-label={tr.text(SC_Msgs.tabOutput(tab))} className="h-full">
					<div ref={contentRef} className="p-1.5">
						{events.length === 0 ? (
							<p className="text-xs text-muted-foreground">{tr.text(SC_Msgs.empty())}</p>
						) : (
							<ol className="group space-y-0.5" data-nowrap={wrap ? undefined : ''}>
								{events.map((event) => (
									<ConsoleLine key={event.seq} event={event} />
								))}
							</ol>
						)}
					</div>
				</ScrollArea>
				{showScrollButton && (
					<Button
						onClick={() => scrollToBottom()}
						variant="secondary"
						style={{ zIndex: scrollToBottomZIndex }}
						className="absolute bottom-0 inset-s-0 inset-e-0 h-6 w-full rounded-none bg-opacity-20! shadow-lg backdrop-blur-sm"
						title={tr.text(CHAT_Msgs.scrollToBottom())}
					>
						<Icons.ChevronDown className="h-3 w-3" />
						<span className="text-xs">{tr.text(CHAT_Msgs.scrollToBottom())}</span>
					</Button>
				)}
			</div>
			{tab === 'rcon' && !executeDenied && (
				<form
					className="flex flex-col gap-1 border-t p-1"
					onSubmit={(e) => {
						e.preventDefault()
						scrollToBottom()
						void ConsoleFrame.Actions.execute(stores, e.currentTarget.elements.namedItem('command') as HTMLInputElement)
					}}
				>
					<div className="flex items-center gap-1">
						<Input
							name="command"
							autoComplete="off"
							onKeyDown={(e) => {
								if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
								if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
								e.preventDefault()
								ConsoleFrame.Actions.recallCommand(stores, e.currentTarget, e.key === 'ArrowUp' ? 'older' : 'newer')
							}}
							spellCheck={false}
							maxLength={SM.RCON_MAX_BUF_LEN}
							aria-label={tr.text(SC_Msgs.commandInput())}
							placeholder={tr.text(SC_Msgs.commandPlaceholder())}
							className="h-7 min-w-0 grow font-mono text-xs"
						/>
						<Button type="submit" size="sm" className="h-7 px-2 text-xs" disabled={executing}>
							{executing ? <Icons.Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icons.CornerDownLeft className="h-3.5 w-3.5" />}
							{tr.text(SC_Msgs.run())}
						</Button>
					</div>
					{executeError && (
						<p role="alert" className="text-xs text-destructive">
							{executeError}
						</p>
					)}
				</form>
			)}
		</div>
	)
}
