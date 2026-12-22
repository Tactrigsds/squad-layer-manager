import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import * as http from 'node:http'

import * as AR from '@/app-routes'

import type { AppFixture } from './app-fixture'

export type McpToolResult = { status: number; headers: Headers; isError: boolean; body: any }

// One tools/call against the app's MCP endpoint, as a client holding `token` makes it. A refused token answers with
// an http status and no JSON-RPC result.
export async function mcpCall(app: AppFixture, token: string, tool: string, args: Record<string, unknown> = {}): Promise<McpToolResult> {
	const { status, headers, json } = await mcpRequest(app, token, 'tools/call', { name: tool, arguments: args })
	if (!json.result) return { status, headers, isError: true, body: json }
	return { status, headers, isError: json.result.isError === true, body: JSON.parse(json.result.content[0].text) }
}

// tools/list, parsed by the MCP SDK's client schema, which rejects the whole list when one tool breaks it
export async function mcpListTools(app: AppFixture, token: string) {
	const { status, json } = await mcpRequest(app, token, 'tools/list', {})
	if (!json.result) throw new Error(`tools/list answered ${status}: ${JSON.stringify(json)}`)
	return ListToolsResultSchema.parse(json.result).tools
}

async function mcpRequest(app: AppFixture, token: string, method: string, params: Record<string, unknown>) {
	const res = await fetch(`${app.appUrl}${AR.route('/mcp')}`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			'content-type': 'application/json',
			accept: 'application/json, text/event-stream',
		},
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	})
	return { status: res.status, headers: res.headers, json: (await res.json()) as any }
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

export type TextStream = {
	status: Promise<number>
	// resolves with everything received so far, once it matches
	received: (match: RegExp) => Promise<string>
	write: (text: string) => void
	end: () => void
	// resolves with everything received, once the app ends the response
	finished: Promise<string>
	close: () => void
}

// A REST request that streams text both ways, as `curl -T .` does: the request body is written while the response
// is read. `path` is under /api/v1.
export function restTextStream(app: AppFixture, token: string, method: string, path: string): TextStream {
	const req = http.request(`${app.appUrl}/api/v1${path}`, { method, headers: { authorization: `Bearer ${token}` } })
	let text = ''
	const waiters: { match: RegExp; resolve: (text: string) => void }[] = []
	const status = new Promise<number>((resolveStatus, reject) => {
		req.once('error', reject)
		req.once('response', (res) => {
			resolveStatus(res.statusCode!)
			res.setEncoding('utf8')
			res.on('data', (chunk: string) => {
				text += chunk
				for (const waiter of waiters.filter((w) => w.match.test(text))) {
					waiters.splice(waiters.indexOf(waiter), 1)
					waiter.resolve(text)
				}
			})
		})
	})
	const finished = status.then(
		() =>
			new Promise<string>((resolve) => {
				req.once('close', () => resolve(text))
			}),
	)
	if (method === 'GET') req.end()
	else req.flushHeaders()
	return {
		status,
		received: (match) => (match.test(text) ? Promise.resolve(text) : new Promise((resolve) => waiters.push({ match, resolve }))),
		write: (chunk) => req.write(chunk),
		end: () => req.end(),
		finished,
		close: () => req.destroy(),
	}
}
