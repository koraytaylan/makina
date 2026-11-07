/**
 * Test preload: every test process keeps its host state (attempt records, planning
 * records, locks) in a private scratch state home under the task cache, never in the
 * developer's own state. Stale homes from earlier processes are pruned at start, since
 * bun test workers do not reliably run exit hooks. A preload hook runs after every test of
 * every file, so it removes the scratch fixtures each test created.
 */
import { afterEach } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { taskScratchRoot } from "../src/execution.ts"
import { removeScratchDirectories } from "./execution.ts"

const SECONDS_PER_MINUTE = 60
const MILLISECONDS_PER_SECOND = 1000
const MINUTES_PER_HOUR = 60
/** Test homes older than an hour belong to finished processes. */
const STALE_MS = MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND
/** The state homes live under the process's task scratch (see taskScratchRoot), else the home cache. */
const cache = join(taskScratchRoot() ?? join(homedir(), ".cache"), "makina-test-state")
mkdirSync(cache, { recursive: true })
for (const name of readdirSync(cache)) {
  const path = join(cache, name)
  // Another worker pruning the same directory may have removed it since the listing.
  const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs
  if (modified !== undefined && Date.now() - modified > STALE_MS) {
    rmSync(path, { recursive: true, force: true })
  }
}
Bun.env.XDG_STATE_HOME = mkdtempSync(join(cache, "run-"))
// The developer's own Git hooks and templates are no part of what a fixture proves, and they start
// a process for every commit of the thousands the suite makes.
Bun.env.GIT_CONFIG_GLOBAL = "/dev/null"
Bun.env.GIT_CONFIG_NOSYSTEM = "1"
Bun.env.GIT_CONFIG_COUNT = "5"
Bun.env.GIT_CONFIG_KEY_0 = "maintenance.auto"
Bun.env.GIT_CONFIG_VALUE_0 = "false"
Bun.env.GIT_CONFIG_KEY_1 = "init.templateDir"
Bun.env.GIT_CONFIG_VALUE_1 = ""
Bun.env.GIT_CONFIG_KEY_2 = "core.preloadIndex"
Bun.env.GIT_CONFIG_VALUE_2 = "false"
Bun.env.GIT_CONFIG_KEY_3 = "user.name"
Bun.env.GIT_CONFIG_VALUE_3 = "Makina Test"
Bun.env.GIT_CONFIG_KEY_4 = "user.email"
Bun.env.GIT_CONFIG_VALUE_4 = "test@example.invalid"

afterEach(removeScratchDirectories)
