import { afterEach, expect, spyOn, test } from "bun:test"
import { access, rm } from "node:fs/promises"
import { join } from "node:path"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import {
  CLEARED_TOOL_OUTPUT,
  CONTEXT_CLEAR_TRIGGER_BYTES,
  KEPT_RECENT_TOOL_OUTPUTS,
} from "../src/contextBudget.ts"
import { errorMessage } from "../src/errorMessage.ts"
import { buildDirectory } from "../src/execution.ts"
import {
  CARGO_TARGET_DIR_KEY,
  PARENT_ID_KEY,
  PROMPT_ID_KEY,
  PROVIDER_ID_KEY,
  SESSION_ID_FIELD,
  TMPDIR_KEY,
} from "../src/externalKeys.ts"
import type { GateResult } from "../src/gateResult.ts"
import { hostEnvironment } from "../src/hostEnvironment.ts"
import { ANCHOR_FRAME } from "../src/opencode/locationAnchor.ts"
import { pluginSessions } from "../src/opencode/pluginSessions.ts"
import { MAKINA_TOOL_NAMESPACE } from "../src/permissions.ts"
import { forEachSequentially } from "../src/sequential.ts"
import { finishRoleSession, promptAndExtract, selectedSessionModel } from "../src/sessions.ts"
import type { Gate } from "../src/types.ts"
import {
  CHECK_SELECTION_ERROR,
  NON_BOOLEAN_ALL_ERROR,
  NON_STRING_CHECK_NAME_ERROR,
  UNBOUND_VERIFICATION_ERROR,
  unapprovedGateError,
} from "../src/verification.ts"
import { withPluginHooks } from "./pluginHooks.ts"
import { pluginSessionsFixture, roleCheckout } from "./repairHarness.ts"
import { required } from "./required.ts"
import { within } from "./timing.ts"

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
    error: unapprovedGateError("heavy"),
  })
  expect(await refusal({ name: "focused; bun run test" })).toEqual({
    ok: false,
    error: unapprovedGateError("focused; bun run test"),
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

test("architect exemption permits real shell diagnostics and heavyweight gates without exempting workers", async () => {
  const h = await fixture()
  const gates: Gate[] = [{ name: "heavy", command: "printf heavy-proof", scope: "integration" }]
  const architect = await h.spawn(h.root, gates, true)
  const worker = await h.spawn(h.root, [])
  const result = await h.hooks.shell(architect, ENV_PROBE)
  expect(result.content.split("|")[1]).toBe(join(buildDirectory(h.root), "target"))
  const execution = {
    [SESSION_ID_FIELD]: architect,
    signal: new AbortController().signal,
  } as ToolContext
  expect(
    (await required(h.tools.get("verify"), "h tools get verify").execute({}, execution)).content,
  ).toContain("heavy")
  expect(
    (
      await required(h.tools.get("verify"), "h tools get verify").execute(
        { name: "heavy" },
        execution,
      )
    ).content,
  ).toContain("heavy-proof")
  await expect(h.hooks.shell(worker, "true")).rejects.toThrow("cannot run raw shell")
  const refused = await required(h.tools.get("verify"), "h tools get verify").execute(
    { name: "heavy" },
    { ...execution, [SESSION_ID_FIELD]: worker } as ToolContext,
  )
  expect(JSON.parse(String(refused.content))).toEqual({
    ok: false,
    error: unapprovedGateError("heavy"),
  })
})

test("concurrent roles at the same checkout keep distinct scratch spaces without changing unrelated shell environments", async () => {
  const h = await fixture()
  const first = await h.spawn()
  const second = await h.spawn()
  const baseline = {
    [TMPDIR_KEY]: hostEnvironment().TMPDIR,
    [CARGO_TARGET_DIR_KEY]: hostEnvironment().CARGO_TARGET_DIR,
  }
  const results = await Promise.all([
    h.hooks.shell(first, ENV_PROBE),
    h.hooks.shell(second, ENV_PROBE),
    h.hooks.shell("unrelated-session", ENV_PROBE),
  ])
  expect(results[0]?.content.split("|")[0]).not.toBe(results[1]?.content.split("|")[0])
  expect(results[2]?.content).toBe(`${baseline.TMPDIR ?? ""}|${baseline.CARGO_TARGET_DIR ?? ""}`)
  expect(hostEnvironment().TMPDIR).toBe(baseline.TMPDIR)
  expect(hostEnvironment().CARGO_TARGET_DIR).toBe(baseline.CARGO_TARGET_DIR)
})

test("role environment registrations are visible to the child's location plugin without rewriting shell input", async () => {
  const h = await fixture()
  const childLocation = withPluginHooks(h.hooks.context)
  const childAdapter = await pluginSessions(childLocation.context)
  cleanups.push(childAdapter.dispose)
  const id = await h.spawn()
  const result = await childLocation.shell(id, ENV_PROBE)
  expect(result.content.split("|")[1]).toBe(join(buildDirectory(h.root), "target"))
  expect(childLocation.environments.at(-1)?.variables.CARGO_TARGET_DIR).toBe(
    join(buildDirectory(h.root), "target"),
  )
})

test("an unconfirmed worker interruption retains its environment until the role is actually stopped", async () => {
  const h = await fixture()
  const id = await h.spawn()
  const before = await h.hooks.shell(id, ENV_PROBE)
  const scratch = required(before.content.split("|")[0], "before content split 0")
  h.native.interrupt.mockRejectedValueOnce(new Error("interruption unavailable"))
  await expect(finishRoleSession(h.isolated.api, "parent", id)).rejects.toThrow()
  await access(scratch)
  expect((await h.hooks.shell(id, ENV_PROBE)).content).toBe(before.content)
  await finishRoleSession(h.isolated.api, "parent", id)
  await expect(access(scratch)).rejects.toThrow()
})

test("failed tool-hook registration removes the shell hook instead of leaving a partial adapter", async () => {
  let disposed = 0
  let admissionDisposed = false
  const context = {
    session: {
      hook: () =>
        Promise.resolve({
          dispose: () => {
            admissionDisposed = true
            return Promise.resolve()
          },
        }),
    },
    shell: {
      hook: () =>
        Promise.resolve({
          dispose: () => {
            disposed += 1
            return Promise.resolve()
          },
        }),
    },
    tool: { transform: () => Promise.reject(new Error("tool registration failed")) },
  } as unknown as PluginContext
  await expect(pluginSessions(context)).rejects.toThrow("tool registration failed")
  expect(disposed).toBe(1)
  expect(admissionDisposed).toBe(true)
})

test("failed admission-hook registration disposes the existing shell hook", async () => {
  let disposed = false
  const context = {
    shell: {
      hook: () =>
        Promise.resolve({
          dispose: () => {
            disposed = true
            return Promise.resolve()
          },
        }),
    },
    session: { hook: () => Promise.reject(new Error("admission hook unavailable")) },
  } as unknown as PluginContext
  await expect(pluginSessions(context)).rejects.toThrow("admission hook unavailable")
  expect(disposed).toBe(true)
})

interface RegistryView {
  sessions: Map<string, { owner: symbol }>
  prompts: Map<string, unknown>
}

function registryView(): RegistryView {
  const host = globalThis as typeof globalThis & Record<symbol, RegistryView | undefined>
  const registry = host[Symbol.for("opencode-makina.role-shell-environments")]
  if (!registry) {
    throw new Error("session environment registry is not initialized")
  }
  return registry
}

function disposalContext(log: string[], toolFailure?: Error): PluginContext {
  const handle = (name: string) => ({
    dispose: () => {
      log.push(name)
      return Promise.resolve()
    },
  })
  return {
    session: {
      hook: (name: "context" | "prompt") =>
        Promise.resolve(handle({ context: "holds", prompt: "admissions" }[name])),
      prompt: () => Promise.resolve(),
    },
    shell: { hook: () => Promise.resolve(handle("shell")) },
    tool: {
      transform: () =>
        Promise.resolve({
          dispose: () => {
            log.push("tools")
            if (toolFailure) {
              return Promise.reject(toolFailure)
            }
            return Promise.resolve()
          },
        }),
    },
  } as unknown as PluginContext
}

test("a rejected tool disposal still releases every hook and purges only this adapter's environments", async () => {
  const log: string[] = []
  const owned = await pluginSessions(disposalContext(log, new Error("tool disposal failed")))
  const other = await pluginSessions(disposalContext([]))
  cleanups.push(other.dispose)
  const variables = { [TMPDIR_KEY]: "/scratch/owned" }
  const checkout = await committedCheckout()
  await owned.api.environment?.({ [SESSION_ID_FIELD]: "owned-role", variables, checkout })
  await owned.api.prompt({ [SESSION_ID_FIELD]: "owned-role", text: "work", id: "admission" })
  await other.api.environment?.({ [SESSION_ID_FIELD]: "other-role", variables, checkout })
  await other.api.prompt({ [SESSION_ID_FIELD]: "other-role", text: "work", id: "admission" })
  const registry = registryView()
  expect(registry.prompts.has("owned-role")).toBe(true)

  const failure = await owned.dispose().then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).message).toContain("tool disposal failed")
  expect(log).toEqual(["tools", "holds", "admissions", "shell"])
  expect(registry.sessions.has("owned-role")).toBe(false)
  expect(registry.prompts.has("owned-role")).toBe(false)
  expect(registry.sessions.has("other-role")).toBe(true)
  expect(registry.prompts.has("other-role")).toBe(true)

  await other.dispose()
  expect(registry.sessions.has("other-role")).toBe(false)
  expect(registry.prompts.has("other-role")).toBe(false)
})

