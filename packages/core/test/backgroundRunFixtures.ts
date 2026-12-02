import { afterEach } from "bun:test"
import { drainBackgroundRuns } from "../src/backgroundRun.ts"
import { scratchDirectories } from "./execution.ts"

export const SLUG = "0001-background"
export const PRIOR_RELOAD_ATTEMPTS = 2
/** Owner tokens standing in for two coexisting plugin instances in one process. */
export const OWNER = { instance: "first" }
export const OTHER_OWNER = { instance: "second" }

/**
 * Registers the per-file drain of both owners and returns a factory of fresh fixture
 * directories. Call it at a test file's top level so the hooks belong to that file.
 */
export function registerBackgroundRunFixtures(): () => Promise<string> {
  afterEach(async () => {
    await drainBackgroundRuns(OWNER)
    await drainBackgroundRuns(OTHER_OWNER)
  })
  return scratchDirectories("makina-background-")
}
