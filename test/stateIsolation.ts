/**
 * Test preload: every test process keeps its host state (attempt records, planning
 * records, locks) in a private scratch state home under the task cache, never in the
 * developer's own state. Stale homes from earlier processes are pruned at start, since
 * bun test workers do not reliably run exit hooks.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { taskScratchRoot } from "../src/execution.ts"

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
  if (Date.now() - statSync(path).mtimeMs > STALE_MS) {
    rmSync(path, { recursive: true, force: true })
  }
}
Bun.env.XDG_STATE_HOME = mkdtempSync(join(cache, "run-"))