test("a failed registration cleanup names the registration failure and keeps the cleanup failure", async () => {
  const context = {
    session: {
      hook: () =>
        Promise.resolve({ dispose: () => Promise.reject(new Error("admission release failed")) }),
    },
    shell: { hook: () => Promise.resolve({ dispose: () => Promise.resolve() }) },
    tool: { transform: () => Promise.reject(new Error("tool registration failed")) },
  } as unknown as PluginContext
  const failure = await pluginSessions(context).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  const aggregate = failure as AggregateError
  expect(aggregate.message).toBe("tool registration failed")
  expect(errorMessage(aggregate.errors[1])).toContain("admission release failed")
})

test("a failed admission-hook cleanup names the registration failure and keeps the cleanup failure", async () => {
  const registration = new Error("admission hook unavailable")
  const context = {
    shell: {
      hook: () =>
        Promise.resolve({ dispose: () => Promise.reject(new Error("shell release failed")) }),
    },
    session: { hook: () => Promise.reject(registration) },
  } as unknown as PluginContext
  const failure = await pluginSessions(context).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  const aggregate = failure as AggregateError
  expect(aggregate.message).toBe("admission hook unavailable")
  expect(aggregate.cause).toBe(registration)
  expect(aggregate.errors).toHaveLength(2)
  expect(aggregate.errors[0]).toBe(registration)
  expect(errorMessage(aggregate.errors[1])).toContain("shell release failed")
})

