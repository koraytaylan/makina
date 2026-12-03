import process from "node:process"
import { noop } from "@makina/core/noop.ts"
import type { MakinaCommand, MakinaHost, MakinaTool } from "@makina/core/pluginContract.ts"
import type { SessionApi } from "@makina/core/sessions.ts"
import type { BridgeProducer } from "../src/bridgeQueue.ts"
import type {
  ClaudeEngineConfig,
  ClaudeHostParts,
  ClaudeServerLifecycle,
  CreateClaudeHost,
  LineWriter,
} from "../src/contract.ts"
import { createEngineInstallations, engineHostParts } from "../src/host.ts"
import type { FramedLine } from "../src/mcpMessages.ts"
import type { McpRouter } from "../src/mcpProtocol.ts"
import { ENGINE_TEST_ENDPOINT } from "./claudeFakeEngine.ts"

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
function fakeQueue(events: string[] = []): { queue: BridgeProducer; calls: string[] } {
  const calls: string[] = []
  const queue: BridgeProducer = {
    enqueue: (payload) => {
      calls.push(`enqueue:${payload.kind}`)
      return { ok: true, id: `queued-${calls.length}`, status: "queued" }
    },
    request: (payload) => {
      calls.push(`request:${payload.kind}`)
      return Promise.resolve(null)
    },
    subscribe: () => {
      calls.push("subscribe")
      return () => {
        calls.push("unsubscribe")
      }
    },
    reply: (args) => {
      calls.push(`reply:${args.id}`)
      return { ok: true, id: args.id, status: "acked" }
    },
    close: () => {
      events.push("queue.close")
      calls.push("close")
      return Promise.resolve()
    },
  }
  return { queue, calls }
}

/** Host factory for lifecycle tests: the production engine host, whose sessions.dispose records its start and end in `events`. */
function coreHost(events: string[]): CreateClaudeHost {
  return (config) => {
    const parts = engineHostParts(config, createEngineInstallations())
    return withSessions(parts, {
      api: inertSessionApi(),
      dispose: () => {
        events.push("sessions.dispose:start")
        events.push("sessions.dispose:end")
        return Promise.resolve()
      },
    })
  }
}

/** Host factory whose sessions.dispose rejects with `error` after recording its start. */
function failingDisposeHost(events: string[], error: Error): CreateClaudeHost {
  return (config) => {
    const parts = engineHostParts(config, createEngineInstallations())
    return withSessions(parts, {
      api: inertSessionApi(),
      dispose: () => {
        events.push("sessions.dispose:start")
        return Promise.reject(error)
      },
    })
  }
}

/** Replaces the production session adapter of built host parts with a test's sessions. */
function withSessions(parts: ClaudeHostParts, sessions: MakinaHost["sessions"]): ClaudeHostParts {
  return { ...parts, host: { ...parts.host, sessions } }
}

function engineConfig(projectDir: string, sessionId?: string): ClaudeEngineConfig {
  return { projectDir, sessionId, endpoint: ENGINE_TEST_ENDPOINT }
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

/**
 * Serves one MCP connection to its input's end and then unloads the engine, as an engine server does
 * whose only relay ended with its Claude Code process.
 */
async function serveToUnload(
  lifecycle: ClaudeServerLifecycle,
  input: Parameters<ClaudeServerLifecycle["serve"]>[0],
  output: LineWriter = noop,
  signal: AbortSignal = new AbortController().signal,
): Promise<void> {
  await lifecycle.serve(input, output, signal)
  await lifecycle.unload()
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

export {
  command,
  coreHost,
  engineConfig,
  failingDisposeHost,
  fakeQueue,
  probeTool,
  projectDirectory,
  serveToUnload,
  serveUntilAborted,
  textOf,
  WAIT_LABEL,
}
