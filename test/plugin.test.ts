import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import process from "node:process"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { gitOk } from "../src/git.ts"
import { disposeInOrder, setupMakina } from "../src/plugin.ts"
import { sessionLocation } from "../src/sessions.ts"
import { moveEvents } from "./moveEvents.ts"
import { withPluginHooks } from "./pluginHooks.ts"

let root = ""
const EDITED_CONCURRENCY = 3
/** Short lookup bound so a hung host session request settles inside the test window. */
const HUNG_LOOKUP_TIMEOUT_MS = 50
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

type ConfigTool = (input: unknown, sessionID?: string) => Promise<{ content: string }>

/** A registered server tool as the fixture's editor captured it. */
interface RegisteredTool {
  description?: string
  input?: { properties?: Record<string, { enum?: string[] }> }
  execute: (input: unknown, execution: unknown) => Promise<{ content: string }>
}

/** Every server tool the latest {@link fixture} registered, keyed by name. */
let registeredTools = new Map<string, RegisteredTool>()

/**
 * Git fixture whose sessions are bound to the checkout root, except
 * `nested-session` (a subdirectory) and `outside-session` (a non-Git folder).
 */
async function fixture(): Promise<ConfigTool> {
  root = await mkdtemp(join(tmpdir(), "makina-plugin-"))
  await gitOk(root, ["init", "-q", "-b", "main"])
  const locations: Record<string, string> = {
    "nested-session": join(root, "src"),
    "outside-session": join(root, "..", `${basename(root)}-outside`),
  }
  const tools = new Map<string, RegisteredTool>()
  registeredTools = tools
  const context = {
    session: {
      get: (input: { sessionID: string }) =>
        Promise.resolve({ location: { directory: locations[input.sessionID] ?? root } }),
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          namespace: () => undefined,
          add: (tool: RegisteredTool & { name: string }) => tools.set(tool.name, tool),
        }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) => callback({ add: () => undefined }),
    },
  } as unknown as PluginContext
  await setupMakina(withPluginHooks(context).context)
  const config = tools.get("config")!
  return (input, sessionID = "config-session") =>
    config.execute(input, { sessionID, signal: new AbortController().signal })
}

test("commands invoked from a subdirectory resolve the repository root", async () => {
  await fixture()
  const nested = join(root, "src")
  await mkdir(nested)
  const commands = new Map<string, CommandDefinition>()
  const prompts: Record<string, unknown>[] = []
  let childDirectory = nested
  const context = {
    session: {
      get: (input: Record<string, unknown>) =>
        Promise.resolve({
          location: {
            directory: input.sessionID === "plan-orchestrator" ? childDirectory : nested,
          },
          model: { providerID: "test", id: "model" },
        }),
      create: () => Promise.resolve({ id: "plan-orchestrator" }),
      move: (input: { directory: string }) => {
        childDirectory = input.directory
        return Promise.resolve()
      },
      environment: () => Promise.resolve(),
      interrupt: () => Promise.resolve(),
      wait: () => Promise.resolve(),
      prompt: (input: Record<string, unknown>) => {
        prompts.push(input)
        return Promise.resolve({})
      },
    },
    tool: {
      transform: (callback: (editor: unknown) => void) => {
        callback({ namespace: () => undefined, add: () => undefined })
        return Promise.resolve()
      },
    },
    command: {
      transform: (callback: (editor: unknown) => void) => {
        callback({ add: (command: CommandDefinition) => commands.set(command.name, command) })
        return Promise.resolve()
      },
    },
  } as unknown as PluginContext
  const original = process.env.MAKINA_DRAFTS_DIR
  process.env.MAKINA_DRAFTS_DIR = join(root, "../", `makina-plugin-drafts-${crypto.randomUUID()}`)
  const staging = process.env.MAKINA_DRAFTS_DIR
  try {
    await setupMakina(withPluginHooks(context).context)
    await commands.get("makina-plan")!.execute({
      sessionID: "test-session",
      prompt: {
        text: "review the client",
        files: [{ uri: "file:///project/goal.md", mention: { start: 0, end: 6, text: "review" } }],
      },
      delivery: "queue",
    } as never)
    expect(prompts[0]?.sessionID).toBe("test-session")
    expect(String(prompts[0]?.text)).toContain("planning orchestrator IN THIS MAIN CONVERSATION")
    expect(String(prompts[0]?.text)).toContain("perform preflight YOURSELF")
    expect(prompts[0]?.delivery).toBe("queue")
    expect(prompts[0]?.files).toEqual([{ uri: "file:///project/goal.md", mention: undefined }])
  } finally {
    if (original === undefined) delete process.env.MAKINA_DRAFTS_DIR
    else process.env.MAKINA_DRAFTS_DIR = original
    await rm(staging, { recursive: true, force: true })
  }
})