test("the verification tool registers under the shared makina namespace", async () => {
  const { namespaces, tools } = await fixture()
  expect(namespaces).toEqual([MAKINA_TOOL_NAMESPACE])
  expect(MAKINA_TOOL_NAMESPACE).toEqual({
    name: "makina",
    description: "Makina plan factory tooling",
  })
  const options = tools.get("verify")?.options as { namespace?: string } | undefined
  expect(options?.namespace).toBe(MAKINA_TOOL_NAMESPACE.name)
})

test("failed hold-hook registration disposes the admission and shell hooks", async () => {
  const log: string[] = []
  const handle = (name: string) => ({
    dispose: () => {
      log.push(name)
      return Promise.resolve()
    },
  })
  const context = {
    shell: { hook: () => Promise.resolve(handle("shell")) },
    session: {
      hook: (name: string) => {
        if (name === "context") {
          return Promise.reject(new Error("context hook unavailable"))
        }
        return Promise.resolve(handle("admissions"))
      },
    },
  } as unknown as PluginContext
  await expect(pluginSessions(context)).rejects.toThrow("context hook unavailable")
  expect(log).toEqual(["admissions", "shell"])
})

type ContextCallback = (event: unknown) => Promise<void> | undefined

/** An adapter over a host whose `context` hook callbacks the test invokes as the host's step would. */
async function holdingAdapter() {
  const contexts: ContextCallback[] = []
  const context = {
    session: {
      hook: (name: string, callback: ContextCallback) => {
        if (name === "context") {
          contexts.push(callback)
        }
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
    shell: { hook: () => Promise.resolve({ dispose: () => Promise.resolve() }) },
    tool: { transform: () => Promise.resolve({ dispose: () => Promise.resolve() }) },
  } as unknown as PluginContext
  const adapter = await pluginSessions(context)
  const step = (sessionId: string, messages: unknown[] = []) =>
    contexts.map((callback) => callback({ [SESSION_ID_FIELD]: sessionId, messages }))
  return { adapter, step }
}

const SETTLE_MS = 20
const SHELL_TIMEOUT_MS = 5000

/** Tool outputs in a request that the context bound must trim. */
function oversizedRequest(): Array<{ content: unknown[] }> {
  const count = KEPT_RECENT_TOOL_OUTPUTS * 2
  const bytes = Math.ceil(CONTEXT_CLEAR_TRIGGER_BYTES / KEPT_RECENT_TOOL_OUTPUTS)
  return Array.from({ length: count }, (_, index) => ({
    content: [
      {
        type: "tool-result",
        id: `call-${index}`,
        result: { type: "text", value: "x".repeat(bytes) },
      },
    ],
  }))
}

test("a factory role's requests clear old tool outputs, while other sessions' requests are untouched", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  await adapter.api.environment?.({
    [SESSION_ID_FIELD]: "role",
    variables: {},
    checkout: await committedCheckout(),
  })
  const role = oversizedRequest()
  const other = oversizedRequest()
  const untouched = JSON.stringify(other)
  step("role", role)
  step("unrelated", other)
  expect(JSON.stringify(role)).toContain(CLEARED_TOOL_OUTPUT)
  expect(JSON.stringify(other)).toBe(untouched)
})

test("a held session step stays executing until released, and the release fails it before any model request", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  const hold = adapter.api.holdExecution?.({ [SESSION_ID_FIELD]: "anchor" })
  if (!hold) {
    throw new Error("the adapter offers no execution hold")
  }
  const [held] = step("anchor")
  await within(hold.engaged, "the hold to engage")
  let settled = false
  const outcome = Promise.resolve(held).then(
    () => "resolved",
    (error: unknown) => errorMessage(error),
  )
  outcome.finally(() => {
    settled = true
  })
  await Bun.sleep(SETTLE_MS)
  expect(settled).toBe(false)
  hold.release()
  expect(await outcome).toBe("makina released this location anchor")
  // A released hold is forgotten: the next step of that session runs unheld.
  expect(step("anchor")).toEqual([undefined])
})

