import { def, t } from '@/models/messages.models'

export const menuItem = def('Access Tokens')

export const dialogTitle = def('Access Tokens')

export const dialogBlurb = def(
	'An access token lets an MCP client or a script use SLM as you, with the permissions your roles grant. Revoke a token to cut off everything that uses it.',
)

export const nameLabel = def('Token name')

export const namePlaceholder = def('Claude Desktop, deploy script')

export const create = def('Create Token')

export const createdHeading = def('Copy the new token')

export const createdBlurb = def('SLM shows the whole token only this once. Store it where the client that uses it can read it.')

export const copy = def('Copy')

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

export const tooMany = def('An account can hold at most {max} tokens. Revoke one to create another.', (max: number) => ({ max }))
