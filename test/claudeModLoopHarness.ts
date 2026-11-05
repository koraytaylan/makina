import type {
  HostPollArguments,
  HostReplyArguments,
  HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_REPLY_TOOL,
  BRIDGE_STATUS_TOOL,
} from "../src/claude/bridgeProtocol.ts"
import { type ModLoopExit, runModLoop } from "../src/claude/modLoop.ts"
import { type ModLoopPorts, newDeliveryState } from "../src/claude/modLoopDelivery.ts"
import type { ModHookContext, ModOn } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import { IDLE_STATUS_LINE } from "../src/claude/statusLine.ts"
import {
  BRIDGE_TEST_INSTANCE,
  BRIDGE_TEST_TOKEN,
  CLOSED,
  connectedServer,
  EFFECT,
  type Json,
  toolResult,
} from "./claudeMcpHarness.ts"
import { within } from "./timing.ts"

/** Bound on one loop run; a loop that never ends fails the test instead of stalling it. */
const LOOP_TIMEOUT_MS = 5000
/** A value resolves a scripted step; an Error rejects it. */
function settle(step: unknown): Promise<unknown> {
  if (step instanceof Error) {
    return Promise.reject(step)
  }
  return Promise.resolve(step)
}

/**
 * The answers of the status refresh's calls, which draw no scripted poll: the idle status line, and an
 * empty progress band reading (the band read asks the engine through host_command).
 */
const STATUS_REFRESH_REPLIES: Readonly<Record<string, Json>> = {
  [BRIDGE_STATUS_TOOL]: toolResult({ ok: true, statusLine: IDLE_STATUS_LINE }),
  [BRIDGE_COMMAND_TOOL]: toolResult({ ok: true, text: "" }),
  [BRIDGE_HELLO_TOOL]: toolResult({ ok: true, instance: BRIDGE_TEST_INSTANCE }),
}

/**
 * The scripted engine call of hookContext: the status refresh's tools answer at once unrecorded, a reply is acked,
 * and every other call takes the next scripted poll answer.
 */
function scriptedCall(
  queue: Json[],
  calls: { readonly server: string; readonly tool: string; readonly args: Json }[],
  replies: Json[],
) {
  return (server: string, tool: string, args: Json): Promise<Json> => {
    const unscripted = STATUS_REFRESH_REPLIES[tool]
    if (unscripted !== undefined) {
      return Promise.resolve(unscripted)
    }
    calls.push({ server, tool, args })
    if (tool === BRIDGE_REPLY_TOOL) {
      replies.push(args)
      return Promise.resolve(toolResult({ ok: true, id: String(args.id), status: "acked" }))
    }
    return Promise.resolve(queue.shift() ?? CLOSED)
  }
}

/** Scripted MCP, clock, UI and file services for register's hooks, recording every call. */
export function hookContext(
  polls: readonly Json[],
  credentialFile = `${BRIDGE_TEST_TOKEN}\n`,
  environment: Readonly<Record<string, string>> = {},
) {
  const queue = [...polls]
  const calls: { readonly server: string; readonly tool: string; readonly args: Json }[] = []
  const replies: Json[] = []
  const logs: string[] = []
  const debugLogs: string[] = []
  const timers: { readonly ms: number; cancelled: boolean; fire: () => void }[] = []
  const reads: string[] = []
  const toasts: string[] = []
  const $: ModHookContext = {
    plugin: { name: "makina", root: "/plugin/root" },
    prompt: {
      submit: ({ text }: { readonly text: string }) => Promise.resolve({ text }),
    },
    session: {
      model: () => Promise.resolve("test/main#high"),
      append: () => Promise.resolve({ uuid: "row-1" }),
    },
    env: { get: (name: string) => Promise.resolve(environment[name]) },
    clock: {
      after: (ms: number, fn: () => void) => {
        const timer = { ms, cancelled: false, fire: fn }
        timers.push(timer)
        return {
          cancel: () => {
            timer.cancelled = true
          },
        }
      },
      // The status refresh's periodic tick; never fired here, so `timers` keeps only the backoffs.
      every: () => ({ cancel: () => undefined }),
    },
    mcp: { connect: connectedServer, call: scriptedCall(queue, calls, replies) },
    ui: {
      log: (text: string, options: { readonly to: "transcript" | "debug" }) => {
        if (options.to === "debug") {
          debugLogs.push(text)
        } else {
          logs.push(text)
        }
      },
      ask: () => Promise.reject(new Error("no dialog answered in this test")),
      toast: (text: string) => {
        toasts.push(text)
      },
      status: () => undefined,
      open: () => Promise.resolve({ isPlaced: false }),
      panes: () => Promise.resolve([]),
      invalidate: () => undefined,
      close: () => Promise.resolve(),
      resolve: () => {
        throw new Error("no render hook drew in this test")
      },
    },
    fs: {
      read: (path: string) => {
        reads.push(path)
        return Promise.resolve(credentialFile)
      },
    },
    command: { register: () => Promise.resolve(undefined) },
    turn: { abort: () => Promise.resolve(undefined) },
  }
  return { $, calls, replies, logs, debugLogs, timers, reads, toasts }
}