test("steps of sessions without a hold pass through the context hook untouched", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  expect(step("role", [{ role: "user", content: [{ type: "text", text: "work" }] }])).toEqual([
    undefined,
  ])
})

test("an anchor turn no live hold claims, such as one the host resumed after a restart, fails before any model request", async () => {
  const { adapter, step } = await holdingAdapter()
  cleanups.push(adapter.dispose)
  const resumed = [{ role: "user", content: [{ type: "text", text: `${ANCHOR_FRAME}\nrun` }] }]
  expect(() => step("anchor", resumed)).toThrow(
    "refused: this location anchor's background run is no longer active",
  )
})

test("disposing an adapter releases only its own holds", async () => {
  const owned = await holdingAdapter()
  const other = await holdingAdapter()
  cleanups.push(other.adapter.dispose)
  const ownedHold = owned.adapter.api.holdExecution?.({ [SESSION_ID_FIELD]: "owned-anchor" })
  const otherHold = other.adapter.api.holdExecution?.({ [SESSION_ID_FIELD]: "other-anchor" })
  if (!(ownedHold && otherHold)) {
    throw new Error("the adapter offers no execution hold")
  }
  const ownedStep = Promise.resolve(owned.step("owned-anchor")[0]).then(
    () => "resolved",
    (error: unknown) => errorMessage(error),
  )
  let otherSettled = false
  Promise.resolve(other.step("other-anchor")[0])
    .catch(() => undefined)
    .finally(() => {
      otherSettled = true
    })
  await owned.adapter.dispose()
  expect(await ownedStep).toBe("makina released this location anchor")
  await Bun.sleep(SETTLE_MS)
  expect(otherSettled).toBe(false)
  otherHold.release()
})

test("a role's background shell request runs in the foreground so interrupting the role stops it", async () => {
  const h = await fixture()
  const id = await h.spawn()
  await h.hooks.shell(id, "true", undefined, { background: true })
  await h.hooks.shell(id, "true", undefined, { background: true, timeout: SHELL_TIMEOUT_MS })
  await h.hooks.shell("user-chat", "true", undefined, { background: true })
  expect(h.hooks.environments.map((shell) => shell.input)).toEqual([
    { command: "true", workdir: undefined, background: false, timeout: 0 },
    { command: "true", workdir: undefined, background: false, timeout: SHELL_TIMEOUT_MS },
    { command: "true", workdir: undefined, background: true },
  ])
})

test("the OpenCode adapter binds a create to its checkout and refuses a model OpenCode cannot express", async () => {
  const h = await fixture()
  const created = spyOn(h.native.native, "create").mockResolvedValue({ id: "child" } as never)
  await h.isolated.api.create({
    title: "dev",
    parentId: "p",
    directory: "/wt",
    rules: [],
    model: "openrouter/m#high",
  })
  expect(created.mock.calls[0]?.[0]).toMatchObject({
    title: "dev",
    agent: "build",
    [PARENT_ID_KEY]: "p",
    location: { directory: "/wt" },
    model: { [PROVIDER_ID_KEY]: "openrouter", id: "m", variant: "high" },
  })
  await expect(
    h.isolated.api.create({
      title: "dev",
      parentId: undefined,
      directory: "/wt",
      rules: [],
      model: "bad",
    }),
  ).rejects.toThrow("model must be a provider/model id (optional #variant)")
  expect(created).toHaveBeenCalledTimes(1)
})

