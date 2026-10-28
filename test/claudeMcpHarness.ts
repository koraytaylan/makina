import type { McpToolDefinition } from "../src/claude/contract.ts"
import {
  createMcpProtocol,
  type McpProtocol,
  type McpProtocolOptions,
} from "../src/claude/mcpProtocol.ts"

export const SERVER_INFO = { name: "makina", version: "unversioned" } as const
export const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "t", version: "0" },
  },
})

export function signal(): AbortSignal {
  return new AbortController().signal
}

export function fixtureTool(name: string): McpToolDefinition {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } }
}

export interface Harness {
  readonly protocol: McpProtocol
  readonly calls: Array<{ name: string; input: Readonly<Record<string, unknown>> }>
  /** Sends one raw text line and parses the reply; undefined when no reply is owed. */
  readonly send: (text: string) => Promise<unknown>
}

export function harness(options: Partial<McpProtocolOptions> = {}): Harness {
  const calls: Harness["calls"] = []
  const protocol = createMcpProtocol({
    serverInfo: SERVER_INFO,
    tools: options.tools ?? [fixtureTool("echo")],
    callTool:
      options.callTool ??
      ((name, input) => {
        calls.push({ name, input })
        return Promise.resolve({ content: JSON.stringify({ name, input }) })
      }),
  })
  const sig = signal()
  return {
    protocol,
    calls,
    send: async (text) => {
      const reply = await protocol.handle({ kind: "line", text }, sig)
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
