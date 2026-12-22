// The MCP server at /mcp. It offers every procedure PROCEDURE_EXPOSURE exposes as a tool, and runs it as the user
// whose access token authenticated the request. It is stateless: each POST carries one JSON-RPC message and gets a
// JSON answer, so there is no MCP session to keep, and a tool over a stream answers with the stream's current value.
//
// MCP requires a tool's input schema to be an object schema, and claude.ai rejects the whole tools/list when one tool
// breaks that rule. A procedure whose input is a union of objects is offered as one object with the union's
// properties merged, and its own schema still validates the call. Any other input that is not an object, such as an
// id or a tuple, is offered as `{ input }` and unwrapped on the call.

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type * as http from 'node:http'

import * as Prom from '@/lib/promise-utils'
import * as ApiJson from '@/models/api-json.models'
import * as Config from '@/server/config.server'
import type * as C from '@/server/context'
import * as Changelog from '@/systems/changelog.server'
import * as ExposedApi from '@/systems/exposed-api.server'

const INSTRUCTIONS = [
	'Squad Layer Manager (SLM) manages the layer queue, votes, players and settings of Squad game servers.',
	"Tools act as the user who created the access token or connected this client, with at most that user's permissions.",
	'Most tools take a serverId: list_servers names the servers the user can see.',
	'A description names another call by its path: layerQueue.getQueue is the tool layer_queue__get_queue. A path that says watch is a tool that says get: squadServer.watchLayersStatus is squad_server__get_layers_status.',
	'Layers are named by layer text such as "Gorodok_RAAS_v1:USA+CombinedArms:RGF+Armored" (the layer, then the faction and unit of each team). A denied call answers with err:permission-denied and the permissions that were missing.',
].join('\n')

type JsonSchema = Record<string, unknown>

type McpTool = { call: ExposedApi.Call; tool: Tool; wrapped: boolean }

let tools: Tool[] | undefined
const toolsByName = new Map<string, McpTool>()

// builds the tool list now, so a schema MCP clients would reject stops startup rather than the first tools/list
export function setup() {
	listTools()
}

function listTools(): Tool[] {
	if (tools) return tools
	const built: Tool[] = []
	toolsByName.clear()
	for (const call of ExposedApi.list()) {
		if (!call.mcp) continue
		const { schema, wrapped } = toolInputSchema(call.inputSchema)
		const problem = inputSchemaProblem(schema)
		if (problem) throw new Error(`MCP tool ${call.name} has an input schema MCP clients reject: ${problem}`)
		const tool: Tool = {
			name: call.name,
			description: call.description,
			inputSchema: schema as Tool['inputSchema'],
			annotations: { readOnlyHint: call.kind === 'read', destructiveHint: call.destructive, openWorldHint: false },
		}
		built.push(tool)
		toolsByName.set(call.name, { call, tool, wrapped })
	}
	tools = built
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
	const docsUrl = await Config.docsUrl()
	const instructions = `${INSTRUCTIONS}\nDocumentation for this version of SLM: ${docsUrl}\nSource code and issues: ${Config.repoUrl()}`
	const server = new Server({ ...serverInfo(), websiteUrl: docsUrl }, { capabilities: { tools: {} }, instructions })
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listTools() }))
	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		listTools()
		const target = toolsByName.get(request.params.name)
		if (!target) return errorResult({ code: 'err:unknown-tool', msg: `No tool is named ${request.params.name}` })
		const args = request.params.arguments ?? {}
		const input = target.wrapped ? args.input : args
		const callCtx = { ...ctx, signal: Prom.anySignal(ctx.signal, extra.signal)! }
		let outcome: ExposedApi.Outcome
		try {
			outcome = ExposedApi.outcomeOf(await ExposedApi.invoke(callCtx, target.call, input, 'snapshot'))
		} catch (err) {
			outcome = ExposedApi.outcomeOfThrown(err)
		}
		if (!outcome.ok) return errorResult(outcome.body)
		return {
			content: [
				{
					type: 'text',
					text: ApiJson.stringify(outcome.value ?? null, { layerIds: 'text', extraLayerIdKeys: target.call.layerIdKeys }),
				},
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

const COMBINATORS = ['oneOf', 'anyOf', 'allOf'] as const

// What an MCP client would refuse in a tool's input schema, or null when it accepts it.
function inputSchemaProblem(schema: JsonSchema): string | null {
	if (schema.type !== 'object') return `top-level type is ${JSON.stringify(schema.type)}, not "object"`
	const combinator = COMBINATORS.find((key) => key in schema)
	if (combinator) return `top-level ${combinator}`
	return null
}

function toolInputSchema(schema: JsonSchema): { schema: JsonSchema; wrapped: boolean } {
	if (!inputSchemaProblem(schema)) return { schema, wrapped: false }
	const merged = mergeObjectUnion(schema)
	if (merged) return { schema: merged, wrapped: false }
	// a $ref inside the wrapped schema points at the root, so $defs stays there
	const { $defs, ...inner } = schema
	return {
		schema: {
			type: 'object',
			properties: { input: inner },
			required: ['input'],
			additionalProperties: false,
			...($defs ? { $defs } : {}),
		},
		wrapped: true,
	}
}

// One object schema holding every property of a union of inline object schemas. A property is required when every
// member requires it, and a property the members define differently becomes an anyOf of their definitions.
function mergeObjectUnion(schema: JsonSchema): JsonSchema | null {
	const members = (schema.oneOf ?? schema.anyOf) as JsonSchema[] | undefined
	if (!members || Object.keys(schema).some((key) => key !== 'oneOf' && key !== 'anyOf' && key !== '$defs')) return null
	if (!members.every((m) => m.type === 'object' && typeof m.properties === 'object')) return null

	const variants = new Map<string, Map<string, JsonSchema>>()
	for (const member of members) {
		for (const [key, prop] of Object.entries(member.properties as Record<string, JsonSchema>)) {
			let byJson = variants.get(key)
			if (!byJson) variants.set(key, (byJson = new Map()))
			byJson.set(JSON.stringify(prop), prop)
		}
	}
	const properties: Record<string, JsonSchema> = {}
	for (const [key, byJson] of variants) {
		const defs = [...byJson.values()]
		properties[key] = defs.length === 1 ? defs[0] : { anyOf: defs }
	}
	const required = [...variants.keys()].filter((key) => members.every((m) => (m.required as string[] | undefined)?.includes(key)))
	return {
		type: 'object',
		properties,
		...(required.length > 0 ? { required } : {}),
		...(members.every((m) => m.additionalProperties === false) ? { additionalProperties: false } : {}),
		...(schema.$defs ? { $defs: schema.$defs } : {}),
	}
}
