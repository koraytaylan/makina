import { afterEach, expect, test } from "bun:test"
import { encodedByteLength } from "../src/claude/bridgeGuards.ts"
import { MAX_PAYLOAD_BYTES } from "../src/claude/bridgeProtocol.ts"
import { type BridgeProducer, createBridgeQueue } from "../src/claude/bridgeQueue.ts"
import { mcpTextResult, SESSION_ID_FIELD } from "../src/claude/contract.ts"
import { applyRequest } from "../src/claude/modBridge.ts"
import { type ModLoopExit, runModLoop } from "../src/claude/modLoop.ts"
import { type ModLoopPorts, newDeliveryState } from "../src/claude/modLoopDelivery.ts"
import { TOAST_CHARACTERS } from "../src/claude/modSupport.ts"
import type { ModHookContext } from "../src/claude/modTypes.js"
import { bindClaudeRoleRuntime, createClaudeSessionApi } from "../src/claude/sessionApi.ts"
import { asRefusal, errorMessage } from "../src/errorMessage.ts"
import { notifier, REPORT_FRAME } from "../src/sessionActivity.ts"
import { okOrThrow } from "./claudeBridgeQueueHarness.ts"
import { BRIDGE_TEST_TOKEN } from "./claudeMcpHarness.ts"
import { harness } from "./claudeSessionApiHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { within } from "./timing.ts"

const scratch = scratchDirectories("claude-phase4-reports-")
const MAIN_SESSION = "ses_main"
const LOOP_ID = "loop-phase4-reports"
/** Bound on one loop run, so a loop that never ends fails the test instead of stalling it. */
const LOOP_TIMEOUT_MS = 5000
/** How many bridge payloads of text an over-bound report or notice is made of. */
const OVERSIZE_FACTOR = 3
const OVERSIZE_CHARACTERS = MAX_PAYLOAD_BYTES * OVERSIZE_FACTOR

let active: BridgeProducer | undefined
let unbind: (() => void) | undefined

afterEach(async () => {
  unbind?.()
  unbind = undefined
  await active?.close()
  active = undefined
})

/** A bridge queue published into by the engine's main-session API, and the API itself. */
async function engineSession(): Promise<{
  queue: BridgeProducer
  api: ReturnType<typeof createClaudeSessionApi>["api"]
}> {
  const queue = createBridgeQueue()
  active = queue
  const h = await harness(scratch)
  unbind = bindClaudeRoleRuntime({
    ...h.runtime,
    publish: (payload) => {
      const accepted = queue.enqueue(payload)
      if (!accepted.ok) {
        throw new Error(asRefusal(accepted.message))
      }
    },
  })
  const projectDir = await scratch()
  return { queue, api: createClaudeSessionApi({ sessionId: MAIN_SESSION, projectDir }).api }
}

/** The number of requests the queue still holds unacked. */
function queuedCount(queue: BridgeProducer): number {
  return okOrThrow(queue.status([]), "status").queued
}

/**
 * What the mod's surfaces did with the requests it delivered; the loop reads only these surfaces.
 * `logs` keeps the transcript lines and `appended` the conversation rows' text.
 */
function recordingMod() {
  const prompts: string[] = []
  const toasts: string[] = []
  const logs: string[] = []
  const appended: string[] = []
  const $ = {
    session: {
      append: (args: { readonly message: { readonly content: readonly { text: string }[] } }) => {
        appended.push(...args.message.content.map((block) => block.text))
        return Promise.resolve({ uuid: "row-1" })
      },
    },
    ui: {
      log: (text: string, options: { readonly to: string }) => {
        if (options.to === "transcript") {
          logs.push(text)
        }
      },
      toast: (text: string) => {
        toasts.push(text)
      },
      panes: () => Promise.resolve([]),
      invalidate: () => undefined,
    },
    prompt: {
      submit: ({ text }: { readonly text: string }) => {
        prompts.push(text)
        return Promise.resolve({ text })
      },
    },
  }
  return { $: $ as unknown as ModHookContext, prompts, toasts, logs, appended }
}

/**
 * Runs the mod's loop against the queue until every delivered request is acked and the queue closes.
 * `failReplies` makes the first replies fail in transport, so their requests are redelivered.
 */
