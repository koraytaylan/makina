import { afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { parseFactoryConfig } from "@makina/core/config.ts"
import { INHERIT_MODEL } from "@makina/core/modelPicker.ts"
import { registerRoleModelPickers } from "../src/tuiModel.ts"
import { fixture, removePickerFixtures, run, WITH_MODELS } from "./tuiModelHarness.ts"

afterEach(() => removePickerFixtures())

test("cancelling the first selector creates no configuration", async () => {
  const h = await fixture()
  expect(await run(h)).toMatchObject({ message: "Cancelled — nothing written" })
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test("cancelling the variant selector leaves existing configuration untouched", async () => {
  const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", undefined] })
  expect(await run(h)).toMatchObject({ message: "Cancelled — nothing written" })
  expect(await readFile(h.path, "utf8")).toBe(WITH_MODELS)
})

test("inheritance removes only the architect override even with an empty catalog", async () => {
  const h = await fixture({ text: WITH_MODELS, catalog: [], answers: [INHERIT_MODEL] })
  expect(await run(h)).toMatchObject({ message: "Use main chat model · chat model unchanged" })
  const config = parseFactoryConfig(await readFile(h.path, "utf8"))
  expect(config.models.architect).toBeUndefined()
  expect(config.models.developer).toBe("example/developer")
  expect(h.dialogs[0]?.options.map((option) => option.value)).toEqual([INHERIT_MODEL])
})

test("choosing the existing override does not rewrite configuration", async () => {
  const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", "low"] })
  expect(await run(h)).toMatchObject({ message: "Architect model unchanged" })
  expect(await readFile(h.path, "utf8")).toBe(WITH_MODELS)
})

test("choosing inheritance without an override creates no file", async () => {
  const h = await fixture({ answers: [INHERIT_MODEL] })
  expect(await run(h)).toMatchObject({ message: "Architect model unchanged" })
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test("the default variant removes a previous variant suffix", async () => {
  const h = await fixture({ text: WITH_MODELS, answers: ["openai/team/large", ""] })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(parseFactoryConfig(await readFile(h.path, "utf8")).models.architect).toBe(
    "openai/team/large",
  )
})

test("rejects a model or variant outside the displayed enabled inventory", async () => {
  const h = await fixture({ answers: ["example/disabled"] })
  expect(await run(h)).toMatchObject({
    variant: "error",
    message: "Selected model is unavailable — nothing written.",
  })
  expect(await Bun.file(h.path).exists()).toBe(false)
  const variant = await fixture({ answers: ["openai/team/large", "unknown"] })
  expect(await run(variant)).toMatchObject({
    variant: "error",
    message: "Selected variant is unavailable — nothing written.",
  })
  expect(await Bun.file(variant.path).exists()).toBe(false)
})

test("invalid configuration fails before syncing models or opening a dialog", async () => {
  const h = await fixture({ text: "concurrency = 0\n" })
  expect(await run(h)).toMatchObject({ variant: "error" })
  expect(h.sync).not.toHaveBeenCalled()
  expect(h.select).not.toHaveBeenCalled()
  expect(await readFile(h.path, "utf8")).toBe("concurrency = 0\n")
})

test("non-repository locations fail before loading the model catalog", async () => {
  const h = await fixture({ git: false })
  expect(await run(h)).toMatchObject({ variant: "error" })
  expect(h.sync).not.toHaveBeenCalled()
  expect(h.select).not.toHaveBeenCalled()
  expect(await Bun.file(h.path).exists()).toBe(false)
})

test("unavailable catalogs and catalog errors leave settings untouched", async () => {
  const h = await fixture({ catalog: null })
  expect(await run(h)).toMatchObject({
    variant: "error",
    message: "Model catalog unavailable — nothing written.",
  })
  expect(h.select).not.toHaveBeenCalled()
  const failed = await fixture()
  failed.sync.mockImplementation(() => Promise.reject(new Error("Catalog refresh failed")))
  expect(await run(failed)).toMatchObject({ variant: "error", message: "Catalog refresh failed" })
  expect(failed.select).not.toHaveBeenCalled()
})

test("re-reads configuration after the dialog to preserve concurrent unrelated edits", async () => {
  const h = await fixture({ text: WITH_MODELS })
  h.select.mockImplementation(async (input) => {
    h.dialogs.push(input)
    await writeFile(h.path, `concurrency = 4\n${WITH_MODELS}`)
    return "example/small"
  })
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(await readFile(h.path, "utf8")).toBe(
    `concurrency = 4\n${WITH_MODELS.replace("openai/team/large#low", "example/small")}`,
  )
})

test("falls back to the documented default location when no explicit location exists", async () => {
  const h = await fixture({ answers: ["example/small"] })
  const context = { ...h.context, location: undefined }
  registerRoleModelPickers(context)
  expect(await run(h)).toMatchObject({ variant: "success" })
  expect(h.sync).toHaveBeenCalledWith(h.location)
})

test("refuses unsupported table syntax without changing existing settings", async () => {
  const text = 'models.architect = "example/old"\n'
  const h = await fixture({ text, answers: ["example/small"] })
  expect(await run(h)).toMatchObject({
    variant: "error",
    message: "Use a [models] table before editing the architect model.",
  })
  expect(await readFile(h.path, "utf8")).toBe(text)
})
