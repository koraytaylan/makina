import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { CONFIG_COMMAND_NAME, MODEL_RESET_COMMAND_NAME } from "../src/commandText.ts"
import { parseFactoryConfig } from "../src/config.ts"
import { MODEL_ROLES } from "../src/configModels.ts"
import { INHERIT_MODEL } from "../src/modelPicker.ts"
import { READABLE_TOAST_DURATION_MS } from "../src/opencode/tuiCommand.ts"
import {
  CHAT_MODEL,
  fixture,
  removePickerFixtures,
  roleLabel,
  run,
  WITH_ALL_MODELS,
  WITH_MODELS,
} from "./tuiModelHarness.ts"

afterEach(() => removePickerFixtures())

test.each(MODEL_ROLES)("%s registers matching slash and palette commands", async (role) => {
  const h = await fixture()
  expect(h.commands.get(`makina.${role}-model`)).toMatchObject({
    title: `Makina ${roleLabel(role)} model`,
    palette: true,
    slash: { name: `makina-${role}-model` },
  })
  expect(h.commands.size).toBe(MODEL_ROLES.length + 1)
})

test("registers one command that removes every role model preference", async () => {
  const h = await fixture({ text: WITH_ALL_MODELS })
  expect(h.commands.get("makina.model-reset")).toMatchObject({
    title: "Makina model reset",
    palette: true,
    slash: { name: MODEL_RESET_COMMAND_NAME },
  })
  h.commands.get("makina.model-reset")?.run()
  expect(await h.completion).toMatchObject({ title: "Makina models reset", variant: "success" })
  const config = parseFactoryConfig(await readFile(h.path, "utf8"))
  expect(config.models).toEqual({})
  const text = await readFile(h.path, "utf8")
  expect(text).toContain("[caps] # Keep this")
  expect(text).not.toContain("architect =")
  expect(h.context.ui.model.current()).toEqual(CHAT_MODEL)
  expect(h.setVariant).not.toHaveBeenCalled()
})

test("model reset is a no-op when no role preferences exist", async () => {
  const h = await fixture({ text: 'base_branch = "main"\n' })
  h.commands.get("makina.model-reset")?.run()
  expect(await h.completion).toMatchObject({
    message: "No role model preferences to remove; every role already inherits",
    variant: "info",
  })
  expect(await readFile(h.path, "utf8")).toBe('base_branch = "main"\n')
})

test.each(MODEL_ROLES)(
  "%s saves its selected variant without changing another role or the chat",
  async (role) => {
    const h = await fixture({ text: WITH_ALL_MODELS, answers: ["openai/team/large", "high"] })
    const label = roleLabel(role)
    expect(await run(h, role)).toMatchObject({ title: `${label} model saved`, variant: "success" })
    expect(h.dialogs[0]).toMatchObject({
      title: `Makina ${label} model`,
      current: "openai/team/large",
    })
    expect(h.dialogs[1]).toMatchObject({ title: `${label} variant · Large Model`, current: "low" })
    expect(await readFile(h.path, "utf8")).toBe(
      WITH_ALL_MODELS.replace(
        `${role} = "openai/team/large#low"`,
        `${role} = "openai/team/large#high"`,
      ),
    )
    expect(h.context.ui.model.current()).toEqual(CHAT_MODEL)
    expect(h.create).not.toHaveBeenCalled()
    expect(h.switchModel).not.toHaveBeenCalled()
    expect(h.setVariant).not.toHaveBeenCalled()
  },
)

test.each(MODEL_ROLES)("%s restores inheritance without removing another role", async (role) => {
  const h = await fixture({ text: WITH_ALL_MODELS, answers: [INHERIT_MODEL] })
  expect(await run(h, role)).toMatchObject({ variant: "success" })
  expect(await readFile(h.path, "utf8")).toBe(
    WITH_ALL_MODELS.replace(`${role} = "openai/team/large#low"\n`, ""),
  )
})

test.each(MODEL_ROLES)(
  "%s cancellation at either selector leaves all settings untouched",
  async (role) => {
    const first = await fixture({ text: WITH_ALL_MODELS })
    expect(await run(first, role)).toMatchObject({ message: "Cancelled — nothing written" })
    expect(await readFile(first.path, "utf8")).toBe(WITH_ALL_MODELS)
    const variant = await fixture({
      text: WITH_ALL_MODELS,
      answers: ["openai/team/large", undefined],
    })
    expect(await run(variant, role)).toMatchObject({ message: "Cancelled — nothing written" })
    expect(await readFile(variant.path, "utf8")).toBe(WITH_ALL_MODELS)
  },
)

test.each(MODEL_ROLES)("%s reports errors with the corresponding role label", async (role) => {
  const h = await fixture({ text: "concurrency = 0\n" })
  expect(await run(h, role)).toMatchObject({
    title: `${roleLabel(role)} model failed`,
    variant: "error",
  })
  expect(h.select).not.toHaveBeenCalled()
  expect(await readFile(h.path, "utf8")).toBe("concurrency = 0\n")
})

test.each(MODEL_ROLES)(
  `%s refuses a non-repository location like /${CONFIG_COMMAND_NAME}, before any read or write`,
  async (role) => {
    const h = await fixture({ git: false })
    expect(await run(h, role)).toEqual({
      title: `${roleLabel(role)} model refused`,
      message: `${h.location.directory} is not a git repository — the factory works inside git repositories only`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    expect(h.sync).not.toHaveBeenCalled()
    expect(h.select).not.toHaveBeenCalled()
    expect(await Bun.file(h.path).exists()).toBe(false)
  },
)

test("model reset refuses a non-repository location before any read or write", async () => {
  const h = await fixture({ git: false })
  h.commands.get("makina.model-reset")?.run()
  expect(await h.completion).toMatchObject({
    title: "Makina model reset refused",
    message: `${h.location.directory} is not a git repository — the factory works inside git repositories only`,
    variant: "error",
  })
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test.each(["developer", "reviewer"] as const)(
  "%s does not borrow the architect's selected variant",
  async (role) => {
    const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", ""] })
    expect(await run(h, role)).toMatchObject({ variant: "success" })
    expect(h.dialogs[1]?.current).toBe("")
    expect(parseFactoryConfig(await readFile(h.path, "utf8")).models).toEqual({
      ...parseFactoryConfig(WITH_MODELS).models,
      [role]: "openai/team/large",
    })
  },
)
