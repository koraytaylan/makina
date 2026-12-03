import { noop } from "@makina/core/noop.ts"
import { BRIDGE_COMMAND_CALL, type BridgeJson, type HostRequest } from "../src/bridgeProtocol.ts"
import type { ModHookContext, ModOn, ModSubmitResult } from "../src/modTypes.js"
import { register } from "../src/register.ts"
import { withIdleRoleServices } from "./claudeFakeAgents.ts"
import { type EngineCall, type FakeEngineOptions, fakeEngine } from "./claudeFakeEngine.ts"
import { BRIDGE_TEST_TOKEN, type Json } from "./claudeMcpHarness.ts"

/** How the harness's services answer: a prompt's submission, the model, the merged settings and each host_command. */
interface HarnessOptions {
  readonly submitted?: ModSubmitResult
  readonly model?: () => Promise<string>
  /** Answers each settings read; no settings by default. */
  readonly settings?: () => Promise<Readonly<Record<string, unknown>>>
  /** Answers a host_command by its argument text where it returns a result. */
  readonly command?: (args: string) => Json | undefined
  /** Answers any bridge call where it returns a result, before `command` and the default. */
  readonly answer?: (call: EngineCall) => unknown
  /** How the attach process behaves; by default it starts and says nothing. */
  readonly attach?: FakeEngineOptions
}

/** What the harness's services recorded, each surface apart. */
function newRecords() {
  return {
    /** Transcript lines. */
    logs: [] as string[],
    debugLogs: [] as string[],
    toasts: [] as string[],
    prompts: [] as string[],
    requests: [] as string[],
    statuses: [] as (string | undefined)[],
    /** Each bridge call the mod made: its name and its body. */
    calls: [] as { readonly tool: string; readonly args: Json }[],
    /** Each callback `clock.after` scheduled, unfired until the test calls it. */
    timers: [] as (() => void)[],
    invalidations: 0,
  }
}

type Records = ReturnType<typeof newRecords>

/** The fake engine server: each bridge call is recorded, and answered as scripted or as accepted. */
function recordingEngine(records: Records, options: HarnessOptions) {
  return fakeEngine((call) => {
    records.calls.push({ tool: call.name, args: call.body })
    const scripted = options.answer?.(call)
    if (scripted !== undefined) {
      return scripted
    }
    if (call.name === BRIDGE_COMMAND_CALL) {
      records.requests.push(String(call.body.args))
      const answer = options.command?.(String(call.body.args))
      if (answer !== undefined) {
        return answer
      }
    }
    return { ok: true, changed: true }
  }, options.attach ?? { silent: true })
}

/** The UI services, recording each log by its sink, each toast, status and redraw. */
function recordingUi(records: Records) {
  return {
    log: (text: string, logOptions: { readonly to: "transcript" | "debug" }) => {
      if (logOptions.to === "debug") {
        records.debugLogs.push(text)
      } else {
        records.logs.push(text)
      }
    },
    ask: () => Promise.reject(new Error("no dialog answered in this test")),
    toast: (text: string) => {
      records.toasts.push(text)
    },
    status: (text: string | undefined) => {
      records.statuses.push(text)
    },
    open: () => Promise.resolve({ isPlaced: false }),
    panes: () => Promise.resolve([]),
    invalidate: () => {
      records.invalidations += 1
    },
    close: () => Promise.resolve(),
    resolve: () => {
      throw new Error("no render hook drew in this test")
    },
  }
}

/** The session services: the model. */
function recordingSession(options: HarnessOptions) {
  return {
    model: options.model ?? (() => Promise.resolve(`claude-facts-${crypto.randomUUID()}`)),
  }
}

/** The turn.step handler the mod registers, as the test calls it. */
export type TurnStepHandler = (
  $: ModHookContext,
  event: { readonly effort: string; readonly agentId?: string },
  next: (event: { readonly effort: string }) => AsyncGenerator<unknown, unknown, undefined>,
) => AsyncGenerator<unknown, unknown, undefined>

/** A signal that stays live for the whole test, as the attach passes its session's signal to applyRequest. */
export const LIVE_SIGNAL = new AbortController().signal

/** Recording services for applyRequest and the facts post; each surface's calls are kept apart. */
export function deliveryHarness(options: HarnessOptions = {}) {
  const records = newRecords()
  const engine = recordingEngine(records, options)
  const $ = withIdleRoleServices({
    plugin: { name: "makina", root: "/plugin/root" },
    env: { get: () => Promise.resolve(undefined) },
    clock: {
      after: (_ms: number, fn: () => void) => {
        records.timers.push(fn)
        return { cancel: () => undefined }
      },
    },
    ...engine.services,
    ui: recordingUi(records),
    fs: { read: () => Promise.resolve(`${BRIDGE_TEST_TOKEN}\n`) },
    prompt: {
      submit: ({ text }: { readonly text: string }) => {
        records.prompts.push(text)
        return Promise.resolve(options.submitted ?? { text })
      },
    },
    session: recordingSession(options),
    settings: { read: options.settings ?? (() => Promise.resolve({})) },
    command: { register: () => Promise.resolve(undefined) },
    turn: { abort: () => Promise.resolve(undefined) },
  })
  const { invalidations: _counted, ...lists } = records
  return { $, ...lists, invalidations: () => records.invalidations, engine }
}

/** A request as the server pushes it, carrying a payload of the given shape. */
export function delivered(payload: unknown, id = "req-7"): HostRequest {
  return { id, payload: payload as BridgeJson }
}

/** The turn.step handler the mod registers, captured through its register call. */
export function turnStepHandler(): TurnStepHandler {
  const handlers = new Map<string, unknown>()
  const on = (event: string, handler: unknown) => {
    handlers.set(event, handler)
    return { catch: noop }
  }
  register(on as unknown as ModOn)
  return handlers.get("turn.step") as TurnStepHandler
}
