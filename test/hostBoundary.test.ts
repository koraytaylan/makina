import { expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { ENTRY_MODULES } from "../scripts/plugin-snapshot.ts"
import { sh } from "./execution.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const SOURCE = join(ROOT, "src")
/** Directories holding host adapters; everything else under `src` is core except the entries. */
const ADAPTER_DIRECTORIES = ["opencode", "claude"]
/** Host package declarations, which no file of the core program may load by any route. */
const HOST_DECLARATION_PATTERN = /[\\/]node_modules[\\/](?:@opencode|@opentui|solid-js)[\\/]/u
/** Fewer core modules than this would mean the boundary checks almost nothing. */
const MINIMUM_CORE_MODULES = 50
/** File names of TypeScript modules, with or without JSX. */
const MODULE_NAME_PATTERN = /\.tsx?$/u
/** Bound on the core type-check, well above its few seconds. */
const TYPE_CHECK_TIMEOUT_MS = 60_000

/** Every `src` module path relative to `src`, from the directory listing alone. */
async function sourceModules(): Promise<string[]> {
  const entries = await readdir(SOURCE, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile() && MODULE_NAME_PATTERN.test(entry.name))
    .map((entry) => relative(SOURCE, join(entry.parentPath, entry.name)))
}

function isCore(module: string): boolean {
  const [first] = module.split(sep)
  return !(
    ADAPTER_DIRECTORIES.includes(first ?? "") || ENTRY_MODULES.some((entry) => entry === module)
  )
}

test(
  "core modules type-check and load no host declarations with every host package and adapter unavailable",
  async () => {
    const { code, output } = await sh(
      ROOT,
      "bunx --no-install tsc --noEmit --listFiles -p tsconfig.core.json",
    )
    expect({
      code,
      errors: output.split("\n").filter((line) => line.includes("error TS")),
    }).toEqual({ code: 0, errors: [] })
    const listed = output.split("\n")
    expect(listed.filter((line) => HOST_DECLARATION_PATTERN.test(line))).toEqual([])
    const checked = listed
      .filter((line) => line.startsWith(SOURCE))
      .map((line) => relative(SOURCE, line))
    expect(checked).toContain("sessions.ts")
    expect(checked).toContain("plugin.ts")
    expect(checked.filter((module) => !isCore(module))).toEqual([])
  },
  TYPE_CHECK_TIMEOUT_MS,
)

test("core contains no JSX modules and spans the shared modules", async () => {
  const modules = await sourceModules()
  for (const entry of ENTRY_MODULES) {
    expect(modules).toContain(entry)
  }
  const core = modules.filter(isCore)
  expect(core).toContain("sessions.ts")
  expect(core).toContain("plugin.ts")
  expect(core.length).toBeGreaterThan(MINIMUM_CORE_MODULES)
  expect(core.filter((module) => module.endsWith(".tsx"))).toEqual([])
})
