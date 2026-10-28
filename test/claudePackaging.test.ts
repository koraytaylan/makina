import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const PACKAGING_FILES = [".claude-plugin/plugin.json", ".mcp.json", "hooks/hooks.json"]
/** Runtime imports of the mod, from register.ts outward; nothing else may be reached. */
const RUNTIME_MOD_FILES = [
  "src/claude/register.ts",
  "src/claude/modLoop.ts",
  "src/claude/bridgeProtocol.ts",
]
const PLUGIN_ROOT_VARIABLE = ["$", "{CLAUDE_PLUGIN_ROOT}"].join("")

type Json = Record<string, unknown>

async function packagingJson(file: string): Promise<Json> {
  return JSON.parse(await readFile(join(ROOT, file), "utf8"))
}

/** Every key at every depth of a parsed JSON value. */
function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(keysDeep)
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, child]) => [key, ...keysDeep(child)])
  }
  return []
}

/** Runtime import specifiers of a module; type-only imports are erased before loading. */
async function runtimeImports(file: string): Promise<string[]> {
  const source = await readFile(join(ROOT, file), "utf8")
  return new Bun.Transpiler({ loader: "ts" }).scanImports(source).map((entry) => entry.path)
}

/**
 * Breadth-first walk of runtime imports from `pending`. It records every reached file and every
 * specifier that is not relative, so the caller asserts on data rather than inside the walk.
 */
async function walkModule(
  pending: readonly string[],
  reached: Set<string>,
  bare: string[],
): Promise<void> {
  const [file, ...rest] = pending
  if (file === undefined) {
    return
  }
  if (reached.has(file)) {
    return walkModule(rest, reached, bare)
  }
  reached.add(file)
  const specifiers = await runtimeImports(file)
  bare.push(...specifiers.filter((specifier) => !specifier.startsWith("./")))
  const next = specifiers.map((specifier) => join(dirname(file), specifier))
  return walkModule([...rest, ...next], reached, bare)
}

test("the plugin manifest names the plugin and carries no version", async () => {
  expect(await packagingJson(".claude-plugin/plugin.json")).toEqual({ name: "makina" })
})

test("the MCP server runs bun on the engine entry under CLAUDE_PLUGIN_ROOT", async () => {
  expect(await packagingJson(".mcp.json")).toEqual({
    mcpServers: {
      makina: { command: "bun", args: [`${PLUGIN_ROOT_VARIABLE}/src/claude/server.ts`] },
    },
  })
})

test("the hooks manifest points at the mod module, resolved from the hooks folder", async () => {
  expect(await packagingJson("hooks/hooks.json")).toEqual({
    modules: ["../src/claude/register.ts"],
  })
  expect(join(ROOT, "hooks", "../src/claude/register.ts")).toBe(
    join(ROOT, "src/claude/register.ts"),
  )
})

test("no packaging JSON carries a version key at any depth", async () => {
  const documents = await Promise.all(PACKAGING_FILES.map(packagingJson))
  expect(documents.flatMap(keysDeep)).not.toContain("version")
})

test("the mod's runtime imports are relative and reach only the mod and the wire contract", async () => {
  const reached = new Set<string>()
  const bare: string[] = []
  await walkModule(["src/claude/register.ts"], reached, bare)
  expect(bare).toEqual([])
  expect([...reached].sort()).toEqual([...RUNTIME_MOD_FILES].sort())
})
