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
/** Headroom beyond the child run for the test's own setup and assertions, in milliseconds. */
const TEST_HEADROOM_MS = 30_000
/** Subdirectory of the HOME that holds the Makina fixtures root. */
const FIXTURES_ROOT = join(".cache", "makina", "fixtures")

const scratch = scratchDirectories("role-harness-home-")

/** Run the sharing suites in a child test process, resolving its exit code (null when killed by a signal). */
function runSharingSuites(repository: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["test", ...SHARING_SUITES], {
      cwd: repository,
      stdio: "ignore",
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), CHILD_TIMEOUT_MS)
    child.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once("exit", (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

test(
  "suites sharing the role harness leave no role hook fixtures behind",
  async () => {
    const home = await scratch()
    const exitCode = await withEnv({ [HOME_VARIABLE]: home }, () =>
      runSharingSuites(WORKSPACE_ROOT),
    )
    expect(exitCode).toBe(0)

    const leftovers = await readdir(join(home, FIXTURES_ROOT)).catch(() => [])
    expect(leftovers.filter((entry) => entry.startsWith(FIXTURE_PREFIX))).toEqual([])
  },
  CHILD_TIMEOUT_MS + TEST_HEADROOM_MS,
)
