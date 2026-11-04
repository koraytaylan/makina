import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { commandLabel, MODEL_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { CLAUDE_EFFORT_LEVELS, CLAUDE_MODEL_ALIASES } from "../src/claude/roleContract.ts"
import {
  ALTERNATE_BASE_BRANCH,
  CONCURRENCY_CHOICES,
  TYPED_EFFORT_LEVELS,
  TYPED_MODEL_ALIASES,
} from "../src/claude/settingsPicker.ts"
import {
  BASE_BRANCH_CONFIG_KEY,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_COMMAND_NAME,
  CONFIG_EDIT_KEYS,
  LAND_STRATEGY_CONFIG_KEY,
} from "../src/commandText.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { UNEXPECTED_FAILURE_CAUSE } from "../src/errorMessage.ts"
import { LOCAL_FACTORY_SETTINGS } from "../src/gitStatus.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "../src/modelPicker.ts"
import { DEFAULT_BASE_BRANCH, LAND_STRATEGIES } from "../src/types.ts"
import {
  answerDialog,
  command,
  commandRunHandler,
  configFile,
  DISMISSED,
  inSession,
  repository,
  textOf,
} from "./claudeBridgeHarness.ts"
import { withStateHome } from "./env.ts"
import { scratchDirectories } from "./execution.ts"
import { pinHermeticGitIdentity } from "./init.ts"

/** The parsed factory config of a settings file's text, or undefined when no file was written. */
function parsedConfigOf(
  text: string | undefined,
): ReturnType<typeof parseFactoryConfig> | undefined {
  if (text === undefined) {
    return undefined
  }
  return parseFactoryConfig(text)
}

pinHermeticGitIdentity()

const scratch = scratchDirectories("claude-settings-picker-")

/** The concurrency the picker tests pick. */
const PICKED_CONCURRENCY = 3

/** The dialog steps a model picker has asked when its effort step is dismissed: role, model and effort. */
const STEPS_BEFORE_EFFORT_CANCEL = 3

/** The role a config text sets a model for, or undefined when it inherits. */
async function roleModel(
  root: string,
  role: keyof typeof ROLE_LABELS,
): Promise<string | undefined> {
  const text = await configFile(root)
  return parsedConfigOf(text)?.models[role]
}

test(`a bare interactive /${MODEL_COMMAND_NAME} asks for the role, the model and the effort, then writes the pin`, () =>
  withStateHome("claude-settings-picker-model-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [ROLE_LABELS.architect, "opus", "high"])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(
        `${ROLE_LABELS.architect} model set to opus#high; the chat model is unchanged.`,
      )
      expect(asked.map((step) => step.options)).toEqual([
        Object.values(ROLE_LABELS),
        [INHERIT_MODEL, ...CLAUDE_MODEL_ALIASES.slice(0, -1)],
        CLAUDE_EFFORT_LEVELS.slice(0, -1),
      ])
      expect(asked.map((step) => step.question)).toEqual([
        "Which role's model?",
        `Model for ${ROLE_LABELS.architect}? Type ${TYPED_MODEL_ALIASES.join(" or ")} or a full model id under Other.`,
        `Effort for opus? Type ${TYPED_EFFORT_LEVELS.join(" or ")} under Other.`,
      ])
      expect(await roleModel(root, "architect")).toBe("opus#high")
    })
  }))

test("a typed answer with line breaks or control characters shows as one printable line in the next question", () =>
  withStateHome("claude-settings-picker-printable-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, ["Arch\nitect", "opus\u0007"])
      await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(asked.map((step) => step.question)).toEqual([
        "Which role's model?",
        `Model for Arch itect? Type ${TYPED_MODEL_ALIASES.join(" or ")} or a full model id under Other.`,
        `Effort for opus ? Type ${TYPED_EFFORT_LEVELS.join(" or ")} under Other.`,
      ])
    })
  }))

test("picking inherit for a role takes no effort step and restores the main chat model", () =>
  withStateHome("claude-settings-picker-inherit-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [ROLE_LABELS.architect, INHERIT_MODEL])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(
        `${ROLE_LABELS.architect} model set to the main chat model; the chat model is unchanged.`,
      )
      expect(asked).toHaveLength(2)
      expect(await roleModel(root, "architect")).toBeUndefined()
    })
  }))

test("a model typed under Other that already names its effort takes no effort step", () =>
  withStateHome("claude-settings-picker-typed-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, ["Developer", "fable#max"])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe("Developer model set to fable#max; the chat model is unchanged.")
      expect(asked).toHaveLength(2)
      expect(await roleModel(root, "developer")).toBe("fable#max")
    })
  }))

test(`dismissing the role step of /${MODEL_COMMAND_NAME} writes nothing`, () =>
  withStateHome("claude-settings-picker-cancel-role-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
    const seeded = await configFile(root)
    expect(await roleModel(root, "architect")).toBe("opus#high")
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [DISMISSED])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(MODEL_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(1)
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test(`dismissing the model step of /${MODEL_COMMAND_NAME} writes nothing`, () =>
  withStateHome("claude-settings-picker-cancel-model-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
    const seeded = await configFile(root)
    expect(await roleModel(root, "architect")).toBe("opus#high")
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [ROLE_LABELS.architect, DISMISSED])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(MODEL_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(2)
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test(`dismissing the effort step of /${MODEL_COMMAND_NAME} writes nothing`, () =>
  withStateHome("claude-settings-picker-cancel-effort-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
    const seeded = await configFile(root)
    expect(await roleModel(root, "architect")).toBe("opus#high")
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [ROLE_LABELS.architect, "sonnet", DISMISSED])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toBe(`${commandLabel(MODEL_COMMAND_NAME)} cancelled; nothing changed.`)
      expect(asked).toHaveLength(STEPS_BEFORE_EFFORT_CANCEL)
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test("a model the picker passes on that the grammar refuses is refused by the engine, and nothing is written", () =>
  withStateHome("claude-settings-picker-refused-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
    const seeded = await configFile(root)
    expect(await roleModel(root, "architect")).toBe("opus#high")
    await inSession(root, true, async ({ hooks, fake }) => {
      answerDialog(fake.ctx, [ROLE_LABELS.architect, "bogus", "high"])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toContain("is not a Claude Code model reference")
      expect(await configFile(root)).toBe(seeded)
    })
  }))

test(`the typed /${MODEL_COMMAND_NAME} form runs the engine unchanged and asks nothing`, () =>
  withStateHome("claude-settings-picker-typed-model-", async () => {
    const root = await repository(scratch)
    await inSession(root, true, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, {
        args: "architect sonnet#high",
      })
      expect(reply.text).toBe(
        `${ROLE_LABELS.architect} model set to sonnet#high; the chat model is unchanged.`,
      )
      expect(asked).toHaveLength(0)
      expect(await roleModel(root, "architect")).toBe("sonnet#high")
    })
  }))

test(`a bare /${MODEL_COMMAND_NAME} outside an interactive session prints its usage and asks nothing`, () =>
  withStateHome("claude-settings-picker-quiet-model-", async () => {
    const root = await repository(scratch)
    textOf(await command(root, MODEL_COMMAND_NAME, "architect opus#high"))
    const seeded = await configFile(root)
    await inSession(root, false, async ({ hooks, fake }) => {
      const asked = answerDialog(fake.ctx, [])
      const reply = await commandRunHandler(hooks, MODEL_COMMAND_NAME)(fake.ctx, { args: "" })
      expect(reply.text).toStartWith(`Usage: /${MODEL_COMMAND_NAME}`)
      expect(asked).toHaveLength(0)
      expect(await configFile(root)).toBe(seeded)
    })
  }))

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