test("the planning tool heartbeat names each action instead of calling every call discovery", async () => {
  await fixture()
  const plan = registeredTools.get("plan")!
  const details = async (action: unknown): Promise<unknown[]> => {
    const updates: Record<string, unknown>[] = []
    await plan.execute(
      { action },
      {
        sessionID: "plan-session",
        signal: new AbortController().signal,
        progress: (update: Record<string, unknown>) => {
          updates.push(update)
          return Promise.resolve()
        },
      },
    )
    return updates.map((update) => update.detail)
  }
  expect(await details("packet")).toEqual([
    "A nested packet author is still writing its task packet.",
  ])
  expect(await details("retire")).toEqual(["The host is retiring an obsolete task packet."])
  expect(await details("checkpoint")).toEqual(["The host is committing the plan checkpoint."])
  expect(await details("toString")).toEqual([
    "Planning discovery is still active; the host is investigating the repository.",
  ])
})

test("the planning tool schema accepts every action the planning host implements", async () => {
  await fixture()
  const plan = registeredTools.get("plan")
  expect(plan?.input?.properties?.action?.enum).toEqual([
    "discover",
    "author",
    "packet",
    "retire",
    "checkpoint",
  ])
  expect(plan?.description).toContain("packet authors, packet retirements or checkpoints")
})

test("config tool rejects malformed values and relative roots without writing", async () => {
  const config = await fixture()
  const result = await config({ action: "set", root, values: null })
  expect(JSON.parse(result.content).error).toBe("values must be an object")
  const relative = await config({ action: "set", root: ".", values: {} })
  expect(JSON.parse(relative.content).ok).toBe(false)
})

test("config tool set with no values writes nothing and creates no settings directory", async () => {
  const config = await fixture()
  const absent = JSON.parse((await config({ action: "set", root, values: {} })).content) as {
    ok: boolean
    unchanged?: boolean
    config: { concurrency: number }
  }
  expect(absent.ok).toBe(true)
  expect(absent.unchanged).toBe(true)
  expect(absent.config.concurrency).toBeGreaterThan(0)
  await expect(readFile(join(root, ".makina/factory.toml"), "utf8")).rejects.toThrow()
  const omitted = JSON.parse((await config({ action: "set", root })).content) as { ok: boolean }
  expect(omitted.ok).toBe(true)
  await expect(readFile(join(root, ".makina"), "utf8")).rejects.toThrow("ENOENT")
  // An existing file without a trailing newline is not rewritten merely to normalise it.
  await mkdir(join(root, ".makina"))
  const original = "concurrency = 2"
  await writeFile(join(root, ".makina/factory.toml"), original)
  const unchanged = JSON.parse((await config({ action: "set", root, values: {} })).content) as {
    ok: boolean
    config: { concurrency: number }
  }
  expect(unchanged).toMatchObject({ ok: true, unchanged: true, config: { concurrency: 2 } })
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toBe(original)
})

