import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { compareCodeUnits } from "@makina/core/compare.ts"
import { mapSequentially } from "@makina/core/sequential.ts"
import { Glob } from "bun"
import { ROOT } from "./hostBoundary.ts"

/** Every workspace source module: each package's sources, the OpenCode entries and the guard's hooks. */
const SOURCE_GLOBS = ["packages/*/src/**/*.{ts,tsx}", "packages/*/*.ts", "packages/*/hooks/*.ts"]
/** The one module that reads the host process environment. */
const ACCESSOR = "packages/core/src/hostEnvironment.ts"
/** The module names that give the process object, with and without the `node:` prefix. */
const PROCESS_MODULE = '"(?:node:)?process"'
/**
 * A read of the process environment that bypasses the accessor, in the printed form of a module (comments gone,
 * quotes double, whitespace normalized): a member `env` or an index of `process` or `Bun`, `import.meta.env`, `env`
 * taken out of `process` or `Bun` by destructuring, or `env` imported by name from the process module.
 */
const DIRECT_READ = new RegExp(
  [
    String.raw`\b(?:process|Bun)\s*(?:\?\.|\.)\s*env\b`,
    String.raw`\b(?:process|Bun)\s*(?:\?\.)?\s*\[`,
    String.raw`\bimport\.meta\.env\b`,
    String.raw`\{[^}]*\benv\b[^}]*\}\s*=\s*(?:process|Bun)\b`,
    String.raw`\bimport\s*(?:[\w$]+\s*,\s*)?\{[^}]*\benv\b[^}]*\}\s*from\s*${PROCESS_MODULE}`,
    String.raw`\brequire\s*\(\s*${PROCESS_MODULE}\s*\)\s*(?:\?\.|\.|\[)\s*"?env\b`,
  ].join("|"),
  "u",
)
/** The name a module binds the process object to by a default or namespace import of the process module. */
const PROCESS_BINDING = new RegExp(
  String.raw`\bimport\s+(?:\*\s+as\s+)?([\w$]+)\s*(?:,\s*\{[^}]*\})?\s*from\s*${PROCESS_MODULE}`,
  "gu",
)

/**
 * Whether a module reads the process environment outside the accessor. The module is printed first, so a comment
 * never counts and the spellings of one read are one; a string that spells a read does count, since printing keeps
 * strings.
 */
function readsEnvironment(text: string, loader: "ts" | "tsx" = "ts"): boolean {
  const printed = new Bun.Transpiler({ loader }).transformSync(text)
  if (DIRECT_READ.test(printed)) {
    return true
  }
  return [...printed.matchAll(PROCESS_BINDING)].some(([, name]) =>
    new RegExp(String.raw`\b${name}\s*(?:\?\.|\.)\s*env\b|\b${name}\s*(?:\?\.)?\s*\[`, "u").test(
      printed,
    ),
  )
}

/** The loader a module's extension names. */
function loaderOf(module: string): "ts" | "tsx" {
  if (module.endsWith(".tsx")) {
    return "tsx"
  }
  return "ts"
}

/** Source text that reads the environment, by spelling. */
const READS: Record<string, string> = {
  member: "export const home = process.env.HOME",
  "Bun member": "export const home = Bun.env.HOME",
  "optional member": "export const home = process?.env?.HOME",
  "split member": "export const home = process\n  .env.HOME",
  "typed member": "export const home = (process as unknown as { env: object }).env",
  "string index": 'export const home = process["env"]',
  "variable index": "const key = 'env'\nexport const home = process[key]",
  "meta member": "export const home = import.meta.env.HOME",
  destructured: "const { env } = process\nexport const home = env",
  "destructured from Bun": "export const { env } = Bun",
  "renamed destructure": "const { env: variables } = process\nexport const home = variables",
  "named import": "import { env } from 'node:process'\nexport const home = env.HOME",
  "bare named import": 'import { env } from "process"\nexport const home = env.HOME',
  "renamed import": "import { env as e } from 'node:process'\nexport const home = e.HOME",
  "default and named import":
    'import process, { env } from "node:process"\nexport const home = env.HOME',
  "namespace import": 'import * as p from "node:process"\nexport const home = p.env.HOME',
  "default import under another name":
    'import proc from "node:process"\nexport const home = proc["env"].HOME',
  "required module": 'export const home = require("node:process").env.HOME',
}

/** Source text that does not read the environment. */
const CLEAN: Record<string, string> = {
  "other process members":
    'import process from "node:process"\nexport const code = process.exitCode',
  "arguments and platform": "export const where = [process.argv, process.platform]",
  "comment that names a read":
    "// process.env.HOME and Bun.env, import.meta.env\n/* const { env } = process */\nexport const a = 1",
  "a member of another object": "export const home = config.env.HOME",
  "a word that ends in env": "export const home = subprocess.env",
  "an import of another module that names env":
    'import { env } from "./settings.ts"\nexport const a = env',
  "an index of another object": 'export const a = processes["env"]',
}

test("the detection flags each spelling of a read of the process environment and no other text", () => {
  expect(Object.keys(READS).filter((name) => !readsEnvironment(READS[name] ?? ""))).toEqual([])
  expect(Object.keys(CLEAN).filter((name) => readsEnvironment(CLEAN[name] ?? ""))).toEqual([])
})

test("no workspace source module but the accessor reads the host process environment", async () => {
  const modules = (
    await mapSequentially(SOURCE_GLOBS, (glob) =>
      Array.fromAsync(new Glob(glob).scan({ cwd: ROOT })),
    )
  )
    .flat()
    .filter((module) => module !== ACCESSOR)
    .sort(compareCodeUnits)
  const reads = await mapSequentially(modules, async (module) =>
    readsEnvironment(await readFile(join(ROOT, module), "utf8"), loaderOf(module)),
  )
  expect(modules.length).toBeGreaterThan(0)
  expect(modules.filter((_, index) => reads[index])).toEqual([])
})
