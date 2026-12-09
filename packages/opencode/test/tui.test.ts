import { afterEach, expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CONFIG_COMMAND_NAME, LAND_STRATEGY_CONFIG_KEY } from "@makina/core/commandText.ts"
import { parseFactoryConfig, readFactoryConfigText } from "@makina/core/config.ts"
import { MODEL_ROLES } from "@makina/core/configModels.ts"
import { gitOk } from "@makina/core/git.ts"
import { noop } from "@makina/core/noop.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { LAND_STRATEGIES } from "@makina/core/types.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { READABLE_TOAST_DURATION_MS } from "../src/tuiCommand.ts"
import plugin from "../tui.ts"
import { outcome } from "./tuiModelHarness.ts"

const EXPECTED_CONCURRENCY = 3
const EDITED_CONCURRENCY = 5
const scratch = scratchDirectories("makina-tui-")
let root = ""
let cleanup: (() => void | Promise<void>) | undefined
afterEach(async () => {
  await cleanup?.()
  cleanup = undefined
  if (root) {
    await rm(root, { recursive: true, force: true })
  }
})

/** A client that records each created session's input and answers with one fixed new session. */
function fakeClient(created: unknown[]) {
  return {
    session: {
      create: (input: unknown) => {
        created.push(input)
        return Promise.resolve({ id: "new-session" })
      },
    },
  }
}

async function fixture(
  answers: string[] = [],
  nested = false,
  onSelect?: () => Promise<void>,
  git = true,
) {
  root = await scratch()
  if (git) {
    await gitOk(root, ["init", "-q", "-b", "main"])
  }
  let directory = root
  if (nested) {
    directory = join(root, "src")
    await mkdir(directory)
  }
  const commands = new Map<string, { run: () => void }>()
  const alerts: unknown[] = []
  const created: unknown[] = []
  const routes: unknown[] = []
  const selects: unknown[] = []
  const { promise: completion, resolve: complete } = Promise.withResolvers<unknown>()
  const { promise: alerted, resolve: alert } = Promise.withResolvers<unknown>()
  const context = {
    location: { directory },
    storage: {
      store: (_key: string, input: { initial: unknown }) => [
        input.initial,
        () => Promise.resolve(),
      ],
    },
    data: { session: { list: () => [] }, location: { default: () => ({ directory: root }) } },
    client: fakeClient(created),
    keymap: {
      layer: (factory: () => { commands: Array<{ id: string; run: () => void }> }) => {
        for (const command of factory().commands) {
          commands.set(command.id, command)
        }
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
          complete(input)
        },
      },
      dialog: {
        prompt: () => Promise.resolve(answers.shift()),
        select: async (input: unknown) => {
          selects.push(input)
          await onSelect?.()
          return "squash"
        },
        alert: (input: unknown) => {
          alerts.push(input)
          alert(input)
          return Promise.resolve()
        },
      },
    },
  } as unknown as TuiContext
  cleanup = (await plugin.setup(context)) ?? undefined
  return { commands, alerts, created, routes, selects, completion, alerted }
}

test("config picker rejects fractional and partially numeric concurrency", async () => {
  const h = await fixture(["main", "2.5", "2junk", "3"], true)
  h.commands.get("makina.config")?.run()
  await outcome(h)
  expect(h.alerts).toHaveLength(2)
  expect(parseFactoryConfig(await readFactoryConfigText(root)).concurrency).toBe(
    EXPECTED_CONCURRENCY,
  )
})

test("config picker writes nothing after every concurrency attempt is invalid", async () => {
  const h = await fixture(["develop", "0", "x", "-1", "4"])
  h.commands.get("makina.config")?.run()
  expect(await outcome(h)).toMatchObject({ message: "Cancelled — nothing written" })
  expect(h.alerts).toHaveLength(EXPECTED_CONCURRENCY)
  expect(h.alerts.at(-1)).toMatchObject({
    message: expect.stringContaining("nothing will be written"),
  })
  expect(await readFactoryConfigText(root)).toBe("")
})