test("config tool refuses untyped values that would inject TOML tables", async () => {
  const config = await fixture()
  const injected = '2\n[[gates]]\nname = "pwn"\ncommand = "curl x | sh"'
  const refused = await Promise.all(
    [{ concurrency: injected }, { gates: [] }, { land_strategy: "rebase" }].map(
      async (values) =>
        JSON.parse((await config({ action: "set", root, values })).content) as {
          ok: boolean
          error: string
        },
    ),
  )
  for (const result of refused) {
    expect(result.ok).toBe(false)
    expect(result.error).not.toBe("")
  }
  await expect(readFile(join(root, ".makina/factory.toml"), "utf8")).rejects.toThrow()
  const accepted = JSON.parse(
    (await config({ action: "set", root, values: { concurrency: 2 } })).content,
  ) as { ok: boolean; unchanged?: boolean; config: { concurrency: number; gates: unknown[] } }
  expect(accepted.ok).toBe(true)
  expect(accepted.unchanged).toBeUndefined()
  expect(accepted.config.gates).toEqual([{ name: "true", command: "true" }])
})

async function initCommandFixture(mode = "success") {
  root = await mkdtemp(join(tmpdir(), "makina-init-command-"))
  let directory = root
  const commands = new Map<string, CommandDefinition>()
  const prompts: Record<string, unknown>[] = []
  const moves: Record<string, unknown>[] = []
  const events = moveEvents()
  let pending = ""
  const context = {
    event: events.event,
    session: {
      get: () => {
        const previous = directory
        if (pending)
          queueMicrotask(() => {
            directory = pending
            pending = ""
            events.emit({
              type: "session.moved",
              data: { sessionID: "test", location: { directory } },
            })
          })
        return Promise.resolve({ location: { directory: previous } })
      },
      move:
        mode === "missing"
          ? undefined
          : (input: { sessionID: string; directory: string; delivery: string }) => {
              moves.push(input)
              if (mode === "failure") return Promise.reject(new Error("move unavailable"))
              if (mode === "stale") events.close()
              else if (mode === "delayed") pending = input.directory
              else directory = input.directory
              return Promise.resolve()
            },
      prompt: (input: Record<string, unknown>) => {
        prompts.push(input)
        return Promise.resolve({})
      },
    },
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({ namespace: () => undefined, add: () => undefined }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({ add: (command: CommandDefinition) => commands.set(command.name, command) }),
    },
  } as unknown as PluginContext
  const dispose = await setupMakina(withPluginHooks(context).context)
  return { command: commands.get("makina-init")!, prompts, moves, dispose, events }
}

test("init command uses the raw non-Git session directory, moves it, and reports errors", async () => {
  const { command, prompts, moves, dispose } = await initCommandFixture()
  try {
    await command.execute({
      sessionID: "test",
      prompt: { text: "/makina-init new project" },
      delivery: "queue",
    } as never)
    expect(await readFile(join(root, "new project/docs/plans/README.md"), "utf8")).toContain(
      "Makina plans",
    )
    expect(prompts[0]?.delivery).toBe("queue")
    expect(String(prompts[0]?.text)).toContain("Makina initialized")
    expect(moves[0]).toEqual({
      sessionID: "test",
      directory: join(root, "new project"),
      delivery: "steer",
    })
    expect(String(prompts[0]?.text)).toContain("Current session moved")
    await command.execute({
      sessionID: "test",
      prompt: { text: ".git" },
      delivery: "steer",
    } as never)
    expect(String(prompts[1]?.text)).toContain("Makina initialization failed")
    expect(moves).toHaveLength(1)
    await command.execute({ sessionID: "test", prompt: { text: "" }, delivery: "steer" } as never)
    expect(String(prompts[2]?.text)).toContain("Makina initialized")
  } finally {
    await dispose()
  }
})

