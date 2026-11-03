import { expect, test } from "bun:test"
import { UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  EFFECT,
  NOTICE,
  pollResult,
  toolResult,
} from "./claudeMcpHarness.ts"
import { run, scriptedPorts } from "./claudeModLoopHarness.ts"

test("an unauthorized reply is not an ack: the effect stays cached and is re-acked under the same server's re-read credential", async () => {
  const refused = toolResult({
    ok: false,
    reason: "unauthorized",
    message: UNAUTHORIZED_MESSAGE,
  })
  const h = scriptedPorts({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [refused],
    tokens: [BRIDGE_TEST_TOKEN, BRIDGE_TEST_TOKEN],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.token)).toEqual([BRIDGE_TEST_TOKEN, BRIDGE_TEST_TOKEN])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.polls.map((args) => args.token)).toEqual([
    BRIDGE_TEST_TOKEN,
    BRIDGE_TEST_TOKEN,
    BRIDGE_TEST_TOKEN,
  ])
  expect(h.log.reports).toEqual([
    "a reply to Makina was not accepted: the connection key is missing or wrong",
  ])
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
