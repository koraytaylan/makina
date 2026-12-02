import { afterEach, expect, spyOn, test } from "bun:test"
import { access, rm } from "node:fs/promises"
import { join } from "node:path"
import { buildDirectory } from "@makina/core/execution.ts"
import { PARENT_ID_KEY, PROMPT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { GateResult } from "@makina/core/gateResult.ts"
import { hostEnvironment } from "@makina/core/hostEnvironment.ts"
import { promptAndExtract } from "@makina/core/promptTurn.ts"
import { finishRoleSession } from "@makina/core/roleFinish.ts"
import { required } from "@makina/core/test/required.ts"
import {
  CHECK_SELECTION_ERROR,
  NON_BOOLEAN_ALL_ERROR,
  NON_STRING_CHECK_NAME_ERROR,
  UNBOUND_VERIFICATION_ERROR,
  unapprovedGateError,
} from "@makina/core/verification.ts"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { pluginSessions } from "../src/pluginSessions.ts"
import { withPluginHooks } from "./pluginHooks.ts"
import { pluginSessionsFixture, roleCheckout } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const committedCheckout = () => roleCheckout(cleanups)
const fixture = () => pluginSessionsFixture(cleanups)

const ENV_PROBE = 'printf "%s|%s" "$TMPDIR" "$CARGO_TARGET_DIR"'

test("a native plugin without session.environment starts roles and isolates real shell subprocesses", async () => {
  const h = await fixture()
  expect("environment" in h.native.native).toBe(false)
  const id = await h.spawn()
  const result = await h.hooks.shell(id, ENV_PROBE)
  const [scratch, target] = result.content.split("|")
  expect(target).toBe(join(buildDirectory(h.root), "target"))
  expect(scratch).toStartWith(buildDirectory(h.root))
  await access(scratch)
  await finishRoleSession(h.isolated.api, "parent", id)
  await expect(access(scratch)).rejects.toThrow()
  const after = await h.hooks.shell(id, ENV_PROBE)
  expect(after.content).toBe(
    `${hostEnvironment().TMPDIR ?? ""}|${hostEnvironment().CARGO_TARGET_DIR ?? ""}`,
  )
})

test("compaction correlation requires the exact latest native admission and names a foreign one", async () => {
  const h = await fixture()
  const id = await h.spawn()
  const owns = required(h.isolated.api.ownsCompactedTurn, "h isolated api ownsCompactedTurn")
  const foreign = h.isolated.api.foreignAdmission ?? (() => false)
  const request = { [SESSION_ID_FIELD]: id, [PROMPT_ID_KEY]: "request" }
  const prompt = spyOn(h.native.native, "prompt").mockImplementation(
    (input) => Promise.resolve({ id: input.id }) as never,
  )
  cleanups.push(() => {
    prompt.mockRestore()
    return Promise.resolve()
  })
  expect(owns(request)).toBe(false)
  await h.isolated.api.prompt({ [SESSION_ID_FIELD]: id, id: "request", text: "repair" })
  await h.hooks.admit(id, "request")
  expect(owns(request)).toBe(true)
  expect(foreign(request)).toBe(false)
  expect(owns({ [SESSION_ID_FIELD]: "unbound", [PROMPT_ID_KEY]: "request" })).toBe(false)
  await h.hooks.admit(id, "interjection")
  expect(owns(request)).toBe(false)
  expect(foreign(request)).toBe(true)
  expect(owns({ [SESSION_ID_FIELD]: id, [PROMPT_ID_KEY]: "interjection" })).toBe(false)
  await h.isolated.api.prompt({ [SESSION_ID_FIELD]: id, id: "request", text: "repair" })
  expect(owns(request)).toBe(false)
  await h.isolated.api.prompt({ [SESSION_ID_FIELD]: id, id: "next-request", text: "repair again" })
  await h.hooks.admit(id, "next-request")
  expect(owns({ [SESSION_ID_FIELD]: id, [PROMPT_ID_KEY]: "next-request" })).toBe(true)
  await finishRoleSession(h.isolated.api, "parent", id)
  expect(owns({ [SESSION_ID_FIELD]: id, [PROMPT_ID_KEY]: "next-request" })).toBe(false)
})

test("native admission hooks recover a compacted final report through the real session adapter", async () => {
  const h = await fixture()
  const id = await h.spawn()
  let admitted = false
  const prompt = spyOn(h.native.native, "prompt").mockImplementation((input) => {
    admitted = true
    return Promise.resolve({ id: input.id }) as never
  })
  const context = spyOn(h.native.native, "context").mockImplementation((() => {
    let choice: (
      | { type: string; id: string; status: string; summary: string }
      | { type: string; id: string; finish: string; content: { type: string; text: string }[] }
      | { type: "idle"; id: string; outcome: "succeeded" }
    )[]
    if (admitted) {
      choice = [
        {
          type: "compaction",
          id: "summary",
          status: "completed",
          summary: "old request omitted",
        },
        {
          type: "assistant",
          id: "report",
          finish: "stop",
          content: [{ type: "text", text: "repair completed; host must verify" }],
        },
        { type: "idle" as const, id: "done", outcome: "succeeded" as const },
      ]
    } else {
      choice = []
    }
    return Promise.resolve(choice)
  }) as never)
  try {
    expect(await promptAndExtract(h.isolated.api, id, "repair", { retries: 0, backoffMs: 1 })).toBe(
      "repair completed; host must verify",
    )
    expect(prompt).toHaveBeenCalledTimes(1)
  } finally {
    prompt.mockRestore()
    context.mockRestore()
  }
})

test("bound factory roles run their whole catalog but cannot launch shells or unbound and injected checks", async () => {
  const h = await fixture()
  const childLocation = withPluginHooks(h.hooks.context)
  const childAdapter = await pluginSessions(childLocation.context)
  cleanups.push(childAdapter.dispose)
  const id = await h.spawn(h.root, [
    { name: "focused", command: "printf actual-proof", scope: "task", inputs: ["source"] },
    { name: "plan-wide", command: "printf plan-wide-proof; exit 3", scope: "integration" },
    { name: "after", command: "touch after-ran", scope: "integration" },
  ])
  await expect(h.hooks.shell(id, "true")).rejects.toThrow("cannot run raw shell")
  await expect(childLocation.shell(id, "bun run test")).rejects.toThrow("cannot run raw shell")
  await expect(h.hooks.shell(id, "sh -c 'true' && bun run test")).rejects.toThrow(
    "cannot run raw shell",
  )
  const verify = (input: unknown, sessionId = id) =>
    required(h.tools.get("verify"), "h tools get verify").execute(input, {
      [SESSION_ID_FIELD]: sessionId,
      signal: new AbortController().signal,
    } as ToolContext)
  expect((await verify({})).content).toContain("plan-wide")
  expect((await verify({})).content).not.toContain("heavy")
  expect((await verify({ name: "focused" })).content).toContain("actual-proof")
  expect((await verify({ name: "focused" })).content).toContain("Reused host proof")
  // The catalog runs in order with all and stops at its first failure, as host sweeps do.
  const results = JSON.parse(String((await verify({ all: true })).content)) as GateResult[]
  expect(results.map((result) => result.passed)).toEqual([true, false])
  expect(results[1]?.output).toContain("plan-wide-proof")
  await expect(access(join(h.root, "after-ran"))).rejects.toThrow("ENOENT")
  const refusal = async (input: unknown, sessionId = id) =>
    JSON.parse(String((await verify(input, sessionId)).content)) as unknown
  expect(await refusal({ name: "heavy" })).toEqual({
    ok: false,
    error: unapprovedGateError("heavy", ["focused", "plan-wide", "after"]),
  })
  expect(await refusal({ name: "focused; bun run test" })).toEqual({
    ok: false,
    error: unapprovedGateError("focused; bun run test", ["focused", "plan-wide", "after"]),
  })
  expect(await refusal({ name: false })).toEqual({ ok: false, error: NON_STRING_CHECK_NAME_ERROR })
  expect(await refusal({ all: "yes" })).toEqual({ ok: false, error: NON_BOOLEAN_ALL_ERROR })
  expect(await refusal({ all: true, name: "focused" })).toEqual({
    ok: false,
    error: CHECK_SELECTION_ERROR,
  })
  expect(await refusal({ name: "heavy" }, "unrelated-session")).toEqual({
    ok: false,
    error: UNBOUND_VERIFICATION_ERROR,
  })
  await expect(access(join(h.root, "heavy-ran"))).rejects.toThrow("ENOENT")
})

test("a host failure running a role's catalog is refused as ok:false rather than thrown", async () => {
  const h = await fixture()
  const outside = await committedCheckout()
  const worker = await h.spawn(outside, [{ name: "focused", command: "true", scope: "task" }])
  // The checkout stops being a repository after the role started, so the checked sweep cannot run.
  await rm(join(outside, ".git"), { recursive: true, force: true })
  const execution = {
    [SESSION_ID_FIELD]: worker,
    signal: new AbortController().signal,
  } as ToolContext
  const refused = JSON.parse(
    String((await h.tools.get("verify")?.execute({ all: true }, execution))?.content),
  ) as { ok: boolean; error: string }
  expect(refused.ok).toBe(false)
  expect(refused.error).toContain(outside)
})

test("roles of a conversation's runs are created under the newest held session named for it, and under the conversation once none is", async () => {
  const h = await fixture()
  const created = () => h.native.create.mock.calls.map(([input]) => input?.[PARENT_ID_KEY])
  expect(h.isolated.api.roleParent?.("parent")).toBeUndefined()
  const forgetFirst = h.isolated.holdRoleParent("parent", "anchor-1")
  const forgetSecond = h.isolated.holdRoleParent("parent", "anchor-2")
  expect(h.isolated.api.roleParent?.("parent")).toBe("anchor-2")
  expect(h.isolated.api.roleParent?.("another conversation")).toBeUndefined()
  await h.spawn()
  // A run that settles forgets only its own anchor; the other run's roles keep theirs.
  forgetSecond()
  expect(h.isolated.api.roleParent?.("parent")).toBe("anchor-1")
  await h.spawn()
  forgetFirst()
  forgetFirst()
  expect(h.isolated.api.roleParent?.("parent")).toBeUndefined()
  await h.spawn()
  expect(created()).toEqual(["anchor-2", "anchor-1", "parent"])
})
