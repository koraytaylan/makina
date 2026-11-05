import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { commandLabel } from "../src/claude/commandCatalog.ts"
import { ALTERNATE_BASE_BRANCH, CONCURRENCY_CHOICES } from "../src/claude/settingsPicker.ts"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  LAND_STRATEGY_CONFIG_KEY,
} from "../src/commandText.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import { LOCAL_FACTORY_SETTINGS } from "../src/gitStatus.ts"
import { DEFAULT_BASE_BRANCH, LAND_STRATEGIES } from "../src/types.ts"
import {
  command,
  commandRunHandler,
  configFile,
  inSession,
  repository,
  textOf,
} from "./claudeBridgeHarness.ts"
import { answerDialog, DISMISSED } from "./claudeModUiHarness.ts"
import { parsedConfigOf, scratch } from "./claudeSettingsPickerFixture.ts"
import { withStateHome } from "./env.ts"
import { pinHermeticGitIdentity } from "./init.ts"

pinHermeticGitIdentity()

/** The concurrency the picker tests pick. */
const PICKED_CONCURRENCY = 3

test(`a bare interactive /${CONFIG_COMMAND_NAME} asks for the setting, then the value, and writes it`, () =>
  withStateHome("claude-settings-picker-config-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [CONCURRENCY_CONFIG_KEY, String(PICKED_CONCURRENCY)])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${CONCURRENCY_CONFIG_KEY} set to ${PICKED_CONCURRENCY}.`)
      expect(asked[0]?.question).toContain(`${BASE_BRANCH_CONFIG_KEY} = ${DEFAULT_BASE_BRANCH}`)
      expect(asked[0]?.options).toEqual([...CONFIG_EDIT_KEYS])
      expect(asked[1]?.options).toEqual([...CONCURRENCY_CHOICES])
      const text = await configFile(root)
      expect(parsedConfigOf(text)?.concurrency).toBe(PICKED_CONCURRENCY)
    })
  }))

test("a picked land strategy is written with the two strategies as its choices", () =>
  withStateHome("claude-settings-picker-land-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [LAND_STRATEGY_CONFIG_KEY, "merge"])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${LAND_STRATEGY_CONFIG_KEY} set to merge.`)
      expect(asked[1]?.options).toEqual([...LAND_STRATEGIES])
      const text = await configFile(root)
      expect(parsedConfigOf(text)?.landStrategy).toBe("merge")
    })
  }))

test("a picked base branch offers the default and main, and a typed branch is written", () =>
  withStateHome("claude-settings-picker-base-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [BASE_BRANCH_CONFIG_KEY, "release"])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${BASE_BRANCH_CONFIG_KEY} set to release.`)
      expect(asked[1]?.options).toEqual([DEFAULT_BASE_BRANCH, ALTERNATE_BASE_BRANCH])
      const text = await configFile(root)
      expect(parsedConfigOf(text)?.baseBranch).toBe("release")
    })
  }))

test(`dismissing the setting step of /${CONFIG_COMMAND_NAME} writes nothing`, () =>
  withStateHome("claude-settings-picker-cancel-setting-", async () => {
    const root = await repository(scratch)
    textOf(
      await command(root, CONFIG_COMMAND_NAME, `${CONCURRENCY_CONFIG_KEY} ${PICKED_CONCURRENCY}`),
    )
    const seeded = await configFile(root)
    expect(parsedConfigOf(seeded)?.concurrency).toBe(PICKED_CONCURRENCY)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [DISMISSED])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(CONFIG_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(1)
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test(`dismissing the value step of /${CONFIG_COMMAND_NAME} writes nothing`, () =>
  withStateHome("claude-settings-picker-cancel-value-", async () => {
    const root = await repository(scratch)
    textOf(
      await command(root, CONFIG_COMMAND_NAME, `${CONCURRENCY_CONFIG_KEY} ${PICKED_CONCURRENCY}`),
    )
    const seeded = await configFile(root)
    expect(parsedConfigOf(seeded)?.concurrency).toBe(PICKED_CONCURRENCY)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [CONCURRENCY_CONFIG_KEY, DISMISSED])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(CONFIG_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(2)
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test("a value the editor refuses is refused by the engine, and nothing is written", () =>
  withStateHome("claude-settings-picker-refused-config-", async () => {
    const root = await repository(scratch)
    textOf(
      await command(root, CONFIG_COMMAND_NAME, `${CONCURRENCY_CONFIG_KEY} ${PICKED_CONCURRENCY}`),
    )
    const seeded = await configFile(root)
    await inSession(root, true, async ({ hooks, fake }) => {
      answerDialog(fake.ctx, [CONCURRENCY_CONFIG_KEY, "0"])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toContain(`${CONCURRENCY_CONFIG_KEY} must be an integer >= 1`)
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test("settings the engine cannot read open no picker and say why", () =>
  withStateHome("claude-settings-picker-unreadable-", async () => {
    const root = await repository(scratch)
    const settings = join(root, LOCAL_FACTORY_SETTINGS)
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, "concurrency = [\n")
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(asked).toHaveLength(0)
      expect(reply.text).toContain(
        `${commandLabel(CONFIG_COMMAND_NAME)} did not run: ${UNEXPECTED_FAILURE_CAUSE}`,
      )
      expect(reply.text).not.toContain("cancelled")
      expect(await readFile(settings, "utf8")).toBe("concurrency = [\n")
    })
  }))

test(`the typed /${CONFIG_COMMAND_NAME} form runs the engine unchanged and asks nothing`, () =>
  withStateHome("claude-settings-picker-typed-config-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, CONFIG_COMMAND_NAME)(fake.ctx, {
        args: `${CONCURRENCY_CONFIG_KEY} ${PICKED_CONCURRENCY}`,
      })
      expect(reply.text).toBe(`${CONCURRENCY_CONFIG_KEY} set to ${PICKED_CONCURRENCY}.`)
      expect(asked).toHaveLength(0)
    })
  }))
