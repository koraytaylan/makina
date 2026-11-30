import { expect, test as it } from "bun:test"
import { BRIDGE_POLL_TOOL, BRIDGE_REPLY_TOOL } from "../src/claude/bridgeProtocol.ts"
import {
  parseHostPollResult,
  parseHostReplyResult,
  parseToolPayload,
} from "../src/claude/bridgeReplies.ts"
import { BRIDGE_DENY_MESSAGE, pluginMcpToolName } from "../src/claude/modSupport.ts"
import { ROLE_RULES_VARIABLE } from "../src/claude/roleEnv.ts"
import { MAKINA_PERMISSIONS } from "../src/permissions.ts"
import { CLOSED, NOTICE, pollResult } from "./claudeMcpHarness.ts"
import {
  captureHooks,
  drainStream,
  hookContext,
  passThrough,
  streamPassThrough,
} from "./claudeModLoopHarness.ts"
import { pollUntil } from "./timing.ts"

it("model-origin calls to the bridge tools are denied, while the mod and other tools pass", async () => {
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

it("host_poll results are validated, refusals keep their reason, and unknown shapes throw", () => {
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

it("host_reply results are acked or refused, and tool results carry one JSON text block", () => {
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

it("a role process never starts the bridge loop, reads the main credential, or posts facts", async () => {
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

it("a main chat whose environment cannot be read fails closed and never starts the bridge loop", async () => {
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
