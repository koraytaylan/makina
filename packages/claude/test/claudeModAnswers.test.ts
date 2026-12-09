import { afterEach, beforeEach, expect, test } from "bun:test"
import { doublingBackoffMs } from "@makina/core/backoff.ts"
import { noop } from "@makina/core/noop.ts"
import {
  BRIDGE_REPLY_CALL,
  BRIDGE_RETRY_BACKOFF_MS,
  type HostRequest,
} from "../src/bridgeProtocol.ts"
import { deliver, REPLY_ATTEMPTS } from "../src/modAnswers.ts"
import { MOD_HANDLER } from "../src/modDelivery.ts"
import { REFUSED_CAUSES } from "../src/modFacts.ts"
import type { ModHookContext } from "../src/modTypes.js"
import { ENGINE_TEST_ENDPOINT } from "./claudeFakeEngine.ts"
import { BRIDGE_TEST_TOKEN, EFFECT, NOTICE } from "./claudeMcpHarness.ts"
import {
  attachedProcess,
  attachHarness,
  resetAttachState,
  until,
} from "./claudeModAttachHarness.ts"
import { deliveryHarness, LIVE_SIGNAL } from "./claudeModDeliveryHarness.ts"

beforeEach(resetAttachState)
afterEach(resetAttachState)

/** A second request, pushed after NOTICE to show the stream went on past it. */
const SECOND: HostRequest = { id: "boot-2", payload: { kind: "notice", text: "second" } }

/** Answers in a row the server is too busy to take. */
const BUSY_ANSWERS = 2

/** The delay before each retry of `count` failed attempts in a row. */
function backoffs(count: number): number[] {
  return Array.from({ length: count }, (_, index) =>
    doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, index + 1),
  )
}

/** A refusal of one answer, as the engine server gives it. */
function refusal(reason: keyof typeof REFUSED_CAUSES) {
  return { ok: false, reason, message: `the answer was refused as ${reason}` }
}

test("each pushed request is applied once, in the order it came, and answered", async () => {
  const t = attachHarness()
  const attach = await attachedProcess(t)
  attach.write(`${JSON.stringify(NOTICE)}\n${JSON.stringify(SECOND)}\n`)
  expect(await until(() => t.replies().length > 1)).toBe(true)
  expect(t.replies()).toEqual([
    { id: NOTICE.id, payload: EFFECT },
    { id: SECOND.id, payload: EFFECT },
  ])
  expect(t.h.toasts).toEqual(["first", "second"])
})

test("a line that arrives in pieces is delivered once it is whole, and never before", async () => {
  const t = attachHarness()
  const attach = await attachedProcess(t)
  const line = `${JSON.stringify(NOTICE)}\n`
  const cut = Math.floor(line.length / 2)
  attach.write(line.slice(0, cut))
  expect(await until(() => t.replies().length > 0)).toBe(false)
  attach.write(line.slice(cut))
  expect(await until(() => t.replies().length > 0)).toBe(true)
  expect(t.h.toasts).toEqual(["first"])
})

test("a request pushed again before its answer was taken is answered again and not applied again; once taken, a push of it does nothing", async () => {
  const server: { down: boolean } = { down: true }
  const t = attachHarness({
    reply: () => {
      if (server.down) {
        throw new Error("the socket is gone")
      }
    },
  })
  const first = await attachedProcess(t)
  first.push(NOTICE)
  expect(await until(() => t.attaches.length > 1)).toBe(true)
  expect(first.left()).toBe(true)
  expect(t.replies()).toHaveLength(REPLY_ATTEMPTS)
  expect(t.delays).toEqual([...backoffs(REPLY_ATTEMPTS - 1), BRIDGE_RETRY_BACKOFF_MS])
  server.down = false
  const [, second] = t.attaches
  second?.push(NOTICE)
  expect(await until(() => t.replies().length > REPLY_ATTEMPTS)).toBe(true)
  second?.push(NOTICE)
  second?.push(SECOND)
  expect(await until(() => t.replies().length > REPLY_ATTEMPTS + 1)).toBe(true)
  expect(t.replies().slice(REPLY_ATTEMPTS)).toEqual([
    { id: NOTICE.id, payload: EFFECT },
    { id: SECOND.id, payload: EFFECT },
  ])
  expect(t.h.toasts).toEqual(["first", "second"])
})

