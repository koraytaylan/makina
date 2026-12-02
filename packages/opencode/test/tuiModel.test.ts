import { afterEach, expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { PROVIDER_ID_KEY } from "@makina/core/externalKeys.ts"
import { INHERIT_MODEL } from "@makina/core/modelPicker.ts"
import { CHAT_MODEL, fixture, removePickerFixtures, run, WITH_MODELS } from "./tuiModelHarness.ts"

afterEach(() => removePickerFixtures())

test("registers a palette and slash command without a model turn", async () => {
  const h = await fixture()
  expect(h.commands.get("makina.architect-model")).toMatchObject({
    title: "Makina Architect model",
    palette: true,
    slash: { name: "makina-architect-model" },
  })
  expect(h.create).not.toHaveBeenCalled()
})

test("searches enabled models by name/provider/id, selects a variant, and changes only the role", async () => {
  const h = await fixture({
    text: WITH_MODELS,
    nested: true,
    answers: ["openai/team/large", "high"],
  })
  expect(await run(h)).toMatchObject({ title: "Architect model saved", variant: "success" })
  expect(h.sync).toHaveBeenCalledWith(h.location)
  const [picker] = h.dialogs
  expect(picker?.current).toBe("openai/team/large")
  expect(picker?.options.map((option) => option.value)).toEqual([
    INHERIT_MODEL,
    "example/small",
    "openai/team/large",
  ])
  expect(picker?.options[2]).toMatchObject({
    title: "Large Model",
    description: "openai/team/large",
    category: "openai",
  })
  expect(picker?.search?.("OPENAI", picker.options).map((option) => option.value)).toEqual([
    "openai/team/large",
  ])
  expect(picker?.search?.("small model", picker.options).map((option) => option.value)).toEqual([
    "example/small",
  ])
  expect(picker?.search?.("team/large", picker.options).map((option) => option.value)).toEqual([
    "openai/team/large",
  ])
  expect(h.dialogs[1]).toMatchObject({ title: "Architect variant · Large Model", current: "low" })
  expect(await readFile(h.path, "utf8")).toBe(WITH_MODELS.replace("#low", "#high"))
  expect(h.context.ui.model.current()).toEqual(CHAT_MODEL)
  expect(h.create).not.toHaveBeenCalled()
  expect(h.switchModel).not.toHaveBeenCalled()
  expect(h.setVariant).not.toHaveBeenCalled()
})

test("creates a models table for a model without variants", async () => {
  const h = await fixture({ answers: ["example/small"] })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(h.dialogs).toHaveLength(1)
  expect(parseFactoryConfig(await readFile(h.path, "utf8")).models.architect).toBe("example/small")
  // Saved through the shared atomic writer: no temporary sibling survives.
  expect((await readdir(join(h.path, ".."))).filter((name) => name.endsWith(".tmp"))).toEqual([])
})

test("saves a model id containing a provider tag such as ':'", async () => {
  const catalog = [
    {
      [PROVIDER_ID_KEY]: "ollama-cloud",
      id: "deepseek-v4.1-flash:1017",
      name: "DeepSeek Flash",
      enabled: true,
      variants: [{ id: "low" }, { id: "max" }],
    },
  ]
  const h = await fixture({ catalog, answers: ["ollama-cloud/deepseek-v4.1-flash:1017", "max"] })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(parseFactoryConfig(await readFile(h.path, "utf8")).models.architect).toBe(
    "ollama-cloud/deepseek-v4.1-flash:1017#max",
  )
})

test("orders picker options by code unit regardless of the host locale", async () => {
  const model = (providerId: string, id: string, name: string) => ({
    [PROVIDER_ID_KEY]: providerId,
    id,
    name,
    enabled: true,
    variants: [],
  })
  const h = await fixture({
    catalog: [
      model("alpha", "lower", "lower"),
      model("Zeta", "b", "beta"),
      model("Zeta", "a", "Beta"),
      model("Zeta", "c", "Beta"),
    ],
  })
  expect(await run(h)).toMatchObject({ message: "Cancelled — nothing written" })
  // Locale collation would put "alpha" first and fold the case of "beta"/"Beta".
  expect(h.dialogs[0]?.options.map((option) => option.value)).toEqual([
    INHERIT_MODEL,
    "Zeta/a",
    "Zeta/c",
    "Zeta/b",
    "alpha/lower",
  ])
})
