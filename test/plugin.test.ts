import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import process from "node:process"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { gitOk } from "../src/git.ts"
import { setupMakina } from "../src/plugin.ts"
import { withPluginHooks } from "./pluginHooks.ts"

let root = ""
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

async function fixture() {
  root = await mkdtemp(join(tmpdir(), "makina-plugin-"))
  await gitOk(root, ["init", "-q", "-b", "main"])
  const tools = new Map<string, { execute: (input: unknown) => Promise<{ content: string }> }>()
  const context = {
    session: {},
    tool: {
      transform: async (callback: (editor: unknown) => void) =>
        callback({
          namespace: () => undefined,
          add: (tool: {
            name: string
            execute: (input: unknown) => Promise<{ content: string }>
          }) => tools.set(tool.name, tool),
        }),
    },
    command: {
      transform: async (callback: (editor: unknown) => void) => callback({ add: () => undefined }),
    },
  } as unknown as PluginContext
  await setupMakina(withPluginHooks(context).context)
  return tools.get("config")!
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
      get: (input: Record<string, unknown>) => {
        let directory = nested
        if (input.sessionID === "plan-orchestrator") directory = childDirectory
        return Promise.resolve({
          location: { directory },
          model: { providerID: "test", id: "model" },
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
      prompt: { text: "review the client" },
      delivery: "queue",
    } as never)
    expect(prompts[0]?.sessionID).toBe("plan-orchestrator")
    expect(String(prompts[0]?.text)).toContain(`repository you plan for is ${root}:`)
    expect(String(prompts[0]?.text)).toContain("fresh read-only reviewer subagent")
    expect(prompts[0]?.delivery).toBe("queue")
  } finally {
    if (original === undefined) delete process.env.MAKINA_DRAFTS_DIR
    else process.env.MAKINA_DRAFTS_DIR = original
    await rm(staging, { recursive: true, force: true })
  }
})

test("config tool rejects malformed values and relative roots without writing", async () => {
  const config = await fixture()
  const result = await config.execute({ action: "set", root, values: null })
  expect(JSON.parse(result.content).error).toBe("values must be an object")
  const relative = await config.execute({ action: "set", root: ".", values: {} })
  expect(JSON.parse(relative.content).ok).toBe(false)
})

test("an unreadable existing config does not become the default config", async () => {
  const config = await fixture()
  await mkdir(join(root, ".makina/factory.toml"), { recursive: true })
  await writeFile(join(root, ".makina/factory.toml/keep"), "user data")
  await expect(config.execute({ action: "get", root })).rejects.toThrow()
  await expect(
    config.execute({ action: "set", root, values: { concurrency: 2 } }),
  ).rejects.toThrow()
})
