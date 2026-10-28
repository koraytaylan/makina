import process from "node:process"
import type { HostPollResult, HostStatusResult } from "../src/claude/bridgeProtocol.ts"
import { createCommandRegistry } from "../src/claude/commandRegistry.ts"
import type { BridgeQueue, ClaudeEngineConfig, ClaudeHostParts } from "../src/claude/contract.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import type { McpRouter } from "../src/claude/mcpProtocol.ts"
import type { MakinaCommand, MakinaHost, MakinaTool } from "../src/plugin.ts"
import type { SessionApi } from "../src/sessions.ts"

/** Credential every fixture config carries and every bridge call presents. */
const BRIDGE_TEST_TOKEN = "bridge-token-for-tests"

/** A registrable command with a no-op body, named as its description defaults to. */
function command(name: string, description = `${name} description`): MakinaCommand {
  return { name, description, execute: () => Promise.resolve() }
}

/** Label of every bounded wait in the lifecycle suites. */
const WAIT_LABEL = "claude lifecycle step"

/** Unique project directory per call: the drain registry is process-wide and keyed by it. */
let projectCounter = 0
function projectDirectory(): string {
  projectCounter += 1
  return `/work/claude-lifecycle-${process.pid}-${projectCounter}`
}

/** A resolvable gate a test opens to release a held teardown. */
interface Deferred {
  readonly promise: Promise<void>
  readonly release: () => void
}

function deferred(): Deferred {
  let release: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** A session API whose every call rejects: the lifecycle suites never prompt a model. */
function inertSessionApi(): SessionApi {
  const refuse = (): Promise<never> => Promise.reject(new Error("session API is not used here"))
  return {
    get: refuse,
    move: refuse,
    environment: refuse,
    remove: refuse,
    wait: refuse,
    context: refuse,
    synthetic: refuse,
    update: refuse,
    interrupt: refuse,
    create: refuse,
    prompt: refuse,
  } as unknown as SessionApi
}

/** Fake bridge queue that records each call; `events` receives every close in order. */
function fakeQueue(events: string[] = []): { queue: BridgeQueue; calls: string[] } {
  const calls: string[] = []
  const queue: BridgeQueue = {
    enqueue: () => Promise.reject(new Error("enqueue is not used here")),
    poll: (args) => {
      calls.push(`poll:${args.loopId}`)
      const result: HostPollResult = { ok: true, items: [], closed: false }
      return Promise.resolve(result)
    },
    reply: (args) => {
      calls.push(`reply:${args.id}`)
      return { ok: true, id: args.id, status: "acked" }
    },
    status: (commands) => {
      calls.push("status")
      const result: HostStatusResult = { ok: true, queued: 0, closed: false, commands }
      return result
    },
    close: () => {
      events.push("queue.close")
      calls.push("close")
      return Promise.resolve()
    },
  }
  return { queue, calls }
}

/**
 * Host parts around a test host: every tool it registers is recorded, as the engine's
 * own host does, so the router serves exactly what the host installed.
 */
function partsOf(host: MakinaHost): ClaudeHostParts {
  const installed = new Map<string, MakinaTool>()
  const commands = createCommandRegistry()
  return {
    host: {
      ...host,
      registerTools: async (definitions) => {
        const registered = await host.registerTools(definitions)
        for (const tool of definitions) {
          installed.set(tool.name, tool)
        }
        return registered
      },
      registerCommands: (definitions) => {
        commands.register(definitions)
        return host.registerCommands(definitions)
      },
    },
    tools: () => [...installed.values()],
    commands,
  }
}

/**
 * A core host whose sessions.dispose records its start and end in `events`; `gate`
 * holds the dispose open until released. Its registrations are inert.
 */
function coreHost(events: string[], gate?: Deferred): ClaudeHostParts {
  return partsOf(coreMakinaHost(events, gate))
}

function coreMakinaHost(events: string[], gate?: Deferred): MakinaHost {
  return {
    sessions: {
      api: inertSessionApi(),
      dispose: async () => {
        events.push("sessions.dispose:start")
        if (gate) {
          await gate.promise
        }
        events.push("sessions.dispose:end")
      },
    },
    directory: undefined,
    modelExists: () => Promise.resolve(true),
    registerTools: () => Promise.resolve({ dispose: () => Promise.resolve() }),
    registerCommands: () => Promise.resolve(),
  }
}

/** A core host whose sessions.dispose rejects with `error` after recording its start. */
function failingDisposeHost(events: string[], error: Error): ClaudeHostParts {
  const base = coreMakinaHost(events)
  return partsOf({
    ...base,
    sessions: {
      api: base.sessions.api,
      dispose: () => {
        events.push("sessions.dispose:start")
        return Promise.reject(error)
      },
    },
  })
}

function engineConfig(projectDir: string, sessionId?: string): ClaudeEngineConfig {
  return { projectDir, sessionId, bridgeToken: BRIDGE_TEST_TOKEN }
}

/** A serve loop that resolves once its signal aborts. */
function serveUntilAborted(): (
  input: AsyncIterable<FramedLine>,
  output: (line: string) => void,
  signal: AbortSignal,
  router: McpRouter,
) => Promise<void> {
  return (_input, _output, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve()
      } else {
        signal.addEventListener("abort", () => resolve(), { once: true })
      }
    })
}

/** An input stream that is already closed. */
function emptyInput(): AsyncIterable<FramedLine> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined }),
    }),
  }
}

/** The parsed JSON text of an MCP tool result. */
function textOf(result: { content: readonly { text: string }[] }): unknown {
  return JSON.parse(result.content[0]?.text ?? "null")
}

/** A probe tool that reports its call's session id and signal to `observe`, then answers `content`. */
function probeTool(
  content: string,
  observe: (sessionId: string, signal: AbortSignal) => void,
): MakinaTool {
  return {
    name: "makina_probe",
    description: "probe",
    input: { type: "object" },
    execute: (_input, execution) => {
      observe(execution.sessionID, execution.signal)
      return Promise.resolve({ content })
    },
  }
}

export type { Deferred }
export {
  BRIDGE_TEST_TOKEN,
  command,
  coreHost,
  coreMakinaHost,
  deferred,
  emptyInput,
  engineConfig,
  failingDisposeHost,
  fakeQueue,
  partsOf,
  probeTool,
  projectDirectory,
  serveUntilAborted,
  textOf,
  WAIT_LABEL,
}