/** Captures the session hooks register wires, keyed by event name. */
export function captureHooks(): Record<string, (...args: unknown[]) => unknown> {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {}
  const on = (event: string, handler: (...args: unknown[]) => unknown) => {
    handlers[event] = handler
  }
  register(on as unknown as ModOn)
  return handlers
}

export const passThrough = (event: unknown) => event

/** The streaming counterpart of passThrough: a chain end that yields nothing and returns the event. */
export async function* streamPassThrough(
  event: unknown,
): AsyncGenerator<never, unknown, undefined> {
  await Promise.resolve()
  yield* []
  return event
}
/** Runs a streaming hook to its end, as the host does, and returns the value it returns. */
export async function drainStream(
  stream: AsyncGenerator<unknown, unknown, undefined>,
): Promise<unknown> {
  const step = await stream.next()
  if (step.done === true) {
    return step.value
  }
  return drainStream(stream)
}

/** Identity the scripted loops poll under. */
export const LOOP_ID = "loop-under-test"

/** A reply the scripted queue answers with: the acked result for an id. */
export const replyResult = (id: string): Json => toolResult({ ok: true, id, status: "acked" })

export interface Script {
  readonly polls: readonly unknown[]
  readonly replies?: readonly unknown[]
  readonly applyFailures?: number
  readonly tokenFailures?: number
  /** Credentials the file holds on successive reads; past the list the bridge token is served. */
  readonly tokens?: readonly string[]
}

/** Scripted ports; past the poll script the queue reports closed, so every loop ends. */
export function scriptedPorts(script: Script) {
  const polls = [...script.polls]
  const replyScript = [...(script.replies ?? [])]
  let applyFailures = script.applyFailures ?? 0
  let tokenFailures = script.tokenFailures ?? 0
  const tokens = [...(script.tokens ?? [])]
  const log = {
    polls: [] as HostPollArguments[],
    replies: [] as HostReplyArguments[],
    applied: [] as HostRequest[],
    reports: [] as string[],
    sleeps: [] as number[],
    tokenReads: 0,
  }
  const ports: ModLoopPorts = {
    poll: (args) => {
      log.polls.push(args)
      return settle(polls.shift() ?? CLOSED)
    },
    reply: (args) => {
      log.replies.push(args)
      return settle(replyScript.shift() ?? replyResult(args.id))
    },
    pollCompleted: () => undefined,
    apply: (request) => {
      if (applyFailures > 0) {
        applyFailures -= 1
        throw new Error("effect failed")
      }
      log.applied.push(request)
      return EFFECT
    },
    sleep: (ms) => {
      log.sleeps.push(ms)
      return Promise.resolve()
    },
    readToken: () => {
      log.tokenReads += 1
      if (tokenFailures > 0) {
        tokenFailures -= 1
        return Promise.reject(new Error("credential missing"))
      }
      return Promise.resolve(tokens.shift() ?? BRIDGE_TEST_TOKEN)
    },
    report: (message) => {
      log.reports.push(message)
    },
  }
  return { ports, log }
}

export function run(
  ports: ModLoopPorts,
  controller = new AbortController(),
  delivery = newDeliveryState(),
): Promise<ModLoopExit> {
  return within(
    runModLoop({ loopId: LOOP_ID, ports, signal: controller.signal, delivery }),
    "mod loop",
    LOOP_TIMEOUT_MS,
  )
}
