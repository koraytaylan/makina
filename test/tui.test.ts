import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { parseFactoryConfig, readFactoryConfigText } from "../src/config.ts"
import { gitOk } from "../src/git.ts"
import { noop } from "../src/noop.ts"
import plugin from "../src/tui.ts"

const EXPECTED_CONCURRENCY = 3
let root = ""
let cleanup: (() => void | Promise<void>) | undefined
afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  if (root) await rm(root, { recursive: true, force: true })
})

async function fixture(answers: string[] = [], nested = false) {
  root = await mkdtemp(join(tmpdir(), "makina-tui-"))
  await gitOk(root, ["init", "-q", "-b", "main"])
  const directory = nested ? join(root, "src") : root
  if (nested) await mkdir(directory)
  const commands = new Map<string, { run: () => void }>()
  const alerts: unknown[] = []
  const created: unknown[] = []
  const routes: unknown[] = []
  const completion = Promise.withResolvers<unknown>()
  const context = {
    location: { directory },
    storage: {
      store: (_key: string, input: { initial: unknown }) => [
        input.initial,
        () => Promise.resolve(),
      ],
    },
    data: { session: { list: () => [] }, location: { default: () => ({ directory: root }) } },
    client: {
      session: {
        create: (input: unknown) => {
          created.push(input)
          return Promise.resolve({ id: "new-session" })
        },
      },
    },
    keymap: {
      layer: (factory: () => { commands: Array<{ id: string; run: () => void }> }) => {
        for (const command of factory().commands) commands.set(command.id, command)
      },
    },
    ui: {
      slot: () => noop,
      router: {
        register: (input: unknown) => {
          routes.push(input)
          return noop
        },
      },
      model: { current: () => undefined },
      toast: {
        show: (input: unknown) => {
          completion.resolve(input)
          return Promise.resolve()
        },
      },
      dialog: {
        prompt: () => Promise.resolve(answers.shift()),
        select: () => Promise.resolve("squash"),
        alert: (input: unknown) => {
          alerts.push(input)
          return Promise.resolve()
        },
      },
    },
  } as unknown as TuiContext
  cleanup = (await plugin.setup(context)) ?? undefined
  return { commands, alerts, created, routes, completion: completion.promise }
}

test("config picker rejects fractional and partially numeric concurrency", async () => {
  const h = await fixture(["main", "2.5", "2junk", "3"], true)
  h.commands.get("makina.config")?.run()
  await h.completion
  expect(h.alerts).toHaveLength(2)
  expect(parseFactoryConfig(await readFactoryConfigText(root)).concurrency).toBe(
    EXPECTED_CONCURRENCY,
  )
})

test("dashboard creation refuses to silently use the catalog default model", async () => {
  const h = await fixture()
  h.commands.get("makina.dashboard.open")?.run()
  expect(await h.completion).toMatchObject({ title: "Select a model first", variant: "error" })
  expect(h.created).toEqual([])
})

test("the TUI entry installs every role model command", async () => {
  const h = await fixture()
  expect(h.commands.has("makina.architect-model")).toBe(true)
  expect(h.commands.has("makina.developer-model")).toBe(true)
  expect(h.commands.has("makina.reviewer-model")).toBe(true)
})

test("the TUI does not shadow the server's model-led repair command", async () => {
  const h = await fixture()
  expect(h.commands.has("makina.repair")).toBe(false)
})

test("plan browsing uses the dashboard without a standalone review command or route", async () => {
  const h = await fixture()
  expect(h.commands.has("makina.dashboard.open")).toBe(true)
  expect(h.commands.has("makina.plan.review")).toBe(false)
  expect(h.routes).toEqual([])
})
