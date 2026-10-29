import { expect, test } from "bun:test"
import { CLOSED, EFFECT, NOTICE, pollResult, toolResult } from "./claudeMcpHarness.ts"
import { run, scriptedPorts } from "./claudeModLoopHarness.ts"

test("an unauthorized reply is not an ack: the effect stays cached and is re-acked under the re-read credential", async () => {
  const refused = toolResult({
    ok: false,
    reason: "unauthorized",
    message: "bridge token missing or wrong",
  })
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [refused],
    tokens: ["stale-token", "rotated-token"],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.token)).toEqual(["stale-token", "rotated-token"])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.polls.map((args) => args.token)).toEqual([
    "stale-token",
    "rotated-token",
    "rotated-token",
  ])
  expect(h.log.reports[0]).toContain("unauthorized")
})

test("a refused reply that is not a credential refusal keeps the item for redelivery under the same credential", async () => {
  const unknown = toolResult({
    ok: false,
    reason: "unknown-id",
    message: "no queued request has this id",
  })
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [unknown],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.tokenReads).toBe(1)
})
