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

export type RestResponse = { status: number; headers: Headers; body: any }

// One request to the app's REST API as a client holding `token`. `path` is under /api/v1.
export async function restCall(
	app: AppFixture,
	token: string,
	method: string,
	path: string,
	opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<RestResponse> {
	const res = await fetch(`${app.appUrl}/api/v1${path}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			accept: 'application/json',
			...(opts.body === undefined ? {} : { 'content-type': 'application/json' }),
			...opts.headers,
		},
		body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
	})
	const text = await res.text()
	return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined }
}
