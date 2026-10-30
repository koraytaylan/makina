import { join } from "node:path"
import type { BridgeJson, HostRequest } from "../src/claude/bridgeProtocol.ts"
import { type McpToolDefinition, mcpTextResult } from "../src/claude/contract.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import {
  createMcpProtocol,
  ENGINE_SERVER_INFO,
  MCP_PROTOCOL_VERSIONS,
  type McpProtocol,
} from "../src/claude/mcpProtocol.ts"
import { MOD_HANDLER } from "../src/claude/register.ts"
import { runSession } from "../src/claude/server.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { bareToolName, MAKINA_PERMISSIONS } from "../src/permissions.ts"

/** Environment variable the test server entry reads for its scratch credential root. */
const CREDENTIAL_ROOT_VARIABLE = "MAKINA_TEST_CREDENTIAL_ROOT"

/**
 * The test server entry: `bun test/claudeMcpHarness.ts` serves the engine exactly as the production
 * entry does, but writes the bridge credential under the scratch root the test names, so no test
 * touches a live plugin root.
 */
if (import.meta.main) {
  const credentialRoot = Bun.env[CREDENTIAL_ROOT_VARIABLE]
  if (!credentialRoot) {
    throw new Error(`${CREDENTIAL_ROOT_VARIABLE} is not set`)
  }
  runSession(credentialRoot)
}

export const SERVER_INFO = ENGINE_SERVER_INFO

/** An input stream that yields each line as a framed line in order, then ends. */
export function framedInput(lines: readonly string[]): AsyncIterable<FramedLine> {
  const queue = [...lines]
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const text = queue.shift()
        if (text === undefined) {
          return Promise.resolve({ done: true, value: undefined })
        }
        return Promise.resolve({ done: false, value: { kind: "line", text } })
      },
    }),
  }
}

/** The bridge credential every fixture config carries and every bridge call presents. */
export const BRIDGE_TEST_TOKEN = "bridge-token-value"
/** The environment variable the server reads for the project it serves. */
export const PROJECT_DIR_VARIABLE = "CLAUDE_PROJECT_DIR"
/** This harness module, the entry the server tests spawn as the MCP server. */
export const MCP_HARNESS_ENTRY = join(import.meta.dir, "claudeMcpHarness.ts")
export const POLL_ATTEMPTS = 200
/** Delay between the checks of a bounded poll on the suites' clocks. */
export const POLL_INTERVAL_MS = 2
/** Session id the served engine is launched for; the tests' one session fixture. */
export const SESSION_ID = "session-1"
/** The model-facing names of the core tools in code-unit order: each permission's bare name. */
export const CORE_TOOL_NAMES = Object.values(MAKINA_PERMISSIONS)
  .map(bareToolName)
  .sort(compareCodeUnits)

/** The initialize request an MCP client opens with, carrying the given request id. */
export function initializeRequest(id: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: MCP_PROTOCOL_VERSIONS[0],
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    },
  })
}

export const INITIALIZE = initializeRequest(0)

/** The queued host request the mod suites deliver, and the effect the mod's apply reports for it. */
export const NOTICE: HostRequest = { id: "boot-1", payload: { kind: "notice", text: "first" } }
export const EFFECT: BridgeJson = { handledBy: MOD_HANDLER, outcome: "shown" }

/** A host_poll MCP tool result carrying the given items and closed flag. */
export function pollResult(items: readonly HostRequest[], closed = false): Json {
  return toolResult({ ok: true, items, closed })
}
export const CLOSED = pollResult([], true)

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

/** A tool body that holds its call until the test releases it, recording each call's signal. */
export function heldCalls() {
  const releases: Array<() => void> = []
  const signals: AbortSignal[] = []
  const callTool = (_name: string, _input: unknown, callSignal: AbortSignal) => {
    signals.push(callSignal)
    return new Promise<HarnessToolOutput>((resolve) => {
      releases.push(() => resolve({ content: "done" }))
    })
  }
  return { callTool, releases, signals }
}

export { CREDENTIAL_ROOT_VARIABLE }
