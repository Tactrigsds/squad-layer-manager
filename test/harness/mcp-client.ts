import * as AR from '@/app-routes'

import type { AppFixture } from './app-fixture'

export type McpToolResult = { status: number; isError: boolean; body: any }

// One tools/call against the app's MCP endpoint, as a client holding `token` makes it. A refused token answers with
// an http status and no JSON-RPC result.
export async function mcpCall(app: AppFixture, token: string, tool: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
	const res = await fetch(`${app.appUrl}${AR.route('/mcp')}`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
	})
	const json = (await res.json()) as any
	if (!json.result) return { status: res.status, isError: true, body: json }
	return { status: res.status, isError: json.result.isError === true, body: JSON.parse(json.result.content[0].text) }
}