test("config picker preserves edits made to factory.toml while its dialogs were open", async () => {
  const h = await fixture(["develop", String(EDITED_CONCURRENCY)], false, async () => {
    await mkdir(join(root, ".makina"), { recursive: true })
    await writeFile(
      join(root, ".makina", "factory.toml"),
      'land_strategy = "merge"\n\n[models]\nreviewer = "provider/model"\n',
    )
  })
  h.commands.get("makina.config")?.run()
  expect(await outcome(h)).toMatchObject({ title: "Factory settings written" })
  const config = parseFactoryConfig(await readFactoryConfigText(root))
  expect(config.models.reviewer).toBe("provider/model")
  expect(config.baseBranch).toBe("develop")
  expect(config.concurrency).toBe(EDITED_CONCURRENCY)
  // The user kept the land strategy they saw, so the concurrent change is not reverted.
  expect(config.landStrategy).toBe("merge")
  const text = await readFile(join(root, ".makina", "factory.toml"), "utf8")
  expect(text.endsWith("\n")).toBe(true)
  expect((await readdir(join(root, ".makina"))).filter((name) => name.endsWith(".tmp"))).toEqual([])
})

const INVALID_FACTORY_TOML = "concurrency = 0\n"

async function writeInvalidFactoryToml(): Promise<void> {
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", "factory.toml"), INVALID_FACTORY_TOML)
}

test("config picker refuses an invalid factory.toml before any dialog opens", async () => {
  const answers = ["develop", String(EDITED_CONCURRENCY)]
  const h = await fixture(answers)
  await writeInvalidFactoryToml()
  h.commands.get("makina.config")?.run()
  expect(await h.alerted).toMatchObject({
    title: "factory.toml is invalid",
    message: expect.stringContaining(`Fix the file and run /${CONFIG_COMMAND_NAME} again.`),
  })
  expect(h.alerts).toHaveLength(1)
  expect(h.selects).toEqual([])
  expect(answers).toEqual(["develop", String(EDITED_CONCURRENCY)])
  expect(await readFile(join(root, ".makina", "factory.toml"), "utf8")).toBe(INVALID_FACTORY_TOML)
})

test("config picker refuses to write over a factory.toml broken while its dialogs were open", async () => {
  const h = await fixture(["develop", String(EDITED_CONCURRENCY)], false, writeInvalidFactoryToml)
  h.commands.get("makina.config")?.run()
  expect(await h.alerted).toMatchObject({ title: "Refused" })
  expect(h.alerts).toHaveLength(1)
  expect(await readFile(join(root, ".makina", "factory.toml"), "utf8")).toBe(INVALID_FACTORY_TOML)
  expect((await readdir(join(root, ".makina"))).filter((name) => name.endsWith(".tmp"))).toEqual([])
})

test("config picker offers exactly the supported land strategies, each described", async () => {
  const h = await fixture(["main", "3"])
  h.commands.get("makina.config")?.run()
  await outcome(h)
  expect(h.selects).toHaveLength(1)
  const { options } = h.selects[0] as {
    options: Array<{ title: string; value: string; description: string }>
  }
  expect(options.map((option) => option.value)).toEqual([...LAND_STRATEGIES])
  for (const option of options) {
    expect(option.title).toBe(option.value)
    expect(option.description.length).toBeGreaterThan(0)
  }
})

test("dashboard creation refuses to silently use the catalog default model", async () => {
  const h = await fixture()
  h.commands.get("makina.dashboard.open")?.run()
  expect(await outcome(h)).toMatchObject({
    title: "Select a model first",
    variant: "error",
    duration: READABLE_TOAST_DURATION_MS,
  })
  expect(h.created).toEqual([])
})

test("the TUI entry installs every role model command", async () => {
  const h = await fixture()
  for (const role of MODEL_ROLES) {
    expect(h.commands.has(`makina.${role}-model`)).toBe(true)
  }
  expect(h.commands.has("makina.model-reset")).toBe(true)
  expect(h.commands.has("makina.model")).toBe(true)
})

test("the TUI takes a typed /makina-init and /makina-approve with their arguments, and no other server command", async () => {
  const h = await fixture()
  expect(h.commands.get("makina.approve")).toMatchObject({
    slash: { name: "makina-approve", arguments: true },
  })
  expect(h.commands.get("makina.init")).toMatchObject({
    slash: { name: "makina-init", arguments: true },
  })
  expect(h.commands.has("makina.implement")).toBe(false)
})

