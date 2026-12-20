import * as Icons from 'lucide-react'
import React from 'react'

import ApiTokensDialog from '@/components/api-tokens-dialog'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import * as ConsoleFrame from '@/frames/server-console.frame'
import * as Zus from '@/lib/zustand'
import * as SC_Msgs from '@/messages/server-console.messages'
import type * as Msgs from '@/models/messages.models'
import * as SC from '@/models/server-console.models'
import * as ClientOnlySettings from '@/systems/client-only-settings.client'
import { tr } from '@/systems/messages.client'

// Copyable curl commands for this server's console, for the shell the user picks. The session commands are offered
// only to a user who can run them.
export function ServerConsoleTerminalHelp(props: { stores: ConsoleFrame.KeyProp; serverId: string; canExecute: boolean }) {
	const [tokenDialogOpen, setTokenDialogOpen] = React.useState(false)
	const shell = Zus.useStore(ClientOnlySettings.Store, ClientOnlySettings.Sel.terminalShell)
	const commands = SC.terminalCommands(shell, window.location.origin, props.serverId)
	return (
		<>
			<Popover>
				<PopoverTrigger asChild>
					<Button
						type="button"
						size="icon"
						variant="ghost"
						className="h-6 w-6"
						title={tr.text(SC_Msgs.terminal())}
						aria-label={tr.text(SC_Msgs.terminal())}
					>
						<Icons.SquareTerminal className="h-3.5 w-3.5" />
					</Button>
				</PopoverTrigger>
				<PopoverContent
					align="end"
					aria-label={tr.text(SC_Msgs.terminalTitle())}
					className="flex max-h-[80vh] w-[min(36rem,90vw)] flex-col gap-3 overflow-y-auto text-sm"
				>
					<h3 className="font-semibold">{tr.text(SC_Msgs.terminalTitle())}</h3>
					<p className="text-muted-foreground">{tr.text(SC_Msgs.terminalBlurb())}</p>
					<p className="text-muted-foreground">{tr.text(SC_Msgs.terminalTemporaryHint())}</p>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div role="radiogroup" aria-label={tr.text(SC_Msgs.shellLabel())} className="flex flex-wrap items-center gap-1">
							{SC.TERMINAL_SHELL.options.map((option) => (
								<Button
									key={option}
									type="button"
									role="radio"
									aria-checked={option === shell}
									size="sm"
									variant={option === shell ? 'secondary' : 'ghost'}
									className="h-6 px-2 text-xs"
									onClick={() => ConsoleFrame.Actions.setTerminalShell(option)}
								>
									{tr.text(SC_Msgs.shellNames[option])}
								</Button>
							))}
						</div>
						<Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={() => setTokenDialogOpen(true)}>
							<Icons.KeyRound className="h-3.5 w-3.5" />
							{tr.text(SC_Msgs.createToken())}
						</Button>
					</div>
					<ol className="flex flex-col gap-3">
						<TerminalCommand
							stores={props.stores}
							label={SC_Msgs.terminalSetToken()}
							command={SC.setTokenCommand(shell, SC.REDACTED_TERMINAL_TOKEN)}
							setsTokenOnly
						/>
						{props.canExecute && (
							<TerminalCommand stores={props.stores} label={SC_Msgs.terminalSession[shell]} command={commands.session} />
						)}
						{props.canExecute && <TerminalCommand stores={props.stores} label={SC_Msgs.terminalScript()} command={commands.script} />}
						<TerminalCommand stores={props.stores} label={SC_Msgs.terminalLogs()} command={commands.logs} />
					</ol>
					{props.canExecute && <p className="text-xs text-muted-foreground">{tr.text(SC_Msgs.terminalProxyNote())}</p>}
				</PopoverContent>
			</Popover>
			<ApiTokensDialog open={tokenDialogOpen} onOpenChange={setTokenDialogOpen} startCreating />
		</>
	)
}

// `setsTokenOnly` marks the command that only sets the token. Its preview hides the token, and its one copy button
// copies it with a temporary token in place.
function TerminalCommand(props: {
	stores: ConsoleFrame.KeyProp
	label: Msgs.Variants.Textable | Msgs.TString
	command: string
	setsTokenOnly?: boolean
}) {
	return (
		<li className="flex flex-col gap-1">
			<p>{tr.text(props.label)}</p>
			<div className="flex items-start gap-1 rounded-md border bg-muted/40 p-1.5">
				<pre className="min-w-0 grow whitespace-pre-wrap break-all font-mono text-xs ltr-isolate">{props.command}</pre>
				<Button
					type="button"
					size="icon"
					variant="ghost"
					className="h-6 w-6 shrink-0"
					title={tr.text(SC_Msgs.copyCommand())}
					aria-label={tr.text(SC_Msgs.copyCommand())}
					onClick={() =>
						props.setsTokenOnly
							? ConsoleFrame.Actions.copyWithTerminalToken(props.stores, null)
							: ConsoleFrame.Actions.copyTerminalCommand(props.command)
					}
				>
					<Icons.Copy className="h-3.5 w-3.5" />
				</Button>
				{!props.setsTokenOnly && (
					<Button
						type="button"
						size="icon"
						variant="ghost"
						className="h-6 w-6 shrink-0"
						title={tr.text(SC_Msgs.copyWithToken())}
						aria-label={tr.text(SC_Msgs.copyWithToken())}
						onClick={() => ConsoleFrame.Actions.copyWithTerminalToken(props.stores, props.command)}
					>
						<Icons.KeyRound className="h-3.5 w-3.5" />
					</Button>
				)}
			</div>
		</li>
	)
}
