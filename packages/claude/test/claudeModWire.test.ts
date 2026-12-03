import { expect, test } from "bun:test"
import { MAKINA_PERMISSIONS } from "@makina/core/permissions.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { BRIDGE_HELLO_TOOL, MAX_ENGINE_PATH_CHARACTERS } from "../src/bridgeProtocol.ts"
import {
  parseHostHelloResult,
  parseHostReplyResult,
  parsePushedRequest,
  parseToolPayload,
} from "../src/bridgeReplies.ts"
import { BRIDGE_DENY_MESSAGE, pluginMcpToolName } from "../src/modSupport.ts"
import { ROLE_RULES_VARIABLE } from "../src/roleEnv.ts"
import { ENGINE_TEST_ENDPOINT } from "./claudeFakeEngine.ts"
import { NOTICE } from "./claudeMcpHarness.ts"
import {
  captureHooks,
  drainStream,
  hookContext,
  passThrough,
  streamPassThrough,
} from "./claudeModLoopHarness.ts"

test("model-origin calls to host_hello are denied, while the mod's own call and other tools pass", async () => {
  const hooks = captureHooks()
  const toolCall = (tool: string, origin?: { readonly plugin: string }) => {
    const next = Object.assign((event: unknown) => Promise.resolve(event), { origin })
    return hooks["tool.call"](hookContext().$, { tool }, next) as Promise<unknown>
  }
  const hello = pluginMcpToolName("makina", BRIDGE_HELLO_TOOL)
  const modOrigin = { plugin: "makina" }
  const denied = { deny: BRIDGE_DENY_MESSAGE }
  const plan = pluginMcpToolName("makina", MAKINA_PERMISSIONS.plan)
  const cases: [Promise<unknown>, unknown][] = [
    [toolCall(hello, { plugin: "engine" }), denied],
    [toolCall(hello), denied],
    [toolCall(hello, modOrigin), { tool: hello }],
    [toolCall(plan, { plugin: "engine" }), { tool: plan }],
  ]
  const results = await Promise.all(cases.map(([result]) => result))
  for (const [index, [, expected]] of cases.entries()) {
    expect(results[index]).toEqual(expected)
  }
})

test("a pushed request is validated down to its id and payload, and any other line throws", () => {
  expect(parsePushedRequest(JSON.stringify(NOTICE))).toEqual(NOTICE)
  expect(parsePushedRequest(JSON.stringify({ ...NOTICE, extra: "dropped" }))).toEqual(NOTICE)
  const malformed = [
    "",
    "text",
    "[]",
    JSON.stringify({ id: 7, payload: null }),
    JSON.stringify({ id: "bad id", payload: null }),
    JSON.stringify({ id: NOTICE.id }),
  ]
  for (const line of malformed) {
    expect(() => parsePushedRequest(line)).toThrow("a request in an unexpected shape")
  }
})

test("host_hello's answer is two absolute paths, and anything else throws before either is used", () => {
  const hello = { ok: true as const, ...ENGINE_TEST_ENDPOINT }
  expect(parseHostHelloResult(hello)).toEqual(hello)
  const malformed: unknown[] = [
    "text",
    { ok: true, socket: ENGINE_TEST_ENDPOINT.socket },
    { ...hello, socket: "relative/s" },
    { ...hello, credential: "" },
    { ...hello, credential: 7 },
    { ...hello, socket: `/${"x".repeat(MAX_ENGINE_PATH_CHARACTERS)}` },
  ]
  for (const value of malformed) {
    expect(() => parseHostHelloResult(value)).toThrow("a result in an unexpected shape")
  }
  expect(() =>
    parseHostHelloResult({ ok: false, reason: "closed", message: "the engine is unloading" }),
  ).toThrow("the engine is unloading")
})

test("host_reply results are acked or refused, and tool results carry one JSON text block", () => {
  expect(parseHostReplyResult({ ok: true, id: NOTICE.id, status: "already-acked" })).toEqual({
    ok: true,
    id: NOTICE.id,
    status: "already-acked",
  })
  expect(parseHostReplyResult({ ok: false, reason: "unknown-id", message: "gone" })).toEqual({
    ok: false,
    reason: "unknown-id",
    message: "gone",
  })
  expect(() => parseHostReplyResult({ ok: true, id: NOTICE.id, status: "pending" })).toThrow(
    TypeError,
  )
  expect(() => parseHostReplyResult({ ok: false, reason: "not-a-reason", message: "x" })).toThrow(
    TypeError,
  )
  expect(() => parseToolPayload({ content: [{ type: "image" }] })).toThrow(TypeError)
  expect(() => parseToolPayload({ content: [{ type: "text", text: "not json" }] })).toThrow(
    "a result whose text is not JSON",
  )
})

/** Bounded window in which a role process would have reached the engine server, had it wrongly tried. */
const ROLE_WINDOW_ATTEMPTS = 20
const ROLE_WINDOW_INTERVAL_MS = 2
const ROLE_ENVIRONMENT = { [ROLE_RULES_VARIABLE]: "/state/rules.json" }

/** Whether anything of `ctx` reached for the engine server within the window. */
function reachedEngine(ctx: ReturnType<typeof hookContext>): Promise<boolean> {
  return pollUntil(
    () =>
      ctx.calls.length > 0 ||
      ctx.reads.length > 0 ||
      ctx.engine.attaches.length > 0 ||
      ctx.engine.hellos.count > 0,
    { attempts: ROLE_WINDOW_ATTEMPTS, intervalMs: ROLE_WINDOW_INTERVAL_MS },
  )
}

test("a role process never asks where the engine server is, attaches to it, reads its credential, or posts facts", async () => {
  const ctx = hookContext([], undefined, ROLE_ENVIRONMENT)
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
  expect(await reachedEngine(ctx)).toBe(false)
  expect(ctx.calls).toEqual([])
  expect(ctx.reads).toEqual([])
  expect(ctx.replies).toEqual([])
  expect(ctx.engine.attaches).toEqual([])
  expect(ctx.engine.hellos.count).toBe(0)
})

test("a main chat whose environment cannot be read fails closed and never reaches for the engine server", async () => {
  const ctx = hookContext()
  const unreadable = { ...ctx.$, env: { get: () => Promise.reject(new Error("env unavailable")) } }
  await captureHooks()["session.start"](
    unreadable,
    { cwd: "/work", isInteractive: false },
    passThrough,
  )
  expect(await reachedEngine(ctx)).toBe(false)
  expect(ctx.reads).toEqual([])
  expect(ctx.engine.attaches).toEqual([])
})
