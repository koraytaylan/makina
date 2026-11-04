import { expect, test } from "bun:test"
import { BRIDGE_POLL_TOOL, BRIDGE_RETRY_BACKOFF_MS } from "../src/claude/bridgeProtocol.ts"
import { REFUSED_CAUSES } from "../src/claude/modLoopDelivery.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  toolResult,
} from "./claudeMcpHarness.ts"
import { captureHooks, hookContext, passThrough } from "./claudeModLoopHarness.ts"
import { pollUntil } from "./timing.ts"

test("session.end settles the held poll with a zero-wait poll under a new loop id", async () => {
  const hooks = captureHooks()
  const ctx = hookContext([CLOSED])
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  await pollUntil(() => ctx.calls.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
  const settled = await pollUntil(() => ctx.calls.length === 2, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(settled).toBe(true)
  expect(ctx.calls[1]).toEqual({
    server: "plugin:makina:makina",
    tool: BRIDGE_POLL_TOOL,
    args: { waitMs: 0, loopId: ctx.calls[1]?.args.loopId, token: BRIDGE_TEST_TOKEN },
  })
  expect(ctx.calls[1]?.args.loopId).not.toBe(ctx.calls[0]?.args.loopId)
})

test("a failed session-end settle is reported on the transcript", async () => {
  const hooks = captureHooks()
  const ctx = hookContext([CLOSED])
  // The held loop's poll answers first; the settle's zero-wait poll then fails.
  const answer = ctx.$.mcp.call
  ctx.$.mcp.call = (server, tool, args) => {
    if (ctx.calls.length === 0) {
      return answer(server, tool, args)
    }
    return Promise.reject(new Error("transport gone"))
  }
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  await pollUntil(() => ctx.calls.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
  await pollUntil(() => ctx.logs.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(ctx.logs).toEqual([
    `${PRODUCT_NAME}: could not close the connection to Claude Code as the session closed: an unexpected error occurred`,
  ])
})

test("a refused session-end settle is reported on the transcript with its plain cause", async () => {
  const hooks = captureHooks()
  const refused = toolResult({
    ok: false,
    reason: "invalid-arguments",
    message: "refused: host_poll arguments invalid-arguments",
  })
  const ctx = hookContext([CLOSED, refused])
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  await pollUntil(() => ctx.calls.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
  await pollUntil(() => ctx.logs.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(ctx.calls).toHaveLength(2)
  expect(ctx.logs).toEqual([
    `${PRODUCT_NAME}: could not close the connection to Claude Code as the session closed: ${REFUSED_CAUSES["invalid-arguments"]}`,
  ])
})

test("a poll that fails after session end is the teardown, not a retry", async () => {
  const hooks = captureHooks()
  const ctx = hookContext([])
  let rejectHeld = (_error: Error): void => undefined
  let held = false
  const answer = ctx.$.mcp.call
  ctx.$.mcp.call = (server, tool, args) => {
    if (held) {
      return answer(server, tool, args)
    }
    held = true
    return new Promise((_, reject) => {
      rejectHeld = reject
    })
  }
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  await pollUntil(() => held, { attempts: POLL_ATTEMPTS, intervalMs: POLL_INTERVAL_MS })
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
  rejectHeld(new Error("no session is bound in this process"))
  // The loop's catch runs within this bounded wait; a report would show as a log line.
  await pollUntil(() => ctx.logs.length > 0, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(ctx.logs).toEqual([])
  expect(ctx.timers).toEqual([])
})

test("session.end cancels a pending backoff timer and stops the loop silently", async () => {
  const hooks = captureHooks()
  const ctx = hookContext([])
  ctx.$.mcp.call = () => Promise.reject(new Error("down"))
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  const sleeping = await pollUntil(() => ctx.timers.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(sleeping).toBe(true)
  expect(ctx.timers[0]).toMatchObject({ ms: BRIDGE_RETRY_BACKOFF_MS, cancelled: false })
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
  expect(ctx.timers[0].cancelled).toBe(true)
  expect(
    ctx.logs.some((line) => line.includes("lost the connection to Claude Code and stopped")),
  ).toBe(false)
})
