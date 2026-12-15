import { afterEach, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import {
  CONFIG_COMMAND_NAME,
  MODEL_COMMAND_NAME,
  MODEL_RESET_COMMAND_NAME,
} from "@makina/core/commandText.ts"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { MODEL_ROLES } from "@makina/core/configModels.ts"
import { INHERIT_MODEL } from "@makina/core/modelPicker.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import { READABLE_TOAST_DURATION_MS } from "../src/tuiCommand.ts"
import {
  CHAT_MODEL,
  fixture,
  outcome,
  removePickerFixtures,
  roleLabel,
  run,
  WITH_ALL_MODELS,
  WITH_MODELS,
} from "./tuiModelHarness.ts"

const POLL = { attempts: 200, intervalMs: 5 }

/** How long a test lets a closed overview stay closed before it checks that nothing else opened. */
const SETTLE_MS = 20

afterEach(() => removePickerFixtures())

test.each(MODEL_ROLES)("%s registers matching slash and palette commands", async (role) => {
  const h = await fixture()
  expect(h.commands.get(`makina.${role}-model`)).toMatchObject({
    title: `Makina ${roleLabel(role)} model`,
    palette: true,
    slash: { name: `makina-${role}-model` },
  })
  expect(h.commands.size).toBe(MODEL_ROLES.length + 2)
})

test("registers one /makina-model overview command in the palette", async () => {
  const h = await fixture()
  expect(h.commands.get("makina.model")).toMatchObject({
    title: "Makina models",
    palette: true,
    slash: { name: MODEL_COMMAND_NAME },
  })
})

test("/makina-model lists every role's model and reopens on the role just changed", async () => {
  const h = await fixture({
    text: WITH_MODELS,
    answers: ["developer", "openai/team/large", "high", "done"],
  })
  h.commands.get("makina.model")?.run()
  expect(await pollUntil(() => h.dialogs.at(-1)?.current === "developer", POLL)).toBe(true)
  expect(h.dialogs[0]).toMatchObject({ title: "Makina models", current: undefined })
  expect(h.dialogs[0]?.options).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        title: "Architect",
        value: "architect",
        description: "openai/team/large#low",
      }),
      expect.objectContaining({
        title: "Developer",
        value: "developer",
        description: "example/developer",
      }),
      expect.objectContaining({
        title: "Reviewer",
        value: "reviewer",
        description: "Use main chat model",
      }),
    ]),
  )
  expect(h.dialogs[1]).toMatchObject({
    title: "Makina Developer model",
    current: "example/developer",
  })
  expect(h.dialogs[3]).toMatchObject({ title: "Makina models", current: "developer" })
  expect(h.dialogs[3]?.options).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: "developer", description: "openai/team/large#high" }),
    ]),
  )
  expect(parseFactoryConfig(await readFile(h.path, "utf8")).models).toEqual({
    ...parseFactoryConfig(WITH_MODELS).models,
    developer: "openai/team/large#high",
  })
  expect(await readFile(h.path, "utf8")).toContain("# Keep this")
})

test("/makina-model closes on Done or Escape without writing", async () => {
  const done = await fixture({ text: WITH_MODELS, answers: ["done"] })
  done.commands.get("makina.model")?.run()
  expect(await pollUntil(() => done.dialogs.length > 0, POLL)).toBe(true)
  await Bun.sleep(SETTLE_MS)
  expect(done.dialogs.length).toBe(1)
  expect(await readFile(done.path, "utf8")).toBe(WITH_MODELS)

  const escaped = await fixture({ text: WITH_MODELS, answers: [undefined] })
  escaped.commands.get("makina.model")?.run()
  expect(await pollUntil(() => escaped.dialogs.length > 0, POLL)).toBe(true)
  await Bun.sleep(SETTLE_MS)
  expect(escaped.dialogs.length).toBe(1)
  expect(await readFile(escaped.path, "utf8")).toBe(WITH_MODELS)
})

test("cancelling a role's picker returns to the overview without writing", async () => {
  const h = await fixture({ text: WITH_MODELS, answers: ["architect", undefined, undefined] })
  h.commands.get("makina.model")?.run()
  expect(await outcome(h)).toMatchObject({ message: "Cancelled — nothing written" })
  expect(await pollUntil(() => h.dialogs.at(-1)?.current === "architect", POLL)).toBe(true)
  expect(h.dialogs.at(-1)).toMatchObject({ title: "Makina models", current: "architect" })
  expect(await readFile(h.path, "utf8")).toBe(WITH_MODELS)
})

test("/makina-model refuses a non-repository location before any read or write", async () => {
  const h = await fixture({ git: false })
  h.commands.get("makina.model")?.run()
  expect(await outcome(h)).toMatchObject({
    title: "Makina models refused",
    message: `${h.location.directory} is not a git repository — the factory works inside git repositories only`,
    variant: "error",
  })
  expect(h.select).not.toHaveBeenCalled()
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test("registers one command that removes every role model preference", async () => {
  const h = await fixture({ text: WITH_ALL_MODELS })
  expect(h.commands.get("makina.model-reset")).toMatchObject({
    title: "Makina model reset",
    palette: true,
    slash: { name: MODEL_RESET_COMMAND_NAME },
  })
  h.commands.get("makina.model-reset")?.run()
  expect(await outcome(h)).toMatchObject({
    title: "Makina models reset",
    variant: "success",
  })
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
  expect(await outcome(h)).toMatchObject({
    message: "No role model preferences to remove; every role already inherits",
    variant: "info",
  })
  expect(h.confirm).not.toHaveBeenCalled()
  expect(await readFile(h.path, "utf8")).toBe('base_branch = "main"\n')
})

test("model reset leaves [models] overrides intact when confirmation is cancelled or dismissed", async () => {
  const outcomes = await Promise.all(
    [false, undefined].map(async (confirm) => {
      const h = await fixture({ text: WITH_ALL_MODELS, confirm })
      h.commands.get("makina.model-reset")?.run()
      const toast = await outcome(h)
      return {
        toast,
        confirmCalls: h.confirm.mock.calls.length,
        saved: await readFile(h.path, "utf8"),
      }
    }),
  )
  for (const result of outcomes) {
    expect(result.toast).toMatchObject({ message: "Cancelled — nothing written", variant: "info" })
    expect(result.confirmCalls).toBe(1)
    expect(result.saved).toBe(WITH_ALL_MODELS)
  }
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
  expect(await outcome(h)).toMatchObject({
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
