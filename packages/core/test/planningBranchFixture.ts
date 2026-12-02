import { afterEach, beforeEach } from "bun:test"
import { realpath } from "node:fs/promises"
import { gitOk } from "../src/git.ts"
import type { PlanBrief } from "../src/planningTypes.ts"
import { assignEnv, captureEnv } from "./env.ts"
import { removeFixtures, scratchInto } from "./execution.ts"
import { mathRepository } from "./planFixture.ts"

const restoreEnv = captureEnv(["XDG_STATE_HOME"])

export const TEST_TIMEOUT_MS = 60_000
export const EXECUTABLE_HOOK_MODE = 0o755
export const mathCore: PlanBrief = {
  slug: "math-core",
  objective: "Provide integer addition",
  dependsOn: [],
}

export const cleanup: string[] = []

/** Registers the per-test state home and fixture cleanup; each test file calls it once. */
export function registerPlanningBranchFixtures(): void {
  beforeEach(async () => {
    const stateHome = await realpath(await scratchInto(cleanup, "planning-branch-state-")())
    assignEnv("XDG_STATE_HOME", stateHome)
  })
  afterEach(async () => {
    restoreEnv()
    await removeFixtures(cleanup.splice(0))
  })
}

/** A committed repository on `main` whose execution witness needs the seeded fixture. */
export async function fixture(): Promise<string> {
  const root = await realpath(await scratchInto(cleanup, "planning-branch-")())
  await mathRepository(root, 'base_branch = "main"\n')
  return root
}

/** A linked worktree of `root` on its own branch, removed with the fixture. */
export async function linkedWorktree(root: string): Promise<string> {
  const linked = `${root}-linked`
  cleanup.push(linked)
  await gitOk(root, ["worktree", "add", "-q", "-b", "feature", linked])
  return linked
}
