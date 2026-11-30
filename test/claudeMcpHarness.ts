import { join } from "node:path"
import {
  BRIDGE_HELLO_TOOL,
  type BridgeJson,
  type HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import { type McpToolDefinition, mcpTextResult } from "../src/claude/contract.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import {
  createMcpProtocol,
  ENGINE_SERVER_INFO,
  MCP_PROTOCOL_VERSIONS,
  type McpProtocol,
} from "../src/claude/mcpProtocol.ts"
import { runSession } from "../src/claude/server.ts"
import { compareCodeUnits } from "../src/compare.ts"
import { bareToolName, MAKINA_PERMISSIONS } from "../src/permissions.ts"

/** The handler name the mod used to record on its acks; the engine treats it as an opaque string. */
const MOD_HANDLER = "makina-mod"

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

/** The bridge credential every fixture config carries and every bridge call presents. */
const BRIDGE_TEST_TOKEN = "bridge-token-value"
/** The engine instance every fixture config carries and every fixture host_hello answers. */
const BRIDGE_TEST_INSTANCE = "4242-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
/** The environment variable the server reads for the project it serves. */
const PROJECT_DIR_VARIABLE = "CLAUDE_PROJECT_DIR"
/** This harness module, the entry the server tests spawn as the MCP server. */
const MCP_HARNESS_ENTRY = join(import.meta.dir, "claudeMcpHarness.ts")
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

/** A host_poll MCP tool result carrying the given items and closed flag. */
function pollResult(items: readonly HostRequest[], closed = false): Json {
  return toolResult({ ok: true, items, closed })
}
const CLOSED = pollResult([], true)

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

/**
 * Wraps a fake engine's MCP call so host_hello answers the fixture instance, as every engine answers it without a
 * credential; every other call reaches `call`.
 */
function answeringHello<Args, Result>(
  call: (server: string, tool: string, args: Args) => Promise<Result>,
): (server: string, tool: string, args: Args) => Promise<Result | Json> {
  return (server, tool, args) => {
    if (tool === BRIDGE_HELLO_TOOL) {
      return Promise.resolve(toolResult({ ok: true, instance: BRIDGE_TEST_INSTANCE }))
    }
    return call(server, tool, args)
  }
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
  answeringHello,
  BRIDGE_TEST_INSTANCE,
  BRIDGE_TEST_TOKEN,
  CLOSED,
  CORE_TOOL_NAMES,
  CREDENTIAL_ROOT_VARIABLE,
  connectedServer,
  EFFECT,
  fixtureTool,
  framedInput,
  harness,
  heldCalls,
  INITIALIZE,
  initialize,
  initializeRequest,
  MCP_HARNESS_ENTRY,
  NOTICE,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  PROJECT_DIR_VARIABLE,
  pollResult,
  SERVER_INFO,
  SESSION_ID,
  signal,
  toolResult,
}
