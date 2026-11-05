import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_STATUS_TOOL,
  type BridgeJson,
  type HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import type { ModAppendResult, ModHookContext, ModSubmitResult } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import {
  BRIDGE_TEST_INSTANCE,
  BRIDGE_TEST_TOKEN,
  connectedServer,
  type Json,
  toolResult,
} from "./claudeMcpHarness.ts"

/** How the harness's services answer: a prompt's submission, the model, each append and each host_command. */
interface HarnessOptions {
  readonly submitted?: ModSubmitResult
  readonly model?: () => Promise<string>
  /** Answers each append; a stored row by default. */
  readonly append?: () => Promise<ModAppendResult>
  /** Answers a host_command by its argument text where it returns a result. */
  readonly command?: (args: string) => Json | undefined
}

/** What the harness's services recorded, each surface apart. */
function newRecords() {
  return {
    /** Transcript lines. */
    logs: [] as string[],
    debugLogs: [] as string[],
    /** Each appended conversation row's type and text. */
    appended: [] as { readonly type: string; readonly text: string }[],
    toasts: [] as string[],
    prompts: [] as string[],
    requests: [] as string[],
    statuses: [] as (string | undefined)[],
    calls: [] as { readonly server: string; readonly tool: string; readonly args: Json }[],
    invalidations: 0,
  }
}

type Records = ReturnType<typeof newRecords>

/** The engine calls: hello answers the test instance, host_command and host_status their scripted results. */
function recordingMcp(records: Records, options: HarnessOptions) {
  return {
    connect: connectedServer,
    call: (server: string, tool: string, args: Json) => {
      if (tool === BRIDGE_HELLO_TOOL) {
        return Promise.resolve(toolResult({ ok: true, instance: BRIDGE_TEST_INSTANCE }))
      }
      records.calls.push({ server, tool, args })
      if (tool === BRIDGE_COMMAND_TOOL) {
        records.requests.push(String(args.args))
        const answer = options.command?.(String(args.args))
        if (answer !== undefined) {
          return Promise.resolve(toolResult(answer))
        }
      }
      if (tool === BRIDGE_STATUS_TOOL) {
        return Promise.resolve(toolResult({ ok: true, statusLine: STATUS_LINE }))
      }
      return Promise.resolve(toolResult({ ok: true, changed: true }))
    },
  }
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

/** The session services: the model, and appends recorded row by row. */
function recordingSession(records: Records, options: HarnessOptions) {
  return {
    model: options.model ?? (() => Promise.resolve(`claude-facts-${crypto.randomUUID()}`)),
    append: (args: {
      readonly message: {
        readonly type: string
        readonly content: readonly { readonly text: string }[]
      }
    }): Promise<ModAppendResult> => {
      for (const block of args.message.content) {
        records.appended.push({ type: args.message.type, text: block.text })
      }
      return options.append?.() ?? Promise.resolve({ uuid: "row-1" })
    },
  }
}

/** The turn.step handler the mod registers, as the test calls it. */
export type TurnStepHandler = (
  $: ModHookContext,
  event: { readonly effort: string },
  next: (event: { readonly effort: string }) => AsyncGenerator<unknown, unknown, undefined>,
) => AsyncGenerator<unknown, unknown, undefined>

/** The status line host_status answers with in these tests, which a status tick must pin. */
export const STATUS_LINE = `${PRODUCT_NAME}: 1 plan, idle`

/** A signal that stays live for the whole test, as the loop passes its session signal to applyRequest. */
export const LIVE_SIGNAL = new AbortController().signal

/** Recording services for applyRequest and the facts post; each surface's calls are kept apart. */
export function deliveryHarness(options: HarnessOptions = {}) {
  const records = newRecords()
  const $ = {
    plugin: { name: "makina", root: "/plugin/root" },
    env: { get: () => Promise.resolve(undefined) },
    clock: {
      after: () => ({ cancel: () => undefined }),
      every: () => ({ cancel: () => undefined }),
    },
    mcp: recordingMcp(records, options),
    ui: recordingUi(records),
    fs: { read: () => Promise.resolve(`${BRIDGE_TEST_TOKEN}\n`) },
    prompt: {
      submit: ({ text }: { readonly text: string }) => {
        records.prompts.push(text)
        return Promise.resolve(options.submitted ?? { text })
      },
    },
    session: recordingSession(records, options),
    command: { register: () => Promise.resolve(undefined) },
    turn: { abort: () => Promise.resolve(undefined) },
  }
  const { invalidations: _counted, ...lists } = records
  return { $, ...lists, invalidations: () => records.invalidations }
}

/** A request as the loop delivers it, carrying a payload of the given shape. */
export function delivered(payload: unknown, id = "req-7"): HostRequest {
  return { id, payload: payload as BridgeJson }
}

/** The turn.step handler the mod registers, captured through its register call. */
export function turnStepHandler(): TurnStepHandler {
  const handlers = new Map<string, unknown>()
  register((event: string, handler: unknown) => {
    handlers.set(event, handler)
  })
  return handlers.get("turn.step") as TurnStepHandler
}
