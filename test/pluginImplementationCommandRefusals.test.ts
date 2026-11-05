import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { cp, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { liveApprovals } from "../src/approvalControl.ts"
import {
  APPROVE_COMMAND_NAME,
  IMPLEMENT_COMMAND_NAME,
  PLAN_COMMAND_NAME,
} from "../src/commandText.ts"
import { SESSION_ID_FIELD } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { listPlanningRecords } from "../src/planningRecords.ts"
import { CommandSessions } from "./commandSessions.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import {
  COMMAND_STATE_PREFIX,
  cleanUpCommandFixtures,
  command,
  IMPLEMENTATION_TEST_TIMEOUT_MS,
  repository,
  root,
} from "./pluginImplementationHarness.ts"
import {
  APPROVAL_SLUG,
  eventually,
  reviewedPlanningBranch,
  runCommand,
} from "./pluginImplementationScenarios.ts"

setDefaultTimeout(IMPLEMENTATION_TEST_TIMEOUT_MS)
const scratch = scratchDirectories("makina-command-")
afterEach(cleanUpCommandFixtures)

test("the implementation command refuses an unknown plan before admitting a model turn", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 99` },
    delivery: "steer",
  } as never)
  expect(api.parentPrompts).toEqual([])
  expect(api.lastNotice()).toContain("Makina implementation refused:")
  expect(api.children).toEqual([])
})

test("the implementation command refuses an invalid config or plan before admitting a model turn", async () => {
  await repository()
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  const run = () =>
    implement.execute({
      [SESSION_ID_FIELD]: "parent",
      prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 1` },
      delivery: "steer",
    } as never)
  const configPath = join(root, ".makina/factory.toml")
  const config = await readFile(configPath, "utf8")
  await writeFile(configPath, "concurrency = = 2\n")
  await run()
  expect(api.lastNotice()).toContain("Makina implementation refused:")
  expect(api.lastNotice()).toContain("is not valid TOML")
  await writeFile(configPath, config)
  // A published plan whose only task packet lost its frontmatter cannot be loaded.
  await writeFile(join(root, "docs/plans/0001-result/tasks/0101-result.md"), "# no frontmatter\n")
  await run()
  expect(api.lastNotice()).toContain("Makina implementation refused:")
  expect(api.lastNotice()).toContain("missing YAML frontmatter")
  expect(api.notices).toHaveLength(2)
  expect(api.parentPrompts).toEqual([])
  expect(api.children).toEqual([])
})

test("the implementation command refuses an existing unpublished directory before admitting a model turn", async () => {
  await repository()
  await cp(join(root, "docs/plans/0001-result"), join(root, "drafts/0001-result"), {
    recursive: true,
  })
  const api = new CommandSessions(() => root)
  const { command: implement } = await command(api)
  const plans = ["src", "drafts/0001-result"]
  await Promise.all(
    plans.map((plan) =>
      implement.execute({
        [SESSION_ID_FIELD]: "parent",
        prompt: { text: `/${IMPLEMENT_COMMAND_NAME} ${plan}` },
        delivery: "steer",
      } as never),
    ),
  )
  const refusal =
    "Makina implementation refused: implementation requires the published plan under docs/plans"
  expect(api.notices.map((notice) => notice.description)).toEqual(plans.map(() => refusal))
  expect(api.parentPrompts).toEqual([])
  expect(api.children).toEqual([])
})

test("the implementation command refuses a session outside Git before admitting a model turn", async () => {
  await repository()
  const outside = await scratch()
  const api = new CommandSessions(() => root)
  api.locate("parent", outside)
  const { command: implement } = await command(api)
  await implement.execute({
    [SESSION_ID_FIELD]: "parent",
    prompt: { text: `/${IMPLEMENT_COMMAND_NAME} 1` },
    delivery: "steer",
  } as never)
  // The not-a-git-repository refusal is a non-resuming notice: no prompt reaches the model.
  expect(api.parentPrompts).toEqual([])
  expect(api.lastNotice()).toBe(`Makina implementation refused: ${outside} is not a git repository`)
  expect(api.notices.at(-1)).toMatchObject({ resume: false, delivery: "steer" })
  expect(api.children).toEqual([])
})

test("bare command names report usage instead of admitting their name as an argument", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    const api = new CommandSessions(() => root)
    const { commands, dispose } = await command(api)
    try {
      await runCommand(commands, IMPLEMENT_COMMAND_NAME, { text: `/${IMPLEMENT_COMMAND_NAME}` })
      expect(api.lastNotice()).toContain(`Usage: /${IMPLEMENT_COMMAND_NAME} <plan-dir>`)
      await runCommand(commands, PLAN_COMMAND_NAME, { text: `/${PLAN_COMMAND_NAME} ` })
      expect(api.lastNotice()).toContain(`Usage: /${PLAN_COMMAND_NAME} <objective>`)
      await runCommand(commands, APPROVE_COMMAND_NAME, { text: `/${APPROVE_COMMAND_NAME}` })
      // A selection refusal is reported directly; nothing was admitted, so nothing "started".
      expect(api.lastNotice()).toBe(
        "Makina plan approval failed: select one planning branch: none available",
      )
      expect(
        api.notices.some((notice) => String(notice.description).includes("approval started")),
      ).toBe(false)
      // Usage and refusals are non-resuming notices: no model turn was admitted at all.
      expect(api.parentPrompts).toEqual([])
      expect(api.notices.every((notice) => notice.resume === false)).toBe(true)
      expect(api.children).toEqual([])
    } finally {
      await dispose()
    }
  })
})

test("a plugin unload cancels a background plan approval before anything lands", async () => {
  await repository()
  await withStateHome(COMMAND_STATE_PREFIX, async () => {
    await reviewedPlanningBranch()
    const base = await revParse(root, "HEAD")
    const api = new CommandSessions(() => root)
    let unloading: Promise<void> | undefined
    let disposeInstance: (() => Promise<void>) | undefined
    const { commands, dispose } = await command(api, true, undefined, {
      setup: {
        log: (message: string) => {
          // The host unloads the plugin once the first approval proof starts.
          if (message.startsWith("approval proof 1/1")) {
            unloading ??= disposeInstance?.()
          }
        },
      },
    })
    disposeInstance = dispose
    const failure = "Makina plan approval failed: plugin unloaded"
    const descriptions = () => api.notices.map((notice) => String(notice.description))
    await runCommand(commands, APPROVE_COMMAND_NAME, {
      text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
    })
    expect(await eventually(() => unloading !== undefined)).toBe(true)
    await unloading
    // The unload waited for the held approval, whose failure report was already delivered.
    const started = descriptions().findIndex((text) => text.includes("approval started"))
    expect(started).toBeGreaterThanOrEqual(0)
    expect(descriptions().indexOf(failure)).toBeGreaterThan(started)
    expect(descriptions().some((text) => text.includes("squash-merged"))).toBe(false)
    expect(await revParse(root, "HEAD")).toBe(base)
    expect((await listPlanningRecords(root))[0].approvedOid).toBeUndefined()
    expect(await liveApprovals(root)).toEqual([])
    expect(await gitOk(root, ["worktree", "list", "--porcelain"])).not.toContain("approval")
    // A later command against the unloaded instance is refused before anything starts.
    const before = api.notices.length
    await runCommand(commands, APPROVE_COMMAND_NAME, {
      text: `/${APPROVE_COMMAND_NAME} plans/${APPROVAL_SLUG}`,
    })
    expect(descriptions().slice(before)).toEqual([failure])
    expect(await revParse(root, "HEAD")).toBe(base)
  })
})
