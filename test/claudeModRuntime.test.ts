import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { PLUGIN_ROOT } from "@makina/claude/server.ts"
import { GUARD_PLUGIN_FOLDER } from "@makina/cli/claudeSettings.ts"
import { buildHooksModule, registerOf, runWithoutBun } from "@makina/cli/hooksRuntime.ts"
import { noop } from "@makina/core/noop.ts"

/**
 * Claude Code runs a hooks module in a runtime that has none of Bun's globals, while every test here runs in
 * Bun, where `Bun` is always defined. A module that read `Bun` while loading, or in a path a hook takes later,
 * therefore passed the whole suite and failed in every session with "ReferenceError: Bun is not defined".
 * These tests load each hooks module the way that runtime does: bundled, in a fresh context that holds no
 * `Bun`, then registered there. The deploy runs the same load before it names a snapshot (`hooksRuntime.ts`).
 */

const MOD_ENTRY = "packages/claude/src/register.ts"
const GUARD_ENTRY = `${GUARD_PLUGIN_FOLDER}/hooks/guardRegister.ts`
const HOOKS_ENTRIES = [MOD_ENTRY, GUARD_ENTRY]
const BUN_NAME = /\bBun\b/u

const TRANSPILERS = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
}

/** The transpiler that reads `file`: JSX syntax and type-argument syntax cannot share one loader. */
function transpilerFor(file: string): Bun.Transpiler {
  if (file.endsWith(".tsx")) {
    return TRANSPILERS.tsx
  }
  return TRANSPILERS.ts
}

describe.each(HOOKS_ENTRIES)("the hooks module %s in a runtime without Bun", (entry) => {
  test("the runtime the test builds has no Bun", async () => {
    const { code } = await buildHooksModule(join(PLUGIN_ROOT, entry))
    expect(runWithoutBun(code, "typeof Bun")).toBe("undefined")
  })

  test("loads and registers its hooks", async () => {
    const { code } = await buildHooksModule(join(PLUGIN_ROOT, entry))
    const register = registerOf(code)
    const registered: string[] = []
    const on = (event: string) => {
      registered.push(event)
      return { catch: noop }
    }
    register(on)
    expect(registered.length).toBeGreaterThan(0)
  })

  test("reads no Bun name in any file it is built from, so no later hook path reaches it either", async () => {
    const { files } = await buildHooksModule(join(PLUGIN_ROOT, entry))
    expect(files.length).toBeGreaterThan(0)
    // The transpiler drops comments and types, so only code that can run is searched.
    const sources = await Promise.all(
      files.map(async (file) => ({
        file,
        code: transpilerFor(file).transformSync(await Bun.file(join(PLUGIN_ROOT, file)).text()),
      })),
    )
    const reading = sources.filter(({ code }) => BUN_NAME.test(code)).map(({ file }) => file)
    expect(reading).toEqual([])
  })
})
