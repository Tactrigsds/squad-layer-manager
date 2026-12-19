import { def, t, type TString } from '@/models/messages.models'
import type * as SC from '@/models/server-console.models'

export const windowTitle = def('Server console: {serverId}', (serverId: string) => ({ serverId }))

export const tabNames: Record<SC.ConsoleChannel, TString> = {
	rcon: t('RCON'),
	log: t('Logs'),
	command: t('Player Commands'),
	slm: t('Connection'),
}

export const channelTablist = def('Console channel')

export const tabOutput = def('{tab} console output', (tab: SC.ConsoleChannel) => ({ tab: tabNames[tab] }))

export const hideNoise = def('Hide noise')

export const showSlmRequests = def('Show SLM requests')

export const showSlmRequestsHint = def("Show the commands SLM sends to the server, and the server's responses to them.")

export const showEvents = def('Show events')

export const showEventsHint = def('Show the messages the server sends without being asked, such as chat.')

export const commandInput = def('RCON command')

export const commandPlaceholder = def('Run an RCON command, such as ListPlayers')

export const run = def('Run')

export const commandDenied = def('You do not have permission to run commands on this server.')

export const clear = def('Clear')

export const empty = def('Nothing yet.')

export const denied = def("You do not have permission to read this server's console.")

export const terminal = def('Use from a terminal')

export const terminalTitle = def('Use the console from a terminal')

export const terminalBlurb = def(
	'These commands use curl, and read an access token from the SLM_TOKEN environment variable. Each one acts as the user who created the token, with the same permissions.',
)

export const terminalTemporaryHint = def(
	'Copy with a temporary token to set SLM_TOKEN to a token that works only for this console, and expires after 2 hours.',
)

export const createToken = def('Create an access token')

export const shellLabel = def('Shell')

export const shellNames: Record<SC.TerminalShell, TString> = {
	posix: t('bash / zsh'),
	fish: t('fish'),
	powershell: t('PowerShell (Windows)'),
}

export const terminalSetToken = def('Set SLM_TOKEN to a temporary token in this shell. The copy holds the token.')

// Ctrl-D ends a terminal's input on Unix, and Ctrl-Z then Enter does on Windows
export const terminalSession: Record<SC.TerminalShell, TString> = {
	posix: t('Run commands interactively. Type one RCON command per line, and end the session with Ctrl-D.'),
	fish: t('Run commands interactively. Type one RCON command per line, and end the session with Ctrl-D.'),
	powershell: t('Run commands interactively. Type one RCON command per line, and end the session with Ctrl-Z then Enter.'),
}

export const terminalScript = def('Run commands from a script. The session ends once every command has answered.')

export const terminalLogs = def("Stream the server's log lines.")

export const terminalProxyNote = def(
	'A reverse proxy in front of SLM must pass request bodies through unbuffered, or a session receives no command until its input ends.',
)

export const copyCommand = def('Copy')

export const copyWithToken = def('Copy with a temporary token')

export const commandNoun = def('command')

export const commandWithTokenNoun = def('command with a temporary token')
