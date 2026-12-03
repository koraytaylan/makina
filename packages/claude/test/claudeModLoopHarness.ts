import { noop } from "@makina/core/noop.ts"
import { BRIDGE_REPLY_CALL } from "../src/bridgeProtocol.ts"
import type { ModHookContext, ModOn } from "../src/modTypes.js"
import { register } from "../src/register.ts"
import { withIdleRoleServices } from "./claudeFakeAgents.ts"
import { type FakeEngineOptions, fakeEngine } from "./claudeFakeEngine.ts"
import { BRIDGE_TEST_TOKEN, type Json } from "./claudeMcpHarness.ts"

/** What a bridge call no script answers is answered with: accepted. */
const ACCEPTED: Json = { ok: true, changed: true }

/** The UI services: each log kept by its sink, each toast kept, and no dialog, pane or drawing. */
function scriptedUi(kept: {
  readonly logs: string[]
  readonly debugLogs: string[]
  readonly toasts: string[]
}) {
  return {
    log: (text: string, options: { readonly to: "transcript" | "debug" }) => {
      if (options.to === "debug") {
        kept.debugLogs.push(text)
      } else {
        kept.logs.push(text)
      }
    },
    ask: () => Promise.reject(new Error("no dialog answered in this test")),
    toast: (text: string) => {
      kept.toasts.push(text)
    },
    status: () => undefined,
    open: () => Promise.resolve({ isPlaced: false }),
    panes: () => Promise.resolve([]),
    invalidate: () => undefined,
    close: () => Promise.resolve(),
    resolve: () => {
      throw new Error("no render hook drew in this test")
    },
  }
}

/**
 * Scripted engine, clock, UI and file services for register's hooks, recording every call. A reply is
 * acked and recorded; every other bridge call takes the next of `answers`, and is accepted once they
 * are used up. The attach process comes up as `attach` says, by default at once.
 */
export function hookContext(
  answers: readonly Json[] = [],
  credentialFile = `${BRIDGE_TEST_TOKEN}\n`,
  environment: Readonly<Record<string, string>> = {},
  attach: FakeEngineOptions = {},
) {
  const queue = [...answers]
  const calls: { readonly tool: string; readonly args: Json; readonly token: string }[] = []
  const replies: Json[] = []
  const logs: string[] = []
  const debugLogs: string[] = []
  const timers: { readonly ms: number; cancelled: boolean; fire: () => void }[] = []
  const reads: string[] = []
  const toasts: string[] = []
  const engine = fakeEngine((call) => {
    calls.push({ tool: call.name, args: call.body, token: call.token })
    if (call.name === BRIDGE_REPLY_CALL) {
      replies.push(call.body)
      return { ok: true, id: String(call.body.id), status: "acked" }
    }
    return queue.shift() ?? ACCEPTED
  }, attach)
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
    },
    ...engine.services,
    ui: scriptedUi({ logs, debugLogs, toasts }),
    fs: {
      read: (path: string) => {
        reads.push(path)
        return Promise.resolve(credentialFile)
      },
    },
    command: { register: () => Promise.resolve(undefined) },
    turn: { abort: () => Promise.resolve(undefined) },
  })
  return { $, calls, replies, logs, debugLogs, timers, reads, toasts, engine }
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
