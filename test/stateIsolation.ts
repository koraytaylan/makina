/**
 * Test preload: every test process keeps its host state (attempt records, planning
 * records, locks) in a private scratch state home under the task cache, never in the
 * developer's own state, and removes it when the process exits.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import process from "node:process"

const cache = join(homedir(), ".cache", "makina-test-state")
mkdirSync(cache, { recursive: true })
const stateHome = mkdtempSync(join(cache, "run-"))
process.env.XDG_STATE_HOME = stateHome
process.on("exit", () => rmSync(stateHome, { recursive: true, force: true }))
