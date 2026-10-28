import { expect, test } from "bun:test"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_RETRY_BACKOFF_MAX_MS,
  BRIDGE_RETRY_BACKOFF_MS,
  type BridgeJson,
  type HostPollArguments,
  type HostReplyArguments,
  type HostRequest,
} from "../src/claude/bridgeProtocol.ts"
import { type ModLoopExit, type ModLoopPorts, runModLoop } from "../src/claude/modLoop.ts"
import { type Json, MOD_TEST_TOKEN, POLL_ATTEMPTS, toolResult } from "./claudeMcpHarness.ts"
import { pollUntil, within } from "./timing.ts"

const LOOP_TIMEOUT_MS = 5000
const POLL_INTERVAL_MS = 2
const LOOP_ID = "loop-under-test"
const EFFECT: BridgeJson = { handledBy: "makina-mod", kind: "notice" }
const NOTICE: HostRequest = {
  id: "boot-1",
  kind: "notice",
  payload: { text: "first" },
  enqueuedAt: 1,
}
const SECOND: HostRequest = { ...NOTICE, id: "boot-2", payload: { text: "second" } }
const FAILURE_COUNT = 7
const DOUBLING = 2
/** Backoff sleeps after each consecutive poll failure: doubling from the base, then capped. */
const BACKOFF_SERIES_MS = Array.from({ length: FAILURE_COUNT }, (_, index) =>
  Math.min(BRIDGE_RETRY_BACKOFF_MS * DOUBLING ** index, BRIDGE_RETRY_BACKOFF_MAX_MS),
)

const pollResult = (items: readonly HostRequest[], closed = false): Json =>
  toolResult({ ok: true, items, closed })
const replyResult = (id: string): Json => toolResult({ ok: true, id, status: "acked" })
const CLOSED = pollResult([], true)

/** A value resolves a scripted step; an Error rejects it. */
function settle(step: unknown): Promise<unknown> {
  if (step instanceof Error) {
    return Promise.reject(step)
  }
  return Promise.resolve(step)
}

interface Script {
  readonly polls: readonly unknown[]
  readonly replies?: readonly unknown[]
  readonly applyFailures?: number
  readonly tokenFailures?: number
  /** Credentials the file holds on successive reads; past the list the bridge token is served. */
  readonly tokens?: readonly string[]
}

/** Scripted ports; past the poll script the queue reports closed, so every loop ends. */
function harness(script: Script) {
  const polls = [...script.polls]
  const replyScript = [...(script.replies ?? [])]
  let applyFailures = script.applyFailures ?? 0
  let tokenFailures = script.tokenFailures ?? 0
  const tokens = [...(script.tokens ?? [])]
  const log = {
    polls: [] as HostPollArguments[],
    replies: [] as HostReplyArguments[],
    applied: [] as HostRequest[],
    reports: [] as string[],
    sleeps: [] as number[],
    tokenReads: 0,
  }
  const ports: ModLoopPorts = {
    poll: (args) => {
      log.polls.push(args)
      return settle(polls.shift() ?? CLOSED)
    },
    reply: (args) => {
      log.replies.push(args)
      return settle(replyScript.shift() ?? replyResult(args.id))
    },
    apply: (request) => {
      if (applyFailures > 0) {
        applyFailures -= 1
        throw new Error("effect failed")
      }
      log.applied.push(request)
      return EFFECT
    },
    sleep: (ms) => {
      log.sleeps.push(ms)
      return Promise.resolve()
    },
    readToken: () => {
      log.tokenReads += 1
      if (tokenFailures > 0) {
        tokenFailures -= 1
        return Promise.reject(new Error("credential missing"))
      }
      return Promise.resolve(tokens.shift() ?? MOD_TEST_TOKEN)
    },
    report: (message) => {
      log.reports.push(message)
    },
  }
  return { ports, log }
}

function run(ports: ModLoopPorts, controller = new AbortController()): Promise<ModLoopExit> {
  return within(
    runModLoop({ loopId: LOOP_ID, ports, signal: controller.signal }),
    "mod loop",
    LOOP_TIMEOUT_MS,
  )
}

