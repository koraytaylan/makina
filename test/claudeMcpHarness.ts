import { type McpToolDefinition, mcpTextResult } from "../src/claude/contract.ts"
import {
  createMcpProtocol,
  ENGINE_SERVER_INFO,
  MCP_PROTOCOL_VERSIONS,
  type McpProtocol,
} from "../src/claude/mcpProtocol.ts"

export const SERVER_INFO = ENGINE_SERVER_INFO
export const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: MCP_PROTOCOL_VERSIONS[0],
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
})

/** The mod-side tests' bridge credential and their bounded wait, shared by the mod suites. */
export const MOD_TEST_TOKEN = "bridge-token-value"
export const POLL_ATTEMPTS = 200

/** An MCP text result whose payload is the JSON of `value`, as a tool answer carries it. */
export type Json = Record<string, unknown>
export function toolResult(value: Json): Json {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError: false }
}

export function signal(): AbortSignal {
  return new AbortController().signal
}

export function fixtureTool(name: string): McpToolDefinition {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } }
}

/** What a test's fake tool body returns; the harness frames it as MCP text. */
export interface HarnessToolOutput {
  readonly content: string
  readonly isError?: boolean
}

export interface HarnessOptions {
  readonly tools: readonly McpToolDefinition[]
  readonly callTool: (
    name: string,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) => Promise<HarnessToolOutput>
}

export interface Harness {
  readonly protocol: McpProtocol
  readonly calls: Array<{ name: string; input: Readonly<Record<string, unknown>> }>
  /** Sends one raw text line and parses the reply; undefined when no reply is owed. */
  readonly send: (text: string) => Promise<unknown>
}

export function harness(options: Partial<HarnessOptions> = {}): Harness {
  const calls: Harness["calls"] = []
  const protocol = createMcpProtocol({
    serverInfo: SERVER_INFO,
    tools: options.tools ?? [fixtureTool("echo")],
    callTool: async (name, input, callSignal) => {
      calls.push({ name, input })
      let output: HarnessToolOutput = { content: JSON.stringify({ name, input }) }
      if (options.callTool) {
        output = await options.callTool(name, input, callSignal)
      }
      return mcpTextResult(output.content, output.isError === true)
    },
  })
  return {
    protocol,
    calls,
    send: async (text) => {
      const reply = await protocol.handle({ kind: "line", text })
      if (reply === undefined) {
        return
      }
      return JSON.parse(reply)
    },
  }
}

/** Sends the mandatory initialize so tools/list and tools/call are allowed. */
export async function initialize(h: Harness): Promise<void> {
  await h.send(INITIALIZE)
}
