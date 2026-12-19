import { def, t } from '@/models/messages.models'

export const menuItem = def('MCP/API Access')

export const dialogTitle = def('MCP/API Access')

export const dialogBlurb = def("Let MCP clients and scripts use SLM as you, with at most your roles' permissions.")

export const tabMcp = def('MCP client')

export const tabRest = def('REST API')

export const mcpUrl = def('MCP server URL')

export const mcpOauthBlurb = def(
	'Add this URL to an MCP client that supports OAuth. The client opens SLM in your browser, where its access is chosen and approved.',
)

export const claudeCode = def('Claude Code')

export const noOauth = def("Client doesn't support OAuth?")

export const createTokenLink = def('Create an access token')

export const restUrl = def('Base URL')

export const restBlurb = def(
	'A script sends an access token in an Authorization: Bearer header. The OpenAPI description lists every endpoint.',
)

export const createTokenButton = def('Create access token')

export const clientsHeading = def('Clients')

export const noClients = def('No clients yet.')

export const kindApp = def('App')

export const kindToken = def('Token · {prefix}', (prefix: string) => ({ prefix }))

export const lastUsed = def('used {date}', (date: string) => ({ date }))

export const neverUsed = def('never used')

export const editAccess = def('Edit access')

export const revoke = def('Revoke')

export const confirmRevoke = def('Confirm Revoke')

export const revokedToast = def(() => ({ toast: [t('Token revoked')] }))

export const revokeFailed = def(() => ({ toast: [t('Failed to revoke the token')] }))

export const grantRevokedToast = def(() => ({ toast: [t('App disconnected')] }))

export const grantRevokeFailed = def(() => ({ toast: [t('Failed to disconnect the app')] }))

export const saveFailed = def(() => ({ toast: [t('Failed to save the access')] }))

export const createFailed = def(() => ({ toast: [t('Failed to create the token')] }))

export const mcpTools = def('MCP tools (JSON)')

export const openApi = def('OpenAPI description (JSON)')

export const guide = def('Setup guide')

export const done = def('Done')

export const back = def('Back')

export const newTokenTitle = def('New access token')

export const editAccessTitle = def('Edit access: {name}', (name: string) => ({ name }))

export const nameLabel = def('Token name')

export const namePlaceholder = def('Claude Desktop, deploy script')

export const create = def('Create Token')

export const save = def('Save')

export const cancel = def('Cancel')

export const tooMany = def('An account can hold at most {max} tokens. Revoke one to create another.', (max: number) => ({ max }))

export const createdTitle = def('Token created')

export const createdWarning = def('Copy the token now. SLM shows it only once.')

export const tokenLabel = def('Token')

export const copyNamed = def('Copy {name}', (name: string) => ({ name }))

export const claudeCodeCommand = def('Claude Code command')

export const mcpJsonConfig = def('MCP client JSON config')

export const exampleRequest = def('Example request')

export const accessLegend = def('Access')

export const presetFull = def('Full access')

export const presetFullHint = def('Everything your roles grant.')

export const presetRead = def('Read only')

export const presetReadHint = def('Sees what your roles let you see. Changes nothing.')

export const presetCustom = def('Custom')

export const presetCustomHint = def('The permissions and servers ticked here.')

export const readOnlyLabel = def('Read only')

export const permissionsLegend = def('Permissions')

export const selectAll = def('Select all')

export const choosePermissions = def('Choose permissions ({selected} of {total})', (selected: number, total: number) => ({
	selected,
	total,
}))

export const backToForm = def('Back')

export const presetsLaterHint = def('Full access and Read only include permissions added later.')

export const permissionCount = def('{selected} of {total}', (selected: number, total: number) => ({ selected, total }))

export const laterPermissionsHint = def('A permission added later is included only while every permission is ticked.')

export const readOnlyPermissionsNote = def(
	'Read only: the client can see what these permissions let you see, but cannot change anything with them.',
)

export const showUnheld = def('Show permissions you are not allowed to grant')

export const unheldPermission = def('You are not allowed to grant this permission.')

export const selectNone = def('Select none')

export const serversLegend = def('Servers')

export const serversHint = def(
	'Limits the permissions that act on a server. Other permissions are unaffected. A server added later is included only while every server is ticked.',
)

export const grantSummaryCustom = def(
	'{readOnly, select, true {Read only, } other {}}{permissions, select, all {all permissions} other {{permissionCount, plural, one {# permission} other {# permissions}}}}, {servers, select, all {all servers} other {{serverCount, plural, one {# server} other {# servers}}}}',
	(grant: { readOnly: boolean; permissions: readonly string[] | null; serverIds: readonly string[] | null }) => ({
		readOnly: String(grant.readOnly),
		permissions: grant.permissions === null ? 'all' : 'some',
		permissionCount: grant.permissions?.length ?? 0,
		servers: grant.serverIds === null ? 'all' : 'some',
		serverCount: grant.serverIds?.length ?? 0,
	}),
)

export const consentTitle = def('Connect an app')

export const consentRequest = def('{client} wants to use SLM as {user}.', (client: string, user: string) => ({ client, user }))

export const consentRedirect = def('After you answer, you will be sent to {origin}.', (origin: string) => ({ origin }))

export const consentBlurb = def(
	'The app can do at most what your roles grant. Choose less below if the app needs less. Disconnect it at any time from MCP/API Access in the user menu.',
)

export const allow = def('Allow')

export const deny = def('Deny')

export const consentInvalidClient = def('This app is not registered with SLM. Connect it again from the app.')

export const consentInvalidRedirect = def('This request names a redirect the app did not register, so SLM refused it.')
