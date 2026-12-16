import { afterEach, expect, spyOn, test } from "bun:test"
import { PARENT_ID_KEY, PROVIDER_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { selectedSessionModel } from "@makina/core/roleModels.ts"
import { forEachSequentially } from "@makina/core/sequential.ts"
import { SessionStallError } from "@makina/core/sessionStallError.ts"
import { HOST_REQUEST_TIMEOUT_MESSAGE, HOST_REQUEST_TIMEOUT_MS } from "@makina/core/sessions.ts"
import { TransientError } from "@makina/core/transientError.ts"
import { waitForTurn } from "@makina/core/turnObserveWait.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { pluginSessions } from "../src/pluginSessions.ts"
import { pluginSessionsFixture } from "./pluginSessionsFixture.ts"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()))
})

const fixture = () => pluginSessionsFixture(cleanups)

test.each(["assistant", "shell"])(
  "changing %s tool output renews a busy turn until the output stops",
  async (type) => {
    const h = await fixture()
    const updates = ["10%", "20%", "30%"]
    const oldUpdates = [...updates, "40%"]
    let reads = 0
    spyOn(h.native.native, "context").mockImplementation(() => {
      const earlier = {
        id: "earlier",
        type: "shell",
        status: "running",
        output: { output: oldUpdates[reads] ?? oldUpdates.at(-1) },
      }
      const output = updates[reads] ?? updates.at(-1)
      reads += 1
      const state = { status: "running", input: {}, metadata: { output } }
      const content = [{ type: "tool", name: "shell", id: "call", state }]
      if (type === "assistant") {
        return Promise.resolve([earlier, { id: "row", type, content }]) as never
      }
      return Promise.resolve([
        earlier,
        { id: "row", type, status: "running", output: { output } },
      ]) as never
    })
    const api = {
      ...h.isolated.api,
      activity: () => "1:busy",
      wait: () => Promise.reject(new TransientError(HOST_REQUEST_TIMEOUT_MESSAGE)),
    }
    const stalled = waitForTurn(api, "role", HOST_REQUEST_TIMEOUT_MS, {
      stallTimeoutMs: 0,
      initialHostActivity: "1:busy",
      excludedIds: new Set(["earlier"]),
    })
    await expect(stalled).rejects.toBeInstanceOf(SessionStallError)
    await expect(stalled).rejects.toThrow("session turn stalled with no transcript activity")
    expect(reads).toBe(updates.length + 1)
  },
)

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
      hook: () => Promise.resolve(handle),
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
