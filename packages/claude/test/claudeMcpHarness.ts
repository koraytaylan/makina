import { compareCodeUnits } from "@makina/core/compare.ts"
import { bareToolName, MAKINA_PERMISSIONS } from "@makina/core/permissions.ts"
import type { BridgeJson, HostRequest } from "../src/bridgeProtocol.ts"
import { type McpToolDefinition, mcpTextResult } from "../src/contract.ts"
import type { FramedLine } from "../src/mcpMessages.ts"
import {
  createMcpProtocol,
  ENGINE_SERVER_INFO,
  MCP_PROTOCOL_VERSIONS,
  type McpProtocol,
} from "../src/mcpProtocol.ts"

/** The handler name the mod used to record on its acks; the engine treats it as an opaque string. */
const MOD_HANDLER = "makina-mod"

const SERVER_INFO = ENGINE_SERVER_INFO

/** An input stream that yields each line as a framed line in order, then ends. */
function framedInput(lines: readonly string[]): AsyncIterable<FramedLine> {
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

/** The engine server's credential, as every fixture credential file holds it and every bridge call presents it. */
const BRIDGE_TEST_TOKEN = "bridge-token-value"
/** The environment variable the server reads for the project it serves. */
const PROJECT_DIR_VARIABLE = "CLAUDE_PROJECT_DIR"
const POLL_ATTEMPTS = 200
/** Delay between the checks of a bounded poll on the suites' clocks. */
const POLL_INTERVAL_MS = 2
/** Session id the served engine is launched for; the tests' one session fixture. */
const SESSION_ID = "session-1"
/** The model-facing names of the core tools in code-unit order: each permission's bare name. */
const CORE_TOOL_NAMES = Object.values(MAKINA_PERMISSIONS).map(bareToolName).sort(compareCodeUnits)

/** The initialize request an MCP client opens with, carrying the given request id. */
function initializeRequest(id: number): string {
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

const INITIALIZE = initializeRequest(0)

/** The queued host request the mod suites deliver, and the effect the mod's apply reports for it. */
const NOTICE: HostRequest = { id: "boot-1", payload: { kind: "notice", text: "first" } }
const EFFECT: BridgeJson = { handledBy: MOD_HANDLER, outcome: "shown" }

/** An MCP text result whose payload is the JSON of `value`, as a tool answer carries it. */
type Json = Record<string, unknown>
function toolResult(value: Json): Json {
  return { content: [{ type: "text", text: JSON.stringify(value) }], isError: false }
}

/** A fake `$.mcp.connect` whose server is always connected, under its own name. */
function connectedServer(
  server: string,
): Promise<{ readonly isConnected: true; readonly server: string }> {
  return Promise.resolve({ isConnected: true, server })
}

function signal(): AbortSignal {
  return new AbortController().signal
}

function fixtureTool(name: string): McpToolDefinition {
  return { name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } }
}

/** What a test's fake tool body returns; the harness frames it as MCP text. */
interface HarnessToolOutput {
  readonly content: string
  readonly isError?: boolean
}

interface HarnessOptions {
  readonly tools: readonly McpToolDefinition[]
  readonly callTool: (
    name: string,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) => Promise<HarnessToolOutput>
}

interface Harness {
  readonly protocol: McpProtocol
  readonly calls: Array<{ name: string; input: Readonly<Record<string, unknown>> }>
  /** Sends one raw text line and parses the reply; undefined when no reply is owed. */
  readonly send: (text: string) => Promise<unknown>
}

function harness(options: Partial<HarnessOptions> = {}): Harness {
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
async function initialize(h: Harness): Promise<void> {
  await h.send(INITIALIZE)
}

/** A tool body that holds its call until the test releases it, recording each call's signal. */
function heldCalls() {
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

export type { Harness, HarnessToolOutput, Json }
export {
  BRIDGE_TEST_TOKEN,
  CORE_TOOL_NAMES,
  connectedServer,
  EFFECT,
  fixtureTool,
  framedInput,
  harness,
  heldCalls,
  INITIALIZE,
  initialize,
  initializeRequest,
  NOTICE,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  PROJECT_DIR_VARIABLE,
  SERVER_INFO,
  SESSION_ID,
  signal,
  toolResult,
}
