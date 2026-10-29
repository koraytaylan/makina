import { expect, test } from "bun:test"
import {
  BRIDGE_RETRY_BACKOFF_MS,
  BRIDGE_TOKEN_RELATIVE_PATH,
  MAX_BRIDGE_TOKEN_LENGTH,
} from "../src/claude/bridgeProtocol.ts"
import {
  parseHostPollResult,
  parseHostReplyResult,
  parseToolPayload,
} from "../src/claude/bridgeReplies.ts"
import type { ModHookContext, ModOn } from "../src/claude/modTypes.js"
import { register } from "../src/claude/register.ts"
import {
  BRIDGE_TEST_TOKEN,
  CLOSED,
  EFFECT,
  type Json,
  NOTICE,
  POLL_ATTEMPTS,
  POLL_INTERVAL_MS,
  pollResult,
  toolResult,
} from "./claudeMcpHarness.ts"
import { pollUntil } from "./timing.ts"

/** Scripted MCP, clock, UI and file services for register's hooks, recording every call. */
function hookContext(polls: readonly Json[], credentialFile = `${BRIDGE_TEST_TOKEN}\n`) {
  const queue = [...polls]
  const calls: { readonly server: string; readonly tool: string; readonly args: Json }[] = []
  const replies: Json[] = []
  const logs: string[] = []
  const timers: { readonly ms: number; cancelled: boolean }[] = []
  const reads: string[] = []
  const $ = {
    plugin: { name: "makina", root: "/plugin/root" },
    clock: {
      after: (ms: number) => {
        const timer = { ms, cancelled: false }
        timers.push(timer)
        return {
          cancel: () => {
            timer.cancelled = true
          },
        }
      },
    },
    mcp: {
      call: (server: string, tool: string, args: Json) => {
        calls.push({ server, tool, args })
        if (tool === "host_reply") {
          replies.push(args)
          return Promise.resolve(toolResult({ ok: true, id: String(args.id), status: "acked" }))
        }
        return Promise.resolve(queue.shift() ?? CLOSED)
      },
    },
    ui: {
      log: (text: string) => {
        logs.push(text)
      },
    },
    fs: {
      read: (path: string) => {
        reads.push(path)
        return Promise.resolve(credentialFile)
      },
    },
  }
  return { $: $ as unknown as ModHookContext, calls, replies, logs, timers, reads }
}

/** Captures the session hooks register wires, keyed by event name. */
function captureHooks(): Record<string, (...args: unknown[]) => unknown> {
  const handlers: Record<string, (...args: unknown[]) => unknown> = {}
  const on = (event: string, handler: (...args: unknown[]) => unknown) => {
    handlers[event] = handler
  }
  register(on as unknown as ModOn)
  return handlers
}

const passThrough = (event: unknown) => event

test("session.start runs the bridge loop on the plugin server and shows each request", async () => {
  const ctx = hookContext([pollResult([NOTICE]), CLOSED])
  await captureHooks()["session.start"](ctx.$, { cwd: "/work", isInteractive: false }, passThrough)
  const delivered = await pollUntil(() => ctx.replies.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(delivered).toBe(true)
  expect(ctx.calls[0]).toMatchObject({ server: "plugin:makina:makina", tool: "host_poll" })
  expect(ctx.reads).toEqual([`/plugin/root/${BRIDGE_TOKEN_RELATIVE_PATH}`])
  expect(ctx.replies[0]).toEqual({ id: NOTICE.id, payload: EFFECT, token: BRIDGE_TEST_TOKEN })
  expect(ctx.logs[0]).toBe(`makina request boot-1: {"text":"first"}`)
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
    `makina: bridge loop retrying in ${BRIDGE_RETRY_BACKOFF_MS} ms: bridge credential file is empty`,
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
    `makina: bridge loop retrying in ${BRIDGE_RETRY_BACKOFF_MS} ms: bridge credential file is longer than ${MAX_BRIDGE_TOKEN_LENGTH} characters`,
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
  const delivered = await pollUntil(() => ctx.replies.length === 1, {
    attempts: POLL_ATTEMPTS,
    intervalMs: POLL_INTERVAL_MS,
  })
  expect(delivered).toBe(true)
  const loopIds = ctx.calls
    .filter((call) => call.tool === "host_poll")
    .map((call) => call.args.loopId)
  expect(loopIds).toHaveLength(RESTART_POLL_COUNT)
  expect(loopIds[1]).not.toBe(loopIds[0])
  expect(ctx.logs[0]).toBe("makina: bridge loop superseded by another poll; restarting")
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
})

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
    tool: "host_poll",
    args: { waitMs: 0, loopId: ctx.calls[1]?.args.loopId, token: BRIDGE_TEST_TOKEN },
  })
  expect(ctx.calls[1]?.args.loopId).not.toBe(ctx.calls[0]?.args.loopId)
})

test("model-origin calls to the bridge tools are denied, while the mod and other tools pass", async () => {
  const hooks = captureHooks()
  const toolCall = (tool: string, origin?: { readonly plugin: string }) => {
    const next = Object.assign((event: unknown) => Promise.resolve(event), { origin })
    return hooks["tool.call"](hookContext([]).$, { tool }, next) as Promise<unknown>
  }
  const bridge = "mcp__plugin_makina_makina__host_poll"
  const modOrigin = { plugin: "makina" }
  const denied = { deny: "This is an internal makina bridge tool reserved for the makina mod." }
  const cases: [Promise<unknown>, unknown][] = [
    [toolCall(bridge, { plugin: "engine" }), denied],
    [toolCall("mcp__plugin_makina_makina__host_reply"), denied],
    [toolCall(bridge, modOrigin), { tool: bridge }],
    [
      toolCall("mcp__plugin_makina_makina__makina_plan", { plugin: "engine" }),
      { tool: "mcp__plugin_makina_makina__makina_plan" },
    ],
  ]
  const results = await Promise.all(cases.map(([result]) => result))
  for (const [index, [, expected]] of cases.entries()) {
    expect(results[index]).toEqual(expected)
  }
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
  expect(ctx.timers[0]).toEqual({ ms: BRIDGE_RETRY_BACKOFF_MS, cancelled: false })
  await hooks["session.end"](ctx.$, { reason: "other" }, passThrough)
  expect(ctx.timers[0].cancelled).toBe(true)
  expect(ctx.logs.some((line) => line.includes("bridge loop stopped"))).toBe(false)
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
    SyntaxError,
  )
})
