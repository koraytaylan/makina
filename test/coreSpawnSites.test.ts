import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { mapSequentially } from "@makina/core/sequential.ts"
import { coreBoundary, ROOT, sourceModules } from "./hostBoundary.ts"

/** The module that starts processes, both spellings of its name. */
const CHILD_PROCESS_MODULES: ReadonlySet<string> = new Set(["node:child_process", "child_process"])
/**
 * The core modules that may start a process: roles, gates and shells; a system program read by its absolute path,
 * in its asynchronous and synchronous forms; and Git.
 */
const SPAWN_SITES = ["gitProcess.ts", "runProgram.ts", "runProgramSync.ts", "runShell.ts"]
/** Bun's ways to start a process: `spawn`, `spawnSync` and the `$` shell. */
const BUN_STARTS = String.raw`(?:spawn|spawnSync|\$)`
/**
 * Bun's ways to start a process, in the printed form of a module (comments gone, quotes double): a member or an index
 * of `Bun`, a start taken out of `Bun` by destructuring, or one imported by name from `bun`.
 */
const BUN_START = new RegExp(
  [
    String.raw`\bBun\s*(?:\?\.|\.)\s*${BUN_STARTS}(?![\w$])`,
    String.raw`\bBun\s*(?:\?\.)?\s*\[`,
    String.raw`\{[^}]*(?<![\w$])${BUN_STARTS}(?![\w$])[^}]*\}\s*=\s*Bun\b`,
    String.raw`\bimport\s*(?:[\w$]+\s*,\s*)?\{[^}]*(?<![\w$])${BUN_STARTS}(?![\w$])[^}]*\}\s*from\s*"bun"`,
  ].join("|"),
  "u",
)

/**
 * Whether a module starts a process: it imports `node:child_process`, or it spells one of Bun's starts. The import
 * scan sees an import however it is written; the starts are read from the module printed, so a comment never
 * counts, though a string that spells one does. A process started through some other API is not seen.
 */
function startsProcess(text: string): boolean {
  const transpiler = new Bun.Transpiler({ loader: "ts" })
  return (
    transpiler.scanImports(text).some(({ path }) => CHILD_PROCESS_MODULES.has(path)) ||
    BUN_START.test(transpiler.transformSync(text))
  )
}

/** Source text that starts a process, by spelling. */
const STARTS: Record<string, string> = {
  "child_process import": 'import { spawn } from "node:child_process"\nrun = spawn',
  "bare child_process import": "import { spawn } from 'child_process'\nrun = spawn",
  "unused child_process import": 'import "node:child_process"',
  "child_process re-export": 'export { spawn } from "node:child_process"',
  "child_process import call": 'run = await import("node:child_process")',
  "Bun.spawn": "run = Bun.spawn(x)",
  "Bun.spawnSync": "run = Bun.spawnSync(x)",
  "Bun.$": "run = Bun.$`ls`",
  "optional Bun.spawn": "run = Bun?.spawn(x)",
  "split Bun.spawn": "run = Bun\n  .spawn(x)",
  "typed Bun.spawn": "run = (Bun as typeof Bun).spawn(x)",
  "indexed Bun": 'run = Bun["spawn"]',
  "destructured spawn": "const { spawn } = Bun\nrun = spawn",
  "destructured $": "const { $ } = Bun\nrun = $",
  "named import of spawn": 'import { spawnSync } from "bun"\nrun = spawnSync',
  "named import of $": 'import { $ } from "bun"\nrun = $`ls`',
  "renamed import of spawn": 'import { spawn as start } from "bun"\nrun = start',
}

/** Source text that starts no process. */
const CLEAN: Record<string, string> = {
  "comment that names a start":
    "// Bun.spawn(, Bun.spawnSync and Bun.$ start processes\n/* import { spawn } from 'node:child_process' */\nrun = 1",
  "other Bun members": "run = Bun.file('x')\nrun = Bun.version",
  "an import of another name from bun": 'import { Glob } from "bun"\nrun = Glob',
  "a similar member name": "run = Bun.spawned",
  "another object's spawn": "run = host.spawn(x)",
  "another module's spawn": 'import { spawn } from "./spawn.ts"\nrun = spawn',
  "a name that contains one": 'import { respawn } from "bun"\nrun = respawn',
}

test("the detection flags each way of starting a process and no other text", () => {
  expect(Object.keys(STARTS).filter((name) => !startsProcess(STARTS[name] ?? ""))).toEqual([])
  expect(Object.keys(CLEAN).filter((name) => startsProcess(CLEAN[name] ?? ""))).toEqual([])
})

test("no core module other than the shell, program and Git runners imports node:child_process or starts a process through Bun", async () => {
  const source = join(ROOT, (await coreBoundary()).source)
  const modules = await sourceModules()
  const spawning = await mapSequentially(modules, async (module) =>
    startsProcess(await readFile(join(source, module), "utf8")),
  )
  expect(modules.filter((_, index) => spawning[index])).toEqual(SPAWN_SITES)
})
