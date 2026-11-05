import { expect, test } from "bun:test"
import { commandLabel, MODEL_COMMAND_NAME } from "../src/claude/commandCatalog.ts"
import { CLAUDE_EFFORT_LEVELS, CLAUDE_MODEL_ALIASES } from "../src/claude/roleContract.ts"
import { TYPED_EFFORT_LEVELS, TYPED_MODEL_ALIASES } from "../src/claude/settingsPicker.ts"
import { INHERIT_MODEL, ROLE_LABELS } from "../src/modelPicker.ts"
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
