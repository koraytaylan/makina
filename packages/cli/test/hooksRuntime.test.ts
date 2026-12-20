/** The deploy's Bun-less load of a plugin's hooks modules, which `claude plugin validate` does not do. */
import { expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { GUARD_PLUGIN_FOLDER } from "../src/claudeSettings.ts"
import { hooksRuntimeErrors } from "../src/hooksRuntime.ts"
import { pluginLoadErrors } from "../src/snapshotValidate.ts"

const fixture = scratchDirectories("makina-hooks-runtime-")

/** This checkout, which holds the makina plugin and its guard plugin. */
const PLUGIN_ROOT = resolve(import.meta.dir, "..", "..", "..")

/** A plugin folder whose one hooks module has `source`. */
async function pluginWith(source: string): Promise<string> {
  const dir = await fixture()
  await mkdir(join(dir, "hooks"), { recursive: true })
  await writeFile(join(dir, "hooks", "hooks.json"), JSON.stringify({ modules: ["./mod.ts"] }))
  await writeFile(join(dir, "hooks", "mod.ts"), source)
  return dir
}

const REGISTERING =
  'export const register = (on: (event: string) => unknown) => { on("turn.start") }\n'

test("a hooks module that registers a hook without reading Bun loads", async () => {
  expect(await hooksRuntimeErrors(await pluginWith(REGISTERING))).toEqual([])
})

test("a hooks module that reads Bun while loading is refused with the loader's error", async () => {
  const dir = await pluginWith(`const width = Bun.stringWidth("x")\n${REGISTERING}`)
  const errors = await hooksRuntimeErrors(dir)
  expect(errors).toHaveLength(1)
  expect(errors[0]).toStartWith("hooks/mod.ts: does not load in the Claude Code mod runtime")
  expect(errors[0]).toContain("ReferenceError: Bun is not defined")
})

test("a hooks module that reads Bun while registering is refused", async () => {
  const dir = await pluginWith(
    'export const register = (on: (event: string) => unknown) => { Bun.sleep(1); on("turn.start") }\n',
  )
  expect(await hooksRuntimeErrors(dir)).toEqual([
    expect.stringContaining("ReferenceError: Bun is not defined"),
  ])
})

test("a hooks module that exports no register or registers no hook is refused", async () => {
  expect(await hooksRuntimeErrors(await pluginWith("export const other = 1\n"))).toHaveLength(1)
  expect(
    await hooksRuntimeErrors(await pluginWith("export const register = () => undefined\n")),
  ).toEqual([expect.stringContaining("registered no hook")])
})

test("a plugin folder with no readable hooks manifest has no module to load", async () => {
  expect(await hooksRuntimeErrors(await fixture())).toEqual([])
})

test("this checkout's makina and guard plugins both load without Bun", async () => {
  expect(await hooksRuntimeErrors(PLUGIN_ROOT)).toEqual([])
  expect(await hooksRuntimeErrors(join(PLUGIN_ROOT, GUARD_PLUGIN_FOLDER))).toEqual([])
})

test("the deploy's check adds the Bun-less load after a validator that finds nothing, and skips it after one that does", async () => {
  const dir = await pluginWith(`const width = Bun.stringWidth("x")\n${REGISTERING}`)
  expect(await pluginLoadErrors(dir, () => Promise.resolve(["bad manifest"]))).toEqual([
    "bad manifest",
  ])
  const errors = await pluginLoadErrors(dir, () => Promise.resolve([]))
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("Bun is not defined")
  expect(await pluginLoadErrors(await pluginWith(REGISTERING), () => Promise.resolve([]))).toEqual(
    [],
  )
})