test("an answer the server was too busy to take is sent again after a doubling delay", async () => {
  const busy = Array.from({ length: BUSY_ANSWERS }, () => refusal("lane-full"))
  const t = attachHarness({ reply: () => busy.shift() })
  const attach = await attachedProcess(t)
  attach.push(NOTICE)
  attach.push(SECOND)
  expect(await until(() => t.replies().length > BUSY_ANSWERS + 1)).toBe(true)
  expect(t.replies().map((reply) => reply.id)).toEqual([
    ...Array.from({ length: BUSY_ANSWERS + 1 }, () => NOTICE.id),
    SECOND.id,
  ])
  expect(t.delays).toEqual(backoffs(BUSY_ANSWERS))
  expect(t.h.logs).toEqual([])
  expect(t.h.toasts).toEqual(["first", "second"])
})

test("an answer the server refuses for good is told on the transcript once, replaced by a small answer, and never sent again", async () => {
  const refused = [refusal("payload-too-large")]
  const t = attachHarness({ reply: () => refused.shift() })
  const attach = await attachedProcess(t)
  attach.push(NOTICE)
  attach.push(NOTICE)
  attach.push(SECOND)
  expect(await until(() => t.replies().length > 2)).toBe(true)
  const reason = REFUSED_CAUSES["payload-too-large"]
  expect(t.replies()).toEqual([
    { id: NOTICE.id, payload: EFFECT },
    { id: NOTICE.id, payload: { handledBy: MOD_HANDLER, outcome: "reply-refused", reason } },
    { id: SECOND.id, payload: EFFECT },
  ])
  expect(t.h.logs).toEqual([`a reply to Makina was not accepted: ${reason}`])
})

test("an answer no request waits for any more settles its request without a word", async () => {
  const gone = [refusal("unknown-id")]
  const t = attachHarness({ reply: () => gone.shift() })
  const attach = await attachedProcess(t)
  attach.push(NOTICE)
  attach.push(NOTICE)
  attach.push(SECOND)
  expect(await until(() => t.replies().length > 1)).toBe(true)
  expect(t.replies().map((reply) => reply.id)).toEqual([NOTICE.id, SECOND.id])
  expect(t.h.logs).toEqual([])
})

test("a closed queue's refusal leaves the request kept: pushed again it is answered again, and never applied again", async () => {
  const closed = [refusal("closed")]
  const t = attachHarness({ reply: () => closed.shift() })
  const attach = await attachedProcess(t)
  attach.push(NOTICE)
  attach.push(NOTICE)
  expect(await until(() => t.replies().length > 1)).toBe(true)
  expect(t.replies()).toEqual([
    { id: NOTICE.id, payload: EFFECT },
    { id: NOTICE.id, payload: EFFECT },
  ])
  expect(t.h.toasts).toEqual(["first"])
  expect(t.h.logs).toEqual([])
})

test("a request pushed again while it is being applied is applied once, and both deliveries answer its payload", async () => {
  const h = deliveryHarness({
    answer: (call) => {
      if (call.name === BRIDGE_REPLY_CALL) {
        return { ok: true, id: String(call.body.id), status: "acked" }
      }
    },
  })
  const held = Promise.withResolvers<{ readonly text: string }>()
  const submits: string[] = []
  const $ = {
    ...h.$,
    clock: {
      after: (_ms: number, fn: () => void) => {
        queueMicrotask(fn)
        return { cancel: noop }
      },
    },
    prompt: {
      submit: ({ text }: { readonly text: string }) => {
        submits.push(text)
        return held.promise
      },
    },
  } as unknown as ModHookContext
  const target = {
    access: { socket: ENGINE_TEST_ENDPOINT.socket, token: BRIDGE_TEST_TOKEN },
    signal: LIVE_SIGNAL,
  }
  const report: HostRequest = { id: "boot-3", payload: { kind: "report", text: "done" } }
  const deliveries = Promise.all([deliver($, target, report), deliver($, target, report)])
  expect(await until(() => submits.length > 0)).toBe(true)
  held.resolve({ text: "done" })
  await deliveries
  const answered = { id: report.id, payload: { handledBy: MOD_HANDLER, outcome: "submitted" } }
  expect({
    submits,
    replies: h.calls.filter(({ tool }) => tool === BRIDGE_REPLY_CALL).map(({ args }) => args),
  }).toEqual({
    submits: ["done"],
    replies: [answered, answered],
  })
})
