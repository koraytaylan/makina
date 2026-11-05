import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MODEL_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { NO_COORDINATOR_MESSAGE } from "../src/claude/settingsCommands.ts"
import { CONFIG_COMMAND_NAME, CONFIRM_FLAG, MODEL_RESET_COMMAND_NAME } from "../src/commandText.ts"
import { loadFactoryConfig } from "../src/config.ts"
import { editedRoleModel } from "../src/configModelEdit.ts"
import { ROLE_LABELS } from "../src/modelPicker.ts"
import { command, configFile, reasonOf, repository, textOf } from "./claudeBridgeHarness.ts"
import { scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-phase4-settings-")

/** A concurrency the config tests set and read back. */
const CONCURRENCY = 3

/** The setting lines /makina-config prints, one per line. */
const BASE_BRANCH_LINE = /^base_branch = \S+$/mu
const LAND_STRATEGY_LINE = /^land_strategy = \S+$/mu
const CONCURRENCY_LINE = /^concurrency = \d+$/mu

/** A settings file with the one role override this host never uses, valid as OpenCode keeps it. */
const MODELS_WITH_ORCHESTRATOR = editedRoleModel("", "orchestrator", "haiku#low")

/** The usage line /makina-model prints without its arguments. */
const MODEL_USAGE = /^Usage: /u

test(`/${CONFIG_COMMAND_NAME} shows the factory settings when the checkout has no config file`, async () => {
  const root = await repository(scratch)
  const text = textOf(await command(root, CONFIG_COMMAND_NAME))
  expect(text).toMatch(BASE_BRANCH_LINE)
  expect(text).toMatch(LAND_STRATEGY_LINE)
  expect(text).toMatch(CONCURRENCY_LINE)
  expect(await configFile(root)).toBeUndefined()
})

test(`/${CONFIG_COMMAND_NAME} sets concurrency, and repeating the same value changes nothing`, async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, CONFIG_COMMAND_NAME, `concurrency ${CONCURRENCY}`))).toBe(
    `concurrency set to ${CONCURRENCY}.`,
  )
  expect((await loadFactoryConfig(root)).concurrency).toBe(CONCURRENCY)
  const before = await configFile(root)
  expect(textOf(await command(root, CONFIG_COMMAND_NAME, `concurrency ${CONCURRENCY}`))).toBe(
    `concurrency is already ${CONCURRENCY}; nothing changed.`,
  )
  expect(await configFile(root)).toBe(before)
})

test(`/${CONFIG_COMMAND_NAME} refuses an unknown setting and leaves the checkout without a config file`, async () => {
  const root = await repository(scratch)
  const refused = await command(root, CONFIG_COMMAND_NAME, "reviewers 2")
  expect(reasonOf(refused)).toBe("command-failed")
  expect(refused.ok === false && refused.message).toContain("unknown setting")
  expect(await configFile(root)).toBeUndefined()
})

test(`/${MODEL_COMMAND_NAME} sets a role override, and inherit removes it`, async () => {
  const root = await repository(scratch)
  expect(textOf(await command(root, MODEL_COMMAND_NAME, "architect sonnet#high"))).toBe(
    `${ROLE_LABELS.architect} model set to sonnet#high; the chat model is unchanged.`,
  )
  expect((await loadFactoryConfig(root)).models.architect).toBe("sonnet#high")
  expect(textOf(await command(root, MODEL_COMMAND_NAME, "architect inherit"))).toBe(
    `${ROLE_LABELS.architect} model set to the main chat model; the chat model is unchanged.`,
  )
  expect((await loadFactoryConfig(root)).models.architect).toBeUndefined()
})

test(`/${MODEL_COMMAND_NAME} refuses a reference outside the Claude grammar and writes nothing`, async () => {
  const root = await repository(scratch)
  textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
  const seeded = await configFile(root)
  expect(await loadFactoryConfig(root).then((config) => config.models.architect)).toBe("opus#high")
  const refused = await command(root, MODEL_COMMAND_NAME, "developer gpt-4")
  expect(reasonOf(refused)).toBe("command-failed")
  expect(refused.ok === false && refused.message).toContain("not a Claude Code model reference")
  expect(await configFile(root)).toBe(seeded)
})

