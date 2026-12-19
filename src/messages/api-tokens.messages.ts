import { def, t } from '@/models/messages.models'

export const menuItem = def('MCP/API Access')

export const dialogTitle = def('MCP/API Access')

export const tokenList = def('Access Tokens')

export const dialogBlurb = def(
	'An access token lets an MCP client or a script use SLM as you, with the permissions your roles grant. Revoke a token to cut off everything that uses it.',
)

export const nameLabel = def('Token name')

export const namePlaceholder = def('Claude Desktop, deploy script')

export const create = def('Create Token')

export const createdHeading = def('Copy the new token')

export const createdBlurb = def('SLM shows the whole token only this once. Store it where the client that uses it can read it.')

export const copy = def('Copy')

export const copyNamed = def('Copy {name}', (name: string) => ({ name }))

export const copiedToast = def(() => ({ toast: [t('Token copied')] }))

export const done = def('Done')

export const noTokens = def('No access tokens yet.')

export const created = def('Created {date}', (date: string) => ({ date }))

export const lastUsed = def('Last used {date}', (date: string) => ({ date }))

export const neverUsed = def('Never used')

export const revoke = def('Revoke')

export const confirmRevoke = def('Confirm Revoke')

export const revokedToast = def(() => ({ toast: [t('Token revoked')] }))

export const revokeFailed = def(() => ({ toast: [t('Failed to revoke the token')] }))

export const connectHeading = def('Connecting a client')

export const connectBlurb = def('Clients send the token in an Authorization: Bearer header.')

export const mcpUrl = def('MCP server URL')

export const restUrl = def('REST API URL')

export const mcpTools = def('MCP tools (JSON)')

export const openApi = def('OpenAPI description (JSON)')

export const guide = def('Setup guide')

export const claudeCodeCommand = def('Claude Code command')

export const mcpJsonConfig = def('MCP client JSON config')

export const tooMany = def('An account can hold at most {max} tokens. Revoke one to create another.', (max: number) => ({ max }))
