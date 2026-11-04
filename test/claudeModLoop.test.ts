import { expect, test } from "bun:test"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_RETRY_BACKOFF_MS,
  type HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import { REFUSED_CAUSES } from "../src/claude/modLoopDelivery.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  EFFECT,
  NOTICE,
  pollResult,
  toolResult,
} from "./claudeMcpHarness.ts"
import { BACKOFF_SERIES_MS, backoffSeriesMs, DOUBLING } from "./claudeModLoopFixtures.ts"
import { LOOP_ID, replyResult, run, scriptedPorts } from "./claudeModLoopHarness.ts"

const SECOND: HostRequest = { ...NOTICE, id: "boot-2", payload: { text: "second" } }

test("each request is applied once, acked with the effect payload, and the closed queue ends the loop", async () => {
  const h = scriptedPorts({ polls: [pollResult([NOTICE, SECOND]), CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE, SECOND])
  expect(h.log.replies).toEqual([
    { id: NOTICE.id, payload: EFFECT, token: BRIDGE_TEST_TOKEN },
    { id: SECOND.id, payload: EFFECT, token: BRIDGE_TEST_TOKEN },
  ])
  expect(h.log.polls[0]).toEqual({
    waitMs: BRIDGE_POLL_WAIT_MS,
    loopId: LOOP_ID,
    token: BRIDGE_TEST_TOKEN,
  })
})

test("a lost reply is redelivered and re-acked without applying the effect twice", async () => {
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [new Error("socket reset"), replyResult(NOTICE.id)],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.reports[0]).toContain(`ms: ${UNEXPECTED_FAILURE_CAUSE}`)
})

test("a failed effect is never acked and is retried on the next poll", async () => {
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    applyFailures: 1,
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies).toHaveLength(1)
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
})

test("an id acked earlier is skipped when the server delivers it again", async () => {
  const h = scriptedPorts({ polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toHaveLength(1)
  expect(h.log.replies).toHaveLength(1)
})

test("consecutive poll failures back off, doubling to the cap", async () => {
  const failures = BACKOFF_SERIES_MS.map(() => new Error("transport down"))
  const h = scriptedPorts({ polls: [...failures, CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual(BACKOFF_SERIES_MS)
})

test("a successful poll resets the failure count", async () => {
  const h = scriptedPorts({
    polls: [new Error("down"), new Error("down"), pollResult([]), new Error("down"), CLOSED],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual([
    BRIDGE_RETRY_BACKOFF_MS,
    BRIDGE_RETRY_BACKOFF_MS * DOUBLING,
    BRIDGE_RETRY_BACKOFF_MS,
  ])
})

test("a long outage writes one failure line per distinct text, while every failure still backs off", async () => {
  const OutageFailures = 20
  const h = scriptedPorts({
    polls: [...Array.from({ length: OutageFailures }, () => new Error("transport down")), CLOSED],
  })
  expect(await run(h.ports)).toBe("closed")
  const delays = backoffSeriesMs(OutageFailures)
  expect(h.log.sleeps).toEqual(delays)
  expect(h.log.reports).toEqual(
    [...new Set(delays)].map(
      (delay) =>
        `lost the connection to Claude Code and is reconnecting in ${delay} ms: ${UNEXPECTED_FAILURE_CAUSE}`,
    ),
  )
})

test("a refused reply that repeats across its backoff is written once", async () => {
  const RefusalRun = 3
  const refused = toolResult({
    ok: false,
    reason: "unknown-id",
    message: "no queued request has this id",
  })
  const h = scriptedPorts({
    polls: [...Array.from({ length: RefusalRun }, () => pollResult([NOTICE])), CLOSED],
    replies: [...Array.from({ length: RefusalRun }, () => refused), replyResult(NOTICE.id)],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual(backoffSeriesMs(RefusalRun))
  expect(h.log.reports).toEqual([
    "a reply to Makina was not accepted: no request is waiting for this reply any more",
  ])
})

test("a successful cycle starts a new run of failure lines, so a repeat after it is written again", async () => {
  const h = scriptedPorts({
    polls: [new Error("down"), new Error("down"), pollResult([]), new Error("down"), CLOSED],
  })
  expect(await run(h.ports)).toBe("closed")
  const first = `lost the connection to Claude Code and is reconnecting in ${BRIDGE_RETRY_BACKOFF_MS} ms: ${UNEXPECTED_FAILURE_CAUSE}`
  const second = `lost the connection to Claude Code and is reconnecting in ${BRIDGE_RETRY_BACKOFF_MS * DOUBLING} ms: ${UNEXPECTED_FAILURE_CAUSE}`
  expect(h.log.reports).toEqual([first, second, first])
})

test("a superseded poll ends the loop without delivering its items", async () => {
  const superseded = toolResult({ ok: true, items: [NOTICE], closed: false, superseded: true })
  const h = scriptedPorts({ polls: [superseded] })
  expect(await run(h.ports)).toBe("superseded")
  expect(h.log.applied).toEqual([])
  expect(h.log.replies).toEqual([])
})

test("a closed queue ends the loop, whether a closed flag or a closed refusal reports it", async () => {
  const flagged = scriptedPorts({ polls: [pollResult([], true)] })
  expect(await run(flagged.ports)).toBe("closed")
  const refused = scriptedPorts({
    polls: [toolResult({ ok: false, reason: "closed", message: "gone" })],
  })
  expect(await run(refused.ports)).toBe("closed")
  expect(refused.log.sleeps).toEqual([])
})

test("a refusal other than closed is retried and never delivers anything", async () => {
  const refusal = toolResult({ ok: false, reason: "unauthorized", message: "bad token" })
  const h = scriptedPorts({ polls: [refusal, CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([])
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.reports[0]).toContain(REFUSED_CAUSES.unauthorized)
  expect(h.log.reports[0]).not.toContain("bad token")
})

test("malformed poll results are retried, and a malformed request delivers nothing", async () => {
  const h = scriptedPorts({
    polls: [
      toolResult({ ok: true, items: "none", closed: false }),
      toolResult({ ok: true, items: [{ id: 7, payload: null }], closed: false }),
      CLOSED,
    ],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([])
  expect(h.log.replies).toEqual([])
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS, BRIDGE_RETRY_BACKOFF_MS * DOUBLING])
})