test(`/${MODEL_COMMAND_NAME} refuses an unknown role and prints usage for a missing reference`, async () => {
  const root = await repository(scratch)
  expect(reasonOf(await command(root, MODEL_COMMAND_NAME, "tester sonnet#high"))).toBe(
    "command-failed",
  )
  expect(textOf(await command(root, MODEL_COMMAND_NAME, "architect"))).toMatch(MODEL_USAGE)
  expect(await configFile(root)).toBeUndefined()
})

test.each(["orchestrator", "orchestrator sonnet#high", "orchestrator inherit", "orchestrator a b"])(
  `/${MODEL_COMMAND_NAME} %s refuses with the one line saying this host has no coordinator and writes nothing`,
  async (args) => {
    const root = await repository(scratch)
    await command(root, MODEL_COMMAND_NAME, "reviewer haiku#low")
    const seeded = await configFile(root)
    const refused = await command(root, MODEL_COMMAND_NAME, args)
    expect(reasonOf(refused)).toBe("command-failed")
    expect(refused.ok === false && refused.message).toContain(NO_COORDINATOR_MESSAGE)
    expect(NO_COORDINATOR_MESSAGE).toContain("this host has no coordinator")
    expect(NO_COORDINATOR_MESSAGE).not.toContain("\n")
    expect(await configFile(root)).toBe(seeded)
  },
)

test(`/${MODEL_COMMAND_NAME} lists no orchestrator among the roles of an unknown-role refusal`, async () => {
  const root = await repository(scratch)
  const refused = await command(root, MODEL_COMMAND_NAME, "tester sonnet#high")
  expect(refused.ok === false && refused.message).toContain(
    "roles are architect, developer, reviewer",
  )
})

test(`/${MODEL_RESET_COMMAND_NAME} ${CONFIRM_FLAG} also removes a models.orchestrator a settings file keeps`, async () => {
  const root = await repository(scratch)
  await mkdir(join(root, ".makina"), { recursive: true })
  await writeFile(join(root, ".makina", "factory.toml"), MODELS_WITH_ORCHESTRATOR)
  expect((await loadFactoryConfig(root)).models.orchestrator).toBe("haiku#low")
  expect(textOf(await command(root, MODEL_RESET_COMMAND_NAME, CONFIRM_FLAG))).toBe(
    "All roles use the main chat model now; the chat model is unchanged.",
  )
  expect((await loadFactoryConfig(root)).models).toEqual({})
})

test(`/${MODEL_RESET_COMMAND_NAME} without ${CONFIRM_FLAG} names the reset and keeps every override`, async () => {
  const root = await repository(scratch)
  await command(root, MODEL_COMMAND_NAME, "reviewer haiku#low")
  expect(textOf(await command(root, MODEL_RESET_COMMAND_NAME))).toBe(
    `Resetting removes every role model override, so each role would inherit the main chat model. Run /${MODEL_RESET_COMMAND_NAME} ${CONFIRM_FLAG} to reset.`,
  )
  expect((await loadFactoryConfig(root)).models.reviewer).toBe("haiku#low")
})

test(`/${MODEL_RESET_COMMAND_NAME} ${CONFIRM_FLAG} removes every role override, and a second reset finds none`, async () => {
  const root = await repository(scratch)
  await command(root, MODEL_COMMAND_NAME, "reviewer haiku#low")
  await command(root, MODEL_COMMAND_NAME, "developer sonnet#max")
  expect(textOf(await command(root, MODEL_RESET_COMMAND_NAME, CONFIRM_FLAG))).toBe(
    "All roles use the main chat model now; the chat model is unchanged.",
  )
  expect((await loadFactoryConfig(root)).models).toEqual({})
  expect(textOf(await command(root, MODEL_RESET_COMMAND_NAME, CONFIRM_FLAG))).toBe(
    "No role model preferences to remove; every role already inherits the main chat model.",
  )
})
