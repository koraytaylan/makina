import { expect, test } from "bun:test"
import { BRIDGE_RETRY_BACKOFF_MS } from "../src/claude/bridgeProtocol.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  EFFECT,
  NOTICE,
  pollResult,
  toolResult,
} from "./claudeMcpHarness.ts"
import { bridgeToolNamesIn } from "./claudeModLoopFixtures.ts"
import { replyResult, run, scriptedPorts } from "./claudeModLoopHarness.ts"

test("a refused reply is reported, and the item is not applied or acked again", async () => {
  const refused = toolResult({
    ok: false,
    reason: "unknown-id",
    message: "no queued request has this id",
  })
  const h = scriptedPorts({ polls: [pollResult([NOTICE]), CLOSED], replies: [refused] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toHaveLength(1)
  expect(h.log.replies).toHaveLength(1)
  expect(h.log.reports).toEqual([
    "a reply to Makina was not accepted: no request is waiting for this reply any more",
  ])
  expect(h.log.reports[0]).not.toContain("no queued request has this id")
  expect(h.log.reports[0]).not.toContain("unknown-id")
  expect(bridgeToolNamesIn(h.log.reports[0])).toEqual([])
})

test("a refused reply fails its cycle into backoff, so the redelivered item waits before its next poll", async () => {
  const refused = toolResult({
    ok: false,
    reason: "unknown-id",
    message: "no queued request has this id",
  })
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [refused, replyResult(NOTICE.id)],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.reports).toEqual([
    "a reply to Makina was not accepted: no request is waiting for this reply any more",
  ])
  expect(h.log.reports[0]).not.toContain("lost the connection")
})

test("a request that fails to apply after an answered poll is reported as an apply failure, never a lost connection", async () => {
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    applyFailures: 1,
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.reports).toEqual([
    `Makina could not apply a request from Claude Code: ${UNEXPECTED_FAILURE_CAUSE}`,
  ])
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT])
})

test("an answered host_reply that cannot be read is reported as an unreadable reply, never a lost connection", async () => {
  const unreadable = toolResult({ ok: true, id: NOTICE.id, status: "queued" })
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [unreadable, replyResult(NOTICE.id)],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.reports).toHaveLength(1)
  expect(h.log.reports[0]?.startsWith("Makina could not read a reply from Claude Code: ")).toBe(
    true,
  )
  expect(h.log.reports[0]).not.toContain("lost the connection")
})

test("an unauthorized reply backs off and makina reads the credential file again before redelivering", async () => {
  const unauthorized = toolResult({ ok: false, reason: "unauthorized", message: "bad token" })
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [unauthorized, replyResult(NOTICE.id)],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.tokenReads).toBe(2)
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.reports).toEqual([
    "a reply to Makina was not accepted: the connection key is missing or wrong",
  ])
  expect(bridgeToolNamesIn(h.log.reports[0])).toEqual([])
})

test("a missing credential is retried until it can be read", async () => {
  const h = scriptedPorts({ polls: [pollResult([]), CLOSED], tokenFailures: 1 })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.tokenReads).toBe(2)
  expect(h.log.polls.every((args) => args.token === BRIDGE_TEST_TOKEN)).toBe(true)
})
