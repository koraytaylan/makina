import { expect, test } from "bun:test"
import { RETRY_BACKOFF_CEILING_MS } from "../src/backoff.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_TOOL_NAMES,
  type HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import {
  MAX_REPORTED_ERROR_CHARACTERS,
  type ModLoopPorts,
  newDeliveryState,
  REFUSED_CAUSES,
} from "../src/claude/modLoopDelivery.ts"
import { UNAUTHORIZED_MESSAGE } from "../src/claude/roleRegistry.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  EFFECT,
  NOTICE,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  pollResult,
  toolResult,
} from "./claudeMcpHarness.ts"
import { LOOP_ID, replyResult, run, scriptedPorts } from "./claudeModLoopHarness.ts"
import { pollUntil } from "./timing.ts"

const SECOND: HostRequest = { ...NOTICE, id: "boot-2", payload: { text: "second" } }
const FAILURE_COUNT = 7
const DOUBLING = 2
/** How many times the bound the over-long error text is, so it must be cut. */
const OVER_CAP_FACTOR = 4
/** Consecutive unreadable polls before the loop stops, the bound modLoop.ts names. */
const MALFORMED_RUN = 3
/** Backoff sleeps after each consecutive poll failure: doubling from the base, then capped. */
const BACKOFF_SERIES_MS = Array.from({ length: FAILURE_COUNT }, (_, index) =>
  Math.min(BRIDGE_RETRY_BACKOFF_MS * DOUBLING ** index, RETRY_BACKOFF_CEILING_MS),
)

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

/** The backoff delay after each of `count` consecutive failures, doubling from the base and capped. */
function backoffSeriesMs(count: number): number[] {
  return Array.from({ length: count }, (_, index) =>
    Math.min(BRIDGE_RETRY_BACKOFF_MS * DOUBLING ** index, RETRY_BACKOFF_CEILING_MS),
  )
}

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

/** The internal bridge tool names a transcript line spells, which the person never calls. */
function bridgeToolNamesIn(text: string | undefined): string[] {
  return BRIDGE_TOOL_NAMES.filter((name) => (text ?? "").includes(name))
}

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

test("an aborted loop returns before its first poll", async () => {
  const controller = new AbortController()
  controller.abort()
  const h = scriptedPorts({ polls: [CLOSED] })
  expect(await run(h.ports, controller)).toBe("aborted")
  expect(h.log.polls).toEqual([])
})

test("an abort during a backoff sleep ends the loop instead of polling again", async () => {
  const controller = new AbortController()
  const h = scriptedPorts({ polls: [new Error("down"), CLOSED] })
  const ports: ModLoopPorts = {
    ...h.ports,
    sleep: (ms, signal) => {
      h.log.sleeps.push(ms)
      return new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true })
      })
    },
  }
  const running = run(ports, controller)
  const sleeping = await pollUntil(() => h.log.sleeps.length > 0, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(sleeping).toBe(true)
  controller.abort()
  expect(await running).toBe("aborted")
  expect(h.log.polls).toHaveLength(1)
})

