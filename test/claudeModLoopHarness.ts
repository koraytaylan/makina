import { BRIDGE_REPLY_TOOL } from "../src/claude/bridgeProtocol.ts"
import type { ModHookContext, ModOn } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import { noop } from "../src/noop.ts"
import { withIdleRoleServices } from "./claudeFakeAgents.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  connectedServer,
  type Json,
  toolResult,
} from "./claudeMcpHarness.ts"

/**
 * The scripted engine call of hookContext: a reply is acked and recorded, and every other call takes
 * the next scripted answer.
 */
function scriptedCall(
  queue: Json[],
  calls: { readonly server: string; readonly tool: string; readonly args: Json }[],
  replies: Json[],
) {
  return (server: string, tool: string, args: Json): Promise<Json> => {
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
  const $: ModHookContext = withIdleRoleServices({
    plugin: { name: "makina", root: "/plugin/root" },
    prompt: {
      submit: ({ text }: { readonly text: string }) => Promise.resolve({ text }),
    },
    session: {
      model: () => Promise.resolve("test/main#high"),
    },
    settings: { read: () => Promise.resolve({}) },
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
  })
  return { $, calls, replies, logs, debugLogs, timers, reads, toasts }
}

/** Captures the session hooks register wires, keyed by event name. */
export function captureHooks(): Record<string, (...args: unknown[]) => unknown> {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {}
  const on = (event: string, handler: (...args: unknown[]) => unknown) => {
    handlers[event] = handler
    return { catch: noop }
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