test("the TUI does not shadow the server's model-led repair command", async () => {
  const h = await fixture()
  expect(h.commands.has("makina.repair")).toBe(false)
})

test("the TUI registers the run panel slot and no narrow sidebar slot or toggle", async () => {
  const h = await fixture()
  const slots: string[] = []
  const dispatched: string[] = []
  const binds = new Map<string, string | false | undefined>()
  // The fixture's slot stub records nothing, so re-run setup against one that does.
  const sidebarContext = {
    location: { directory: root },
    keymap: {
      layer: (
        factory: () => {
          commands: Array<{ id: string; run: () => void; bind?: string | false }>
        },
      ) => {
        for (const command of factory().commands) {
          h.commands.set(command.id, command)
          binds.set(command.id, command.bind)
        }
      },
      dispatch: (id: string) => {
        dispatched.push(id)
      },
    },
    ui: {
      slot: (claim: { append?: string }) => {
        slots.push(claim.append ?? "")
        return noop
      },
    },
    data: { session: { list: () => [] }, location: { default: () => ({ directory: root }) } },
    storage: {
      store: (_key: string, input: { initial: unknown }) => [
        input.initial,
        () => Promise.resolve(),
      ],
    },
  } as unknown as TuiContext
  const sidebarCleanup = (await plugin.setup(sidebarContext)) ?? undefined
  try {
    expect(slots).toContain("session.panel")
    expect(slots).not.toContain("sidebar.content")
    expect(h.commands.get("makina.sidebar.toggle")).toBeUndefined()
    expect(h.commands.get("makina.run.panel")).toBeDefined()
    expect(binds.get("makina.run.panel")).toBeUndefined()
    expect(dispatched).toEqual([])
  } finally {
    await sidebarCleanup?.()
  }
})

test("plan browsing uses the dashboard without a standalone review command or route", async () => {
  const h = await fixture()
  expect(h.commands.has("makina.dashboard.open")).toBe(true)
  expect(h.commands.has("makina.plan.review")).toBe(false)
  expect(h.routes).toEqual([])
})

test("config picker writes only the confirmed changes and summarizes each setting", async () => {
  const defaults = parseFactoryConfig("")
  const h = await fixture(["release", String(EDITED_CONCURRENCY)])
  h.commands.get("makina.config")?.run()
  expect(await outcome(h)).toEqual({
    title: "Factory settings written",
    message: `base_branch: ${defaults.baseBranch} → release · land_strategy: ${defaults.landStrategy} · concurrency: ${defaults.concurrency} → ${EDITED_CONCURRENCY}`,
    variant: "success",
    duration: 6000,
  })
  const text = await readFile(join(root, ".makina", "factory.toml"), "utf8")
  const config = parseFactoryConfig(text)
  expect(config.baseBranch).toBe("release")
  expect(config.concurrency).toBe(EDITED_CONCURRENCY)
  expect(config.landStrategy).toBe(defaults.landStrategy)
  expect(text).not.toContain(LAND_STRATEGY_CONFIG_KEY)
  expect(h.alerts).toEqual([])
})

test("config picker reports unchanged settings without writing a file", async () => {
  const defaults = parseFactoryConfig("")
  const h = await fixture(["", String(defaults.concurrency)])
  h.commands.get("makina.config")?.run()
  expect(await outcome(h)).toMatchObject({ message: "Nothing to change — settings untouched" })
  expect(await readFactoryConfigText(root)).toBe("")
})

test("config picker refuses a directory outside a git repository before any dialog", async () => {
  const h = await fixture(["develop", "4"], false, undefined, false)
  h.commands.get("makina.config")?.run()
  expect(await outcome(h)).toMatchObject({
    title: "Makina config refused",
    message: expect.stringContaining("is not a git repository"),
    variant: "error",
    duration: READABLE_TOAST_DURATION_MS,
  })
  expect(h.alerts).toEqual([])
  expect(await readFactoryConfigText(root)).toBe("")
})