async function deliverAll(
  queue: BridgeProducer,
  mod: ReturnType<typeof recordingMod>,
  failReplies = 0,
): Promise<{ exit: ModLoopExit; applied: unknown[]; replyAttempts: number }> {
  const applied: unknown[] = []
  let replyAttempts = 0
  let replyFailures = failReplies
  const ports: ModLoopPorts = {
    poll: async (args) => {
      if (queuedCount(queue) === 0) {
        await queue.close()
      }
      return mcpTextResult(
        JSON.stringify(
          await queue.poll({ waitMs: 0, loopId: args.loopId }, new AbortController().signal),
        ),
        false,
      )
    },
    reply: (args) => {
      replyAttempts += 1
      if (replyFailures > 0) {
        replyFailures -= 1
        return Promise.reject(new Error("connection reset"))
      }
      return Promise.resolve(mcpTextResult(JSON.stringify(queue.reply(args)), false))
    },
    apply: (request) => {
      applied.push(request.payload)
      return applyRequest(mod.$, request, new AbortController().signal)
    },
    pollCompleted: () => undefined,
    sleep: () => Promise.resolve(),
    readToken: () => Promise.resolve(BRIDGE_TEST_TOKEN),
    report: () => undefined,
  }
  const exit = await within(
    runModLoop({
      loopId: LOOP_ID,
      ports,
      signal: new AbortController().signal,
      delivery: newDeliveryState(),
    }),
    "the mod loop to close",
    LOOP_TIMEOUT_MS,
  )
  return { exit, applied, replyAttempts }
}

test("a notice reaches a toast alone, never the transcript, and starts no prompt", async () => {
  const { queue, api } = await engineSession()
  await notifier(api, MAIN_SESSION).notice("Makina plan approval failed: no plan")
  const mod = recordingMod()
  const { exit } = await deliverAll(queue, mod)
  expect(exit).toBe("closed")
  expect(mod.prompts).toEqual([])
  expect(mod.logs).toEqual([])
  expect(mod.toasts).toEqual(["Makina plan approval failed: no plan"])
})

test("a notice over the bridge bound is shortened and still shown without a turn", async () => {
  const { queue, api } = await engineSession()
  await notifier(api, MAIN_SESSION).notice("n".repeat(OVERSIZE_CHARACTERS))
  const mod = recordingMod()
  const { exit, applied } = await deliverAll(queue, mod)
  expect(exit).toBe("closed")
  expect(mod.prompts).toEqual([])
  expect(mod.toasts).toHaveLength(1)
  expect(mod.toasts[0]).toContain("characters omitted")
  expect(mod.toasts[0]?.length).toBeLessThanOrEqual(TOAST_CHARACTERS)
  expect(encodedByteLength(applied[0])).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
})

test("a final report is appended once to the conversation as its summary and starts no prompt, even when its reply is lost and it is redelivered", async () => {
  const { queue, api } = await engineSession()
  await notifier(api, MAIN_SESSION).report("final report")
  const mod = recordingMod()
  const { exit, applied, replyAttempts } = await deliverAll(queue, mod, 1)
  expect(exit).toBe("closed")
  expect(mod.prompts).toEqual([])
  expect(mod.appended).toEqual(["final report"])
  expect(mod.toasts).toEqual(["final report"])
  expect(mod.logs).toEqual([])
  expect(applied).toEqual([{ kind: "summary", text: "final report" }])
  expect(replyAttempts).toBe(2)
  expect(queuedCount(queue)).toBe(0)
})

test("a final report over the bridge bound is shortened with an omission marker and still shown once", async () => {
  const { queue, api } = await engineSession()
  await notifier(api, MAIN_SESSION).report("r".repeat(OVERSIZE_CHARACTERS))
  const mod = recordingMod()
  const { exit, applied } = await deliverAll(queue, mod)
  expect(exit).toBe("closed")
  expect(mod.prompts).toEqual([])
  expect(mod.appended).toHaveLength(1)
  expect(mod.appended[0]?.startsWith(REPORT_FRAME)).toBe(false)
  expect(mod.appended[0]).toContain("characters omitted")
  expect(applied).toHaveLength(1)
  expect(encodedByteLength(applied[0])).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES)
})

test("a main-session prompt without the report frame is still submitted as one prompt", async () => {
  const { queue, api } = await engineSession()
  await api.prompt({ [SESSION_ID_FIELD]: MAIN_SESSION, text: "relay this" })
  const mod = recordingMod()
  expect((await deliverAll(queue, mod)).exit).toBe("closed")
  expect(mod.prompts).toEqual(["relay this"])
  expect(mod.logs).toEqual([])
  expect(mod.appended).toEqual([])
})

test("a report sent after the bridge closed is refused, and nothing is queued or submitted", async () => {
  const { queue, api } = await engineSession()
  await queue.close()
  let refusal = ""
  try {
    await notifier(api, MAIN_SESSION).report("late report")
  } catch (error) {
    refusal = errorMessage(error)
  }
  expect(refusal).toContain("the connection to Claude Code is closed")
  expect(queuedCount(queue)).toBe(0)
  const mod = recordingMod()
  expect((await deliverAll(queue, mod)).exit).toBe("closed")
  expect(mod.prompts).toEqual([])
})

test("a notice for a session that is neither the main session nor a role is refused, and nothing is queued", async () => {
  const { queue, api } = await engineSession()
  let refusal = ""
  try {
    await notifier(api, "ses_stranger").notice("stray")
  } catch (error) {
    refusal = errorMessage(error)
  }
  expect(refusal).toContain("session is not this Claude Code session")
  expect(queuedCount(queue)).toBe(0)
})
