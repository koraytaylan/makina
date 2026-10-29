import process from "node:process"
import type { HostPollResult, HostStatusResult } from "../src/claude/bridgeProtocol.ts"
import type { BridgeProducer } from "../src/claude/bridgeQueue.ts"
import type {
  ClaudeEngineConfig,
  ClaudeHostParts,
  CreateClaudeHost,
} from "../src/claude/contract.ts"
import { createEngineInstallations, engineHostParts } from "../src/claude/host.ts"
import type { FramedLine } from "../src/claude/mcpMessages.ts"
import type { McpRouter } from "../src/claude/mcpProtocol.ts"
import type { MakinaCommand, MakinaHost, MakinaTool } from "../src/plugin.ts"
import type { SessionApi } from "../src/sessions.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"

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
    awaitAck: () => {
      calls.push("awaitAck")
      return Promise.resolve("acked")
    },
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
  serveUntilAborted,
  textOf,
  WAIT_LABEL,
}