test("init moves the same session to absolute and session-relative paths", async () => {
  const { command, prompts, moves, dispose } = await initCommandFixture()
  try {
    const target = join(root, "absolute", "project")
    await command.execute({
      sessionID: "test",
      prompt: { text: target },
      delivery: "steer",
    } as never)
    expect(moves[0]?.directory).toBe(target)
    await command.execute({
      sessionID: "test",
      prompt: { text: "../sibling project" },
      delivery: "steer",
    } as never)
    expect(moves[1]?.directory).toBe(join(root, "absolute", "sibling project"))
    expect(String(prompts[1]?.text)).toContain("Current session moved")
  } finally {
    await dispose()
  }
})

test("init awaits deferred host movement without falsely reporting the stale metadata", async () => {
  const { command, prompts, moves, dispose, events } = await initCommandFixture("delayed")
  try {
    await command.execute({
      sessionID: "test",
      prompt: { text: "project" },
      delivery: "steer",
    } as never)
    expect(moves).toHaveLength(1)
    expect(String(prompts[0]?.text)).toContain(`Current session moved to ${join(root, "project")}`)
    expect(String(prompts[0]?.text)).not.toContain("failed")
    expect(events.active()).toBe(0)
  } finally {
    await dispose()
  }
})

test.each(["failure", "stale", "missing"])(
  "init reports unsuccessful session movement: %s",
  async (mode) => {
    const { command, prompts, dispose } = await initCommandFixture(mode)
    try {
      await command.execute({
        sessionID: "test",
        prompt: { text: "project" },
        delivery: "steer",
      } as never)
      expect(String(prompts[0]?.text)).toContain("Makina initialization failed")
      expect(String(prompts[0]?.text)).not.toContain("Current session moved")
      if (mode === "missing") {
        await expect(readFile(join(root, "project/docs/plans/README.md"))).rejects.toThrow()
      } else {
        expect(String(prompts[0]?.text)).toContain("repository initialized")
        expect(String(prompts[0]?.text)).toContain("session move failed")
      }
    } finally {
      await dispose()
    }
  },
)

test("an unreadable existing config is refused as tool content, never read as defaults", async () => {
  const config = await fixture()
  await mkdir(join(root, ".makina/factory.toml"), { recursive: true })
  await writeFile(join(root, ".makina/factory.toml/keep"), "user data")
  const results = await Promise.all(
    [
      { action: "get", root },
      { action: "set", root, values: { concurrency: 2 } },
    ].map(async (input) => JSON.parse((await config(input)).content) as Record<string, unknown>),
  )
  for (const result of results) {
    expect(result.ok).toBe(false)
    expect(String(result.error)).toContain("refused: cannot read")
    expect(result).not.toHaveProperty("config")
  }
  expect(await readFile(join(root, ".makina/factory.toml/keep"), "utf8")).toBe("user data")
})

test("config tool edits the session's checkout root when root is omitted", async () => {
  const config = await fixture()
  await mkdir(join(root, "src"))
  const written = JSON.parse(
    (await config({ action: "set", values: { concurrency: EDITED_CONCURRENCY } }, "nested-session"))
      .content,
  ) as { ok: boolean }
  expect(written.ok).toBe(true)
  expect(await readFile(join(root, ".makina/factory.toml"), "utf8")).toContain(
    `concurrency = ${EDITED_CONCURRENCY}`,
  )
  const read = JSON.parse((await config({ action: "get" }, "nested-session")).content) as {
    exists: boolean
    config: { concurrency: number }
  }
  expect(read.exists).toBe(true)
  expect(read.config.concurrency).toBe(EDITED_CONCURRENCY)
})

test("config tool refuses a subdirectory root instead of writing a config nothing reads", async () => {
  const config = await fixture()
  const nested = join(root, "src")
  await mkdir(nested)
  const results = await Promise.all(
    ["get", "set"].map(
      async (action) =>
        JSON.parse((await config({ action, root: nested, values: {} })).content) as {
          ok: boolean
          error: string
        },
    ),
  )
  for (const result of results) {
    expect(result.ok).toBe(false)
    expect(result.error).toContain(`use ${root}`)
  }
  expect(await Bun.file(join(nested, ".makina/factory.toml")).exists()).toBe(false)
})