test("the OpenCode adapter maps every native location shape to the neutral directory", async () => {
  const h = await fixture()
  const get = spyOn(h.native.native, "get")
  const shapes = [
    { location: { directory: "/wt/struct" } },
    { location: "/wt/bare" },
    { directory: "/wt/legacy" },
  ]
  for (const record of shapes) {
    get.mockResolvedValueOnce({ id: "x", ...record } as never)
  }
  const resolved: (string | undefined)[] = []
  await forEachSequentially(shapes, async () => {
    resolved.push((await h.isolated.api.get({ [SESSION_ID_FIELD]: "x" })).directory)
  })
  expect(resolved).toEqual(["/wt/struct", "/wt/bare", "/wt/legacy"])
})

test("the OpenCode adapter reads sessions and transcripts into the host-neutral shapes", async () => {
  const h = await fixture()
  spyOn(h.native.native, "get").mockResolvedValue({
    id: "x",
    location: { directory: "/wt" },
    model: { [PROVIDER_ID_KEY]: "openrouter", id: "m", variant: 3 },
  } as never)
  expect(await h.isolated.api.get({ [SESSION_ID_FIELD]: "x" })).toEqual({
    id: "x",
    directory: "/wt",
    model: undefined,
  })
  await expect(selectedSessionModel(h.isolated.api, "x")).rejects.toThrow(
    "refused: select a model in the main chat",
  )

  spyOn(h.native.native, "context").mockResolvedValue([
    {
      type: "user",
      id: "u1",
      content: [
        { type: "text", text: "hi" },
        { type: "text", text: "there" },
      ],
    },
    {
      type: "assistant",
      id: "a1",
      content: [{ type: "text", text: "ok" }],
      finish: "stop",
      tokens: { input: 10, output: 2.4, reasoning: 0, cache: { read: 5, write: -1 } },
    },
    { type: "unknown", id: "z" },
    { type: "idle", id: "i1", outcome: "failed", error: { type: "provider.failed" } },
  ] as never)
  expect(await h.isolated.api.context({ [SESSION_ID_FIELD]: "x" })).toEqual([
    { type: "user", id: "u1", text: "hi\nthere" },
    {
      type: "assistant",
      id: "a1",
      text: "ok",
      finish: "stop",
      tokens: { input: 10, output: 2, reasoning: 0, cacheRead: 5, cacheWrite: 0 },
    },
    { type: "idle", id: "i1", outcome: "failed", error: { type: "provider.failed" } },
  ])
})

test("a checkout-only role with no recorded checkout refuses its file reads rather than running them unjudged", async () => {
  const unconfinedSession = "unconfined-checkout-only" as ToolContext["sessionID"]
  let executed = 0
  const tools = new Map<
    string,
    (input: unknown, execution: Pick<ToolContext, "sessionID">) => unknown
  >()
  const handle = { dispose: () => Promise.resolve() }
  const context = {
    session: { hook: () => Promise.resolve(handle), prompt: () => Promise.resolve() },
    shell: { hook: () => Promise.resolve(handle) },
    tool: {
      transform: (apply: (editor: unknown) => void) => {
        apply({
          namespace: () => undefined,
          add: () => undefined,
          update: (name: string, edit: (tool: { execute: unknown }) => void) => {
            const tool = {
              execute: () => {
                executed += 1
                return "ran"
              },
            }
            edit(tool)
            tools.set(
              name,
              tool.execute as (
                input: unknown,
                execution: Pick<ToolContext, "sessionID">,
              ) => unknown,
            )
          },
        })
        return Promise.resolve(handle)
      },
    },
  } as unknown as PluginContext
  const adapter = await pluginSessions(context)
  cleanups.push(adapter.dispose)
  const sessions = registryView().sessions as Map<string, unknown>
  sessions.set(unconfinedSession, {
    owner: Symbol("fixture"),
    variables: {},
    checkoutOnly: {},
  })
  try {
    const read = tools.get("read")
    expect(read).toBeDefined()
    const execution = { [SESSION_ID_FIELD]: unconfinedSession }
    const input = { filePath: "/elsewhere/secret.txt" }
    await expect(Promise.resolve(read?.(input, execution))).rejects.toThrow(
      "has no recorded checkout",
    )
    await expect(Promise.resolve(tools.get("edit")?.(input, execution))).rejects.toThrow(
      "has no recorded checkout",
    )
    expect(executed).toBe(0)
  } finally {
    sessions.delete(unconfinedSession)
  }
})