test("each request is applied once, acked with the effect payload, and the closed queue ends the loop", async () => {
  const h = harness({ polls: [pollResult([NOTICE, SECOND]), CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE, SECOND])
  expect(h.log.replies).toEqual([
    { id: NOTICE.id, payload: EFFECT, token: MOD_TEST_TOKEN },
    { id: SECOND.id, payload: EFFECT, token: MOD_TEST_TOKEN },
  ])
  expect(h.log.polls[0]).toEqual({
    waitMs: BRIDGE_POLL_WAIT_MS,
    loopId: LOOP_ID,
    token: MOD_TEST_TOKEN,
  })
})

test("a lost reply is redelivered and re-acked without applying the effect twice", async () => {
  const h = harness({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [new Error("socket reset"), replyResult(NOTICE.id)],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.reports[0]).toContain("socket reset")
})

test("a failed effect is never acked and is retried on the next poll", async () => {
  const h = harness({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    applyFailures: 1,
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies).toHaveLength(1)
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
})

test("an id acked earlier is skipped when the server delivers it again", async () => {
  const h = harness({ polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toHaveLength(1)
  expect(h.log.replies).toHaveLength(1)
})

test("consecutive poll failures back off, doubling to the cap", async () => {
  const failures = BACKOFF_SERIES_MS.map(() => new Error("transport down"))
  const h = harness({ polls: [...failures, CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual(BACKOFF_SERIES_MS)
})

test("a successful poll resets the failure count", async () => {
  const h = harness({
    polls: [new Error("down"), new Error("down"), pollResult([]), new Error("down"), CLOSED],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual([
    BRIDGE_RETRY_BACKOFF_MS,
    BRIDGE_RETRY_BACKOFF_MS * DOUBLING,
    BRIDGE_RETRY_BACKOFF_MS,
  ])
})

test("a superseded poll ends the loop without delivering its items", async () => {
  const superseded = toolResult({ ok: true, items: [NOTICE], closed: false, superseded: true })
  const h = harness({ polls: [superseded] })
  expect(await run(h.ports)).toBe("superseded")
  expect(h.log.applied).toEqual([])
  expect(h.log.replies).toEqual([])
})

test("a closed queue ends the loop, whether a closed flag or a closed refusal reports it", async () => {
  const flagged = harness({ polls: [pollResult([], true)] })
  expect(await run(flagged.ports)).toBe("closed")
  const refused = harness({ polls: [toolResult({ ok: false, reason: "closed", message: "gone" })] })
  expect(await run(refused.ports)).toBe("closed")
  expect(refused.log.sleeps).toEqual([])
})

test("a refusal other than closed is retried and never delivers anything", async () => {
  const refusal = toolResult({ ok: false, reason: "unauthorized", message: "bad token" })
  const h = harness({ polls: [refusal, CLOSED] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([])
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.reports[0]).toContain("unauthorized")
})

test("malformed poll results are retried, and an unknown request kind delivers nothing", async () => {
  const h = harness({
    polls: [
      toolResult({ ok: true, items: "none", closed: false }),
      toolResult({ ok: true, items: [{ ...NOTICE, kind: "unknown-kind" }], closed: false }),
      CLOSED,
    ],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([])
  expect(h.log.replies).toEqual([])
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS, BRIDGE_RETRY_BACKOFF_MS * DOUBLING])
})

test("a refused reply is reported, and the item is not applied or acked again", async () => {
  const refused = toolResult({ ok: false, reason: "cancelled", message: "request was cancelled" })
  const h = harness({ polls: [pollResult([NOTICE]), CLOSED], replies: [refused] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toHaveLength(1)
  expect(h.log.replies).toHaveLength(1)
  expect(h.log.reports[0]).toContain("cancelled")
})

test("a missing credential is retried until it can be read", async () => {
  const h = harness({ polls: [pollResult([]), CLOSED], tokenFailures: 1 })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.sleeps).toEqual([BRIDGE_RETRY_BACKOFF_MS])
  expect(h.log.tokenReads).toBe(2)
  expect(h.log.polls.every((args) => args.token === MOD_TEST_TOKEN)).toBe(true)
})

test("an aborted loop returns before its first poll", async () => {
  const controller = new AbortController()
  controller.abort()
  const h = harness({ polls: [CLOSED] })
  expect(await run(h.ports, controller)).toBe("aborted")
  expect(h.log.polls).toEqual([])
})

test("an abort during a backoff sleep ends the loop instead of polling again", async () => {
  const controller = new AbortController()
  const h = harness({ polls: [new Error("down"), CLOSED] })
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
    message: "bridge token missing or wrong",
  })
  const h = harness({ polls: [refused, CLOSED], tokens: ["stale-token", "rotated-token"] })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.polls.map((args) => args.token)).toEqual(["stale-token", "rotated-token"])
  expect(h.log.tokenReads).toBe(2)
})

test("an unauthorized reply is not an ack: the effect stays cached and is re-acked under the re-read credential", async () => {
  const refused = toolResult({
    ok: false,
    reason: "unauthorized",
    message: "bridge token missing or wrong",
  })
  const h = harness({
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
  const cancelled = toolResult({ ok: false, reason: "cancelled", message: "request was cancelled" })
  const h = harness({
    polls: [pollResult([NOTICE]), pollResult([NOTICE]), CLOSED],
    replies: [cancelled],
  })
  expect(await run(h.ports)).toBe("closed")
  expect(h.log.applied).toEqual([NOTICE])
  expect(h.log.replies.map((reply) => reply.payload)).toEqual([EFFECT, EFFECT])
  expect(h.log.tokenReads).toBe(1)
})
