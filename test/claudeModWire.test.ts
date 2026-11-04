import { expect, test } from "bun:test"
import { doublingBackoffMs } from "../src/backoff.ts"
import {
  BRIDGE_POLL_TOOL,
  BRIDGE_REPLY_TOOL,
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_TOKEN_RELATIVE_PATH,
  MAX_BRIDGE_TOKEN_LENGTH,
} from "../src/claude/bridgeProtocol.ts"
import {
  parseHostPollResult,
  parseHostReplyResult,
  parseToolPayload,
} from "../src/claude/bridgeReplies.ts"
import { SUPERSEDED_LOOP_TEXT } from "../src/claude/modBridge.ts"
import { BRIDGE_DENY_MESSAGE, pluginMcpToolName } from "../src/claude/modSupport.ts"
import { ROLE_RULES_VARIABLE } from "../src/claude/roleEnv.ts"
import { PRODUCT_NAME } from "../src/commandText.ts"
import { MAKINA_PERMISSIONS } from "../src/permissions.ts"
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
import {
  captureHooks,
  drainStream,
  hookContext,
  passThrough,
  streamPassThrough,
} from "./claudeModLoopHarness.ts"
import { pollUntil } from "./timing.ts"

test("session.start runs the bridge loop on the plugin server and shows each request", async () => {
  const ctx = hookContext([pollResult([NOTICE]), CLOSED])
  await captureHooks()["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  const delivered = await pollUntil(() => ctx.replies.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(delivered).toBe(true)
  expect(ctx.calls[0]).toMatchObject({ server: "plugin:makina:makina", tool: BRIDGE_POLL_TOOL })
  // The status refresh reads the same credential on its own tick, so the reads may repeat; every
  // read must be the token and no other file.
  expect(new Set(ctx.reads)).toEqual(new Set([`/plugin/root/${BRIDGE_TOKEN_RELATIVE_PATH}`]))
  expect(ctx.replies[0]).toEqual({ id: NOTICE.id, payload: EFFECT, token: BRIDGE_TEST_TOKEN })
  expect(ctx.logs[0]).toBe(`${PRODUCT_NAME}: first`)
  expect(ctx.toasts).toEqual(["first"])
})

test("an empty credential file is reported as a retry, and the loop sends no poll or reply", async () => {
  const hooks = captureHooks()
  const ctx = hookContext([pollResult([NOTICE])], "  \n")
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  const reported = await pollUntil(() => ctx.logs.length > 0, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(reported).toBe(true)
  expect(ctx.logs[0]).toBe(
    `${PRODUCT_NAME}: lost the connection to Claude Code and is reconnecting in ${BRIDGE_RETRY_BACKOFF_MS} ms: the Claude Code connection key file is empty`,
  )
  expect(ctx.calls).toEqual([])
  expect(ctx.replies).toEqual([])
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
})

test("an over-long credential file is refused as a retry, and the loop sends no poll or reply", async () => {
  const hooks = captureHooks()
  const ctx = hookContext([pollResult([NOTICE])], "x".repeat(MAX_BRIDGE_TOKEN_LENGTH + 1))
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  const reported = await pollUntil(() => ctx.logs.length > 0, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(reported).toBe(true)
  expect(ctx.logs[0]).toBe(
    `${PRODUCT_NAME}: lost the connection to Claude Code and is reconnecting in ${BRIDGE_RETRY_BACKOFF_MS} ms: the Claude Code connection key file is longer than ${MAX_BRIDGE_TOKEN_LENGTH} characters`,
  )
  expect(ctx.calls).toEqual([])
  expect(ctx.replies).toEqual([])
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
})

/** Polls a restart test sees: the superseded poll, the restarted loop's poll and its closing poll. */
const RESTART_POLL_COUNT = 3

test("a poll from another caller that supersedes the loop restarts it under a new loop id", async () => {
  const hooks = captureHooks()
  const superseded = toolResult({ ok: true, items: [], closed: false, superseded: true })
  // A fresh id: the mod's dedupe state is process-wide, so NOTICE's id is already acked by earlier tests.
  const ctx = hookContext([superseded, pollResult([{ ...NOTICE, id: "restart-1" }]), CLOSED])
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  const backingOff = await pollUntil(() => ctx.timers.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(backingOff).toBe(true)
  // The restart waits out the first supersede delay before its new poll, so the clock fires it.
  expect(ctx.timers[0]?.ms).toBe(BRIDGE_RETRY_BACKOFF_MS)
  ctx.timers[0]?.fire()
  const delivered = await pollUntil(() => ctx.replies.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(delivered).toBe(true)
  const loopIds = ctx.calls
    .filter((call) => call.tool === BRIDGE_POLL_TOOL)
    .map((call) => call.args.loopId)
  expect(loopIds).toHaveLength(RESTART_POLL_COUNT)
  expect(loopIds[1]).not.toBe(loopIds[0])
  expect(ctx.logs[0]).toBe(`${PRODUCT_NAME}: ${SUPERSEDED_LOOP_TEXT}`)
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
})

/** Restart delays of a three-deep supersede chain: the base delay, then doubled, then doubled again. */
const CHAIN_DEPTH = 3
const THREE_DEEP_CHAIN_DELAYS_MS = Array.from({ length: CHAIN_DEPTH }, (_, index) =>
  doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, index + 1),
)

/** Waits for the next supersede backoff the restart chain schedules, then fires it so the chain restarts. */
async function fireNextRestartBackoff(ctx: ReturnType<typeof hookContext>): Promise<void> {
  const index = ctx.timers.length
  const scheduled = await pollUntil(() => ctx.timers.length > index, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  if (scheduled) {
    ctx.timers[index]?.fire()
  }
}

test("consecutive supersedes without a healthy poll keep doubling the restart delay", async () => {
  const hooks = captureHooks()
  const superseded = toolResult({ ok: true, items: [], closed: false, superseded: true })
  const ctx = hookContext([superseded, superseded, superseded, CLOSED])
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  await fireNextRestartBackoff(ctx)
  await fireNextRestartBackoff(ctx)
  await fireNextRestartBackoff(ctx)
  expect(ctx.timers.map((timer) => timer.ms)).toEqual(THREE_DEEP_CHAIN_DELAYS_MS)
  // The chain's supersedes repeat one line, which is written once for the whole chain.
  expect(ctx.logs.filter((line) => line.endsWith(SUPERSEDED_LOOP_TEXT))).toHaveLength(1)
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
})

test("a restarted loop that completes a poll resets the restart delay for its next supersede", async () => {
  const hooks = captureHooks()
  const superseded = toolResult({ ok: true, items: [], closed: false, superseded: true })
  // Three supersedes accumulate; the third restart then completes a healthy poll before its own supersede.
  const healthy = pollResult([{ ...NOTICE, id: "restart-healthy" }])
  const ctx = hookContext([superseded, superseded, superseded, healthy, superseded, CLOSED])
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  await fireNextRestartBackoff(ctx)
  await fireNextRestartBackoff(ctx)
  await fireNextRestartBackoff(ctx)
  await fireNextRestartBackoff(ctx)
  expect(ctx.timers.map((timer) => timer.ms)).toEqual([
    ...THREE_DEEP_CHAIN_DELAYS_MS,
    BRIDGE_RETRY_BACKOFF_MS,
  ])
  // The healthy poll starts a fresh chain, so its supersede writes the line again.
  expect(ctx.logs.filter((line) => line.endsWith(SUPERSEDED_LOOP_TEXT))).toHaveLength(2)
  const delivered = await pollUntil(() => ctx.replies.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(delivered).toBe(true)
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
})

test("model-origin calls to the bridge tools are denied, while the mod and other tools pass", async () => {
  const hooks = captureHooks()
  const toolCall = (tool: string, origin?: { readonly plugin: string }) => {
    const next = Object.assign((event: unknown) => Promise.resolve(event), { origin })
    return hooks["tool.call"](hookContext([]).$, { tool }, next) as Promise<unknown>
  }
  const bridge = pluginMcpToolName("makina", BRIDGE_POLL_TOOL)
  const modOrigin = { plugin: "makina" }
  const denied = { deny: BRIDGE_DENY_MESSAGE }
  const plan = pluginMcpToolName("makina", MAKINA_PERMISSIONS.plan)
  const cases: [Promise<unknown>, unknown][] = [
    [toolCall(bridge, { plugin: "engine" }), denied],
    [toolCall(pluginMcpToolName("makina", BRIDGE_REPLY_TOOL)), denied],
    [toolCall(bridge, modOrigin), { tool: bridge }],
    [toolCall(plan, { plugin: "engine" }), { tool: plan }],
  ]
  const results = await Promise.all(cases.map(([result]) => result))
  for (const [index, [, expected]] of cases.entries()) {
    expect(results[index]).toEqual(expected)
  }
})

test("host_poll results are validated, refusals keep their reason, and unknown shapes throw", () => {
  expect(parseHostPollResult(parseToolPayload(pollResult([NOTICE])))).toEqual({
    ok: true,
    items: [NOTICE],
    closed: false,
  })
  expect(parseHostPollResult({ ok: false, reason: "unauthorized", message: "bad" })).toEqual({
    ok: false,
    reason: "unauthorized",
    message: "bad",
  })
  const malformed: unknown[] = [
    "text",
    { ok: true, items: "none", closed: false },
    { ok: true, items: [], closed: "no" },
    { ok: true, items: [], closed: false, superseded: false },
    { ok: false, reason: "not-a-reason", message: "x" },
    { ok: true, items: [{ id: 7, payload: null }], closed: false },
  ]
  for (const value of malformed) {
    expect(() => parseHostPollResult(value)).toThrow(TypeError)
  }
})

test("host_reply results are acked or refused, and tool results carry one JSON text block", () => {
  expect(parseHostReplyResult({ ok: true, id: NOTICE.id, status: "already-acked" })).toEqual({
    ok: true,
    id: NOTICE.id,
    status: "already-acked",
  })
  expect(() => parseHostReplyResult({ ok: true, id: NOTICE.id, status: "pending" })).toThrow(
    TypeError,
  )
  expect(() => parseToolPayload({ content: [{ type: "image" }] })).toThrow(TypeError)
  expect(() => parseToolPayload({ content: [{ type: "text", text: "not json" }] })).toThrow(
    "a result whose text is not JSON",
  )
})

/** Bounded window in which a role process would have reached the bridge, had it wrongly started. */
const ROLE_WINDOW_ATTEMPTS = 20
const ROLE_WINDOW_INTERVAL_MS = 2
const ROLE_ENVIRONMENT = { [ROLE_RULES_VARIABLE]: "/state/rules.json" }

test("a role process never starts the bridge loop, reads the main credential, or posts facts", async () => {
  const ctx = hookContext([pollResult([NOTICE]), CLOSED], undefined, ROLE_ENVIRONMENT)
  const hooks = captureHooks()
  await hooks["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  await drainStream(
    hooks["turn.step"](ctx.$, { effort: "high" }, streamPassThrough) as AsyncGenerator<
      unknown,
      unknown,
      undefined
    >,
  )
  await hooks["session.end"](ctx.$, {}, passThrough)
  const reached = await pollUntil(() => ctx.calls.length > 0 || ctx.reads.length > 0, {
    attempts: ROLE_WINDOW_ATTEMPTS,
    intervalMs: ROLE_WINDOW_INTERVAL_MS,
  })
  expect(reached).toBe(false)
  expect(ctx.calls).toEqual([])
  expect(ctx.reads).toEqual([])
  expect(ctx.replies).toEqual([])
})

test("a main chat whose environment cannot be read fails closed and never starts the bridge loop", async () => {
  const ctx = hookContext([pollResult([NOTICE]), CLOSED])
  const unreadable = { ...ctx.$, env: { get: () => Promise.reject(new Error("env unavailable")) } }
  await captureHooks()["session.start"](
    unreadable,
    { cwd: "/work", isInteractive: false },
    passThrough,
  )
  const reached = await pollUntil(() => ctx.calls.length > 0 || ctx.reads.length > 0, {
    attempts: ROLE_WINDOW_ATTEMPTS,
    intervalMs: ROLE_WINDOW_INTERVAL_MS,
  })
  expect(reached).toBe(false)
  expect(ctx.reads).toEqual([])
})
