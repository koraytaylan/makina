import {
  BRIDGE_COMMAND_TOOL,
  BRIDGE_HELLO_TOOL,
  BRIDGE_STATUS_TOOL,
  type BridgeJson,
  type HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import type { ModHookContext, ModSubmitResult } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import {
  BRIDGE_TEST_INSTANCE,
  BRIDGE_TEST_TOKEN,
  connectedServer,
  type Json,
  toolResult,
} from "./claudeMcpHarness.ts"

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
export function deliveryHarness(
  options: { readonly submitted?: ModSubmitResult; readonly model?: () => Promise<string> } = {},
) {
  const logs: string[] = []
  const toasts: string[] = []
  const prompts: string[] = []
  const requests: string[] = []
  const statuses: (string | undefined)[] = []
  let invalidations = 0
  const calls: { readonly server: string; readonly tool: string; readonly args: Json }[] = []
  const $ = {
    plugin: { name: "makina", root: "/plugin/root" },
    env: { get: () => Promise.resolve(undefined) },
    clock: {
      after: () => ({ cancel: () => undefined }),
      every: () => ({ cancel: () => undefined }),
    },
    mcp: {
      connect: connectedServer,
      call: (server: string, tool: string, args: Json) => {
        if (tool === BRIDGE_HELLO_TOOL) {
          return Promise.resolve(toolResult({ ok: true, instance: BRIDGE_TEST_INSTANCE }))
        }
        calls.push({ server, tool, args })
        if (tool === BRIDGE_COMMAND_TOOL) {
          requests.push(String(args.args))
        }
        if (tool === BRIDGE_STATUS_TOOL) {
          return Promise.resolve(toolResult({ ok: true, statusLine: STATUS_LINE }))
        }
        return Promise.resolve(toolResult({ ok: true, changed: true }))
      },
    },
    ui: {
      log: (text: string) => {
        logs.push(text)
      },
      ask: () => Promise.reject(new Error("no dialog answered in this test")),
      toast: (text: string) => {
        toasts.push(text)
      },
      status: (text: string | undefined) => {
        statuses.push(text)
      },
      open: () => Promise.resolve({ isPlaced: false }),
      panes: () => Promise.resolve([]),
      invalidate: () => {
        invalidations += 1
      },
      resolve: () => {
        throw new Error("no render hook drew in this test")
      },
    },
    fs: { read: () => Promise.resolve(`${BRIDGE_TEST_TOKEN}\n`) },
    prompt: {
      submit: ({ text }: { readonly text: string }) => {
        prompts.push(text)
        return Promise.resolve(options.submitted ?? { text })
      },
    },
    session: {
      model: options.model ?? (() => Promise.resolve(`claude-facts-${crypto.randomUUID()}`)),
    },
    command: { register: () => Promise.resolve(undefined) },
    turn: { abort: () => Promise.resolve(undefined) },
  }
  return { $, logs, toasts, prompts, calls, requests, statuses, invalidations: () => invalidations }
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
