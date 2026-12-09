import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { withEnv } from "@makina/core/test/env.ts"
import { scratchDirectories } from "@makina/core/test/execution.ts"
import { HOME_VARIABLE } from "./fixtures/claudeStub.ts"

/**
 * Two suites that import the role harness. Run in one process, the second one used to leak its
 * fixtures: the harness's removal hook was registered only by the first file to load the module.
 */
const SHARING_SUITES = [
  "packages/claude/test/claudeRoleEnforcement.test.ts",
  "packages/claude/test/claudeRoleHook.test.ts",
]
/** The workspace root, where the child run finds the bunfig that fences its state home. */
const WORKSPACE_ROOT = join(import.meta.dir, "..", "..", "..")
/** Prefix of every directory the role harness makes under the Makina fixtures root. */
const FIXTURE_PREFIX = "makina-role-hook-"
/** Upper bound on the child test run, in milliseconds. */
const CHILD_TIMEOUT_MS = 180_000
/**
 * The per-test limit the child run gives each test: the value of `SUITE_TEST_TIMEOUT_MS` in `scripts/test.ts`,
 * which `bun run test` gives every test of the full suite, since the child runs beside that same load.
 */
const CHILD_PER_TEST_TIMEOUT_MS = 20_000
/** Headroom beyond the child run for the test's own setup and assertions, in milliseconds. */
const TEST_HEADROOM_MS = 30_000
/** Subdirectory of the HOME that holds the Makina fixtures root. */
const FIXTURES_ROOT = join(".cache", "makina", "fixtures")
/** How much of the child run's output a failure keeps, from its end, in characters. */
const KEPT_OUTPUT_CHARACTERS = 64_000

const scratch = scratchDirectories("role-harness-home-")

/** How the child test run ended: its exit code (null when killed by a signal) and the end of its output. */
interface ChildRun {
  code: number | null
  output: string
}

/** Run the sharing suites in a child test process, resolving its exit code and the end of its output. */
function runSharingSuites(repository: string): Promise<ChildRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["test", `--timeout=${CHILD_PER_TEST_TIMEOUT_MS}`, ...SHARING_SUITES],
      { cwd: repository, stdio: ["ignore", "pipe", "pipe"] },
    )
    let output = ""
    const keep = (chunk: Buffer): void => {
      output = `${output}${chunk.toString("utf8")}`.slice(-KEPT_OUTPUT_CHARACTERS)
    }
    child.stdout.on("data", keep)
    child.stderr.on("data", keep)
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve({ code, output })
    })
  })
}

test(
  "suites sharing the role harness leave no role hook fixtures behind",
  async () => {
    const home = await scratch()
    const run = await withEnv({ [HOME_VARIABLE]: home }, () => runSharingSuites(WORKSPACE_ROOT))
    // A failed child run shows its output in the diff, so the failure of the suites it ran is readable here.
    expect(run).toMatchObject({ code: 0 })

    const leftovers = await readdir(join(home, FIXTURES_ROOT)).catch(() => [])
    expect(leftovers.filter((entry) => entry.startsWith(FIXTURE_PREFIX))).toEqual([])
  },
  CHILD_TIMEOUT_MS + TEST_HEADROOM_MS,
)
