// The MCP server at /mcp. It offers every procedure PROCEDURE_EXPOSURE exposes as a tool, and runs it as the user
// whose access token authenticated the request. It is stateless: each POST carries one JSON-RPC message and gets a
// JSON answer, so there is no MCP session to keep, and a tool over a stream answers with the stream's current value.

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type * as http from 'node:http'

import * as Prom from '@/lib/promise-utils'
import * as ApiJson from '@/models/api-json.models'
import type * as C from '@/server/context'
import * as Changelog from '@/systems/changelog.server'
import * as ExposedApi from '@/systems/exposed-api.server'

const INSTRUCTIONS = [
	'Squad Layer Manager (SLM) manages the layer queue, votes, players and settings of Squad game servers.',
	"Tools act as the user who created the access token or connected this client, with at most that user's permissions.",
	'Most tools take a serverId: list_servers names the servers the user can see.',
	'Layers are named by layer text such as "Gorodok_RAAS_v1:USA+CombinedArms:RGF+Armored" (the layer, then the faction and unit of each team). A denied call answers with err:permission-denied and the permissions that were missing.',
].join('\n')

let tools: Tool[] | undefined

function listTools(): Tool[] {
	tools ??= ExposedApi.list()
		.filter((c) => c.mcp)
		.map((c): Tool => ({
			name: c.name,
			description: c.description,
			inputSchema: c.inputSchema as Tool['inputSchema'],
			annotations: { readOnlyHint: c.kind === 'read', destructiveHint: c.destructive, openWorldHint: false },
		}))
	return tools
}

// what initialize and tools/list answer with, for reading without an MCP client
function serverInfo(version: string = Changelog.version) {
	return { name: 'squad-layer-manager', version }
}

export function describe(version?: string) {
	return { serverInfo: serverInfo(version), instructions: INSTRUCTIONS, tools: listTools() }
}

export async function handleRequest(ctx: C.OrpcBase, req: http.IncomingMessage, res: http.ServerResponse, body: unknown) {
	const server = new Server(serverInfo(), { capabilities: { tools: {} }, instructions: INSTRUCTIONS })
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listTools() }))
	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const target = ExposedApi.byName(request.params.name)
		if (!target?.mcp) return errorResult({ code: 'err:unknown-tool', msg: `No tool is named ${request.params.name}` })
		const callCtx = { ...ctx, signal: Prom.anySignal(ctx.signal, extra.signal)! }
		let outcome: ExposedApi.Outcome
		try {
			outcome = ExposedApi.outcomeOf(await ExposedApi.invoke(callCtx, target, request.params.arguments ?? {}, 'snapshot'))
		} catch (err) {
			outcome = ExposedApi.outcomeOfThrown(err)
		}
		if (!outcome.ok) return errorResult(outcome.body)
		return {
			content: [
				{ type: 'text', text: ApiJson.stringify(outcome.value ?? null, { layerIds: 'text', extraLayerIdKeys: target.layerIdKeys }) },
			],
		} satisfies CallToolResult
	})

	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
	res.once('close', () => {
		void transport.close()
		void server.close()
	})
	await server.connect(transport)
	await transport.handleRequest(req, res, body)
}

function errorResult(body: { code: string; [key: string]: unknown }): CallToolResult {
	return { isError: true, content: [{ type: 'text', text: ApiJson.stringify(body) }] }
}
