import { expect, test } from "bun:test"
import { BRIDGE_RETRY_BACKOFF_MS } from "../src/claude/bridgeProtocol.ts"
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
import { BACKOFF_SERIES_MS, bridgeToolNamesIn } from "./claudeModLoopFixtures.ts"
import { run, scriptedPorts } from "./claudeModLoopHarness.ts"
import { pollUntil } from "./timing.ts"

/** How many times the bound the over-long error text is, so it must be cut. */
const OVER_CAP_FACTOR = 4
/** Consecutive unreadable polls before the loop stops, the bound modLoop.ts names. */
const MALFORMED_RUN = 3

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