test("an unauthorized poll makes the loop read the credential file again before its next poll", async () => {
  const refused = toolResult({
    ok: false,
    reason: "unauthorized",
    message: UNAUTHORIZED_MESSAGE,
  })
  const h = scriptedPorts({ polls: [refused, CLOSED], tokens: ["stale-token", "rotated-token"] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.polls.map((args) => args.token)).toEqual(["stale-token", "rotated-token"])
  expect(h.log.tokenReads).toBe(2)
  expect(h.log.reports[0]).toContain(
    "Claude Code refused the connection check: the connection key is missing or wrong",
  )
  expect(bridgeToolNamesIn(h.log.reports[0])).toEqual([])
})

test("a host_poll refused for its arguments reports its plain cause, never the tool name or reason code", async () => {
  const refused = toolResult({
    ok: false,
    reason: "invalid-arguments",
    message: "refused: host_poll arguments invalid-arguments",
  })
  const h = scriptedPorts({ polls: [refused, CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.reports[0]).toContain(
    `Claude Code refused the connection check: ${REFUSED_CAUSES["invalid-arguments"]}`,
  )
  expect(h.log.reports[0]).not.toContain("invalid-arguments")
  expect(h.log.reports[0]).not.toContain("refused:")
  expect(bridgeToolNamesIn(h.log.reports[0])).toEqual([])
})

test("an answered poll that is refused or unreadable is reported as its cause, never as a lost connection", async () => {
  const refused = toolResult({
    ok: false,
    reason: "invalid-arguments",
    message: "refused: host_poll arguments invalid-arguments",
  })
  const unreadable = {
    content: [
      { type: "text", text: "Error: result (64496 characters) exceeds maximum allowed tokens." },
    ],
    isError: true,
  }
  const h = scriptedPorts({ polls: [refused, unreadable, CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.reports).toHaveLength(2)
  expect(h.log.reports[0]).toBe(
    `Claude Code refused the connection check: ${REFUSED_CAUSES["invalid-arguments"]}`,
  )
  expect(h.log.reports[1]?.startsWith("Claude Code sent a reply that could not be read: ")).toBe(
    true,
  )
  expect(h.log.reports[1]).not.toContain("MCP")
  for (const report of h.log.reports) {
    expect(report).not.toContain("lost the connection")
  }
})

test("a run of unreadable host_poll replies stops the loop with one report, not an endless retry", async () => {
  const overLimit = {
    content: [
      { type: "text", text: "Error: result (64496 characters) exceeds maximum allowed tokens." },
    ],
    isError: true,
  }
  const h = scriptedPorts({ polls: [overLimit, overLimit, overLimit, CLOSED] })
  expect(await run(h.ports)).toBe("malformed")
  expect(h.log.polls).toHaveLength(MALFORMED_RUN)
  expect(h.log.sleeps).toEqual(BACKOFF_SERIES_MS.slice(0, MALFORMED_RUN - 1))
  expect(h.log.reports.at(-1)).toContain("reload the plugin to reconnect")
  expect(bridgeToolNamesIn(h.log.reports.at(-1))).toEqual([])
})

test("a loop under a new bridge credential clears the dedupe state, so a restarted server's ids are applied afresh", async () => {
  const RestartedToken = "restarted-bridge-token"
  const delivery = newDeliveryState()
  const first = scriptedPorts({ polls: [pollResult([NOTICE]), CLOSED] })
  expect(await run(first.ports, new AbortController(), delivery)).toBe("closed")
  expect(first.log.applied).toEqual([NOTICE])
  const restarted = scriptedPorts({
    polls: [pollResult([NOTICE]), CLOSED],
    tokens: [RestartedToken],
  })
  expect(await run(restarted.ports, new AbortController(), delivery)).toBe("closed")
  expect(restarted.log.applied).toEqual([NOTICE])
  expect(restarted.log.replies).toEqual([{ id: NOTICE.id, payload: EFFECT, token: RestartedToken }])
})

test("a successor loop sharing the delivery state re-acks an item the first loop applied, never re-applying it", async () => {
  const delivery = newDeliveryState()
  const first = scriptedPorts({
    polls: [pollResult([NOTICE]), CLOSED],
    replies: [new Error("socket reset")],
  })
  expect(await run(first.ports, new AbortController(), delivery)).toBe("closed")
  expect(first.log.applied).toEqual([NOTICE])
  const successor = scriptedPorts({ polls: [pollResult([NOTICE]), CLOSED] })
  expect(await run(successor.ports, new AbortController(), delivery)).toBe("closed")
  expect(successor.log.applied).toEqual([])
  expect(successor.log.replies).toEqual([
    { id: NOTICE.id, payload: EFFECT, token: BRIDGE_TEST_TOKEN },
  ])
})

test("a retry report names a failure in plain words, never its raw text, however long", async () => {
  const longError = "e".repeat(MAX_REPORTED_ERROR_CHARACTERS * OVER_CAP_FACTOR)
  const h = scriptedPorts({ polls: [new Error(longError), CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  const report = h.log.reports[0] ?? ""
  expect(report).toBe(
    `lost the connection to Claude Code and is reconnecting in ${BRIDGE_RETRY_BACKOFF_MS} ms: ${UNEXPECTED_FAILURE_CAUSE}`,
  )
  expect(report).not.toContain("eeee")
})