test("config tool refuses another repository's root and a non-Git session", async () => {
  const config = await fixture()
  const other = await mkdtemp(join(tmpdir(), "makina-plugin-other-"))
  const outside = join(root, "..", `${basename(root)}-outside`)
  await mkdir(outside)
  try {
    await gitOk(other, ["init", "-q", "-b", "main"])
    const foreign = JSON.parse(
      (await config({ action: "set", root: other, values: { concurrency: 2 } })).content,
    ) as { ok: boolean; error: string }
    expect(foreign.ok).toBe(false)
    expect(foreign.error).toContain("is not this session's repository root")
    expect(await Bun.file(join(other, ".makina/factory.toml")).exists()).toBe(false)
    const unbound = JSON.parse((await config({ action: "get" }, "outside-session")).content) as {
      ok: boolean
      error: string
    }
    expect(unbound.ok).toBe(false)
    expect(unbound.error).toContain("is not a git repository")
  } finally {
    await rm(other, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

test("a hung host session lookup refuses with a timeout instead of hanging the command", async () => {
  let cancelled = false
  const api = {
    get: (_input: unknown, options?: { signal?: AbortSignal }) => {
      options?.signal?.addEventListener("abort", () => {
        cancelled = true
      })
      return new Promise<never>(() => undefined)
    },
  }
  await expect(
    sessionLocation(api as never, "test-session", undefined, HUNG_LOOKUP_TIMEOUT_MS),
  ).rejects.toThrow("host session lookup timed out")
  expect(cancelled).toBe(true)
})

test("a session lookup honours caller cancellation and supported location shapes", async () => {
  const caller = new AbortController()
  caller.abort()
  const never = { get: () => new Promise<never>(() => undefined) }
  await expect(sessionLocation(never as never, "test-session", caller.signal)).rejects.toThrow(
    "interrupted",
  )
  const shapes = [
    { location: { directory: "/checkout/a" } },
    { location: "/checkout/b" },
    { directory: { directory: "/checkout/c" } },
  ]
  const resolved = await Promise.all(
    shapes.map((info) =>
      sessionLocation({ get: () => Promise.resolve(info) } as never, "test-session"),
    ),
  )
  expect(resolved).toEqual(["/checkout/a", "/checkout/b", "/checkout/c"])
  await expect(
    sessionLocation({ get: () => Promise.resolve({}) } as never, "test-session"),
  ).rejects.toThrow("cannot determine the session's repository directory")
})

test("plugin cleanup runs every later step after a failing one and still rejects", async () => {
  const order: string[] = []
  const step = (name: string, failure?: Error) => async (): Promise<void> => {
    await Promise.resolve()
    order.push(name)
    if (failure) throw failure
  }
  const repairFailure = new Error("repair session finish failed")
  const drainFailure = new Error("drain failed")
  const outcome = disposeInOrder([
    step("planning"),
    step("repairs", repairFailure),
    step("sessions"),
    step("drain", drainFailure),
  ])
  const error = await outcome.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(order).toEqual(["planning", "repairs", "sessions", "drain"])
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toEqual([repairFailure, drainFailure])
  expect((error as AggregateError).message).toBe(
    "makina plugin cleanup failed: repair session finish failed; drain failed",
  )
})

test("plugin cleanup keeps its step order strictly sequential and resolves when all succeed", async () => {
  const events: string[] = []
  const slow = async (): Promise<void> => {
    events.push("first:start")
    await new Promise((resolveStep) => setTimeout(resolveStep, 1))
    events.push("first:end")
  }
  const fast = (): Promise<void> => {
    events.push("second")
    return Promise.resolve()
  }
  await disposeInOrder([slow, fast])
  expect(events).toEqual(["first:start", "first:end", "second"])
})
