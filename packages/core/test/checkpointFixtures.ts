import { join } from "node:path"
import type { Checkpoint } from "../src/checkpointTypes.ts"

export const OLD_LOCK_TIME = new Date(0)
export const NONEXISTENT_PID = 2_147_483_647
export const COMMIT_OID_LENGTH = 40
export const SHA256_OID_LENGTH = 64

/** A valid stopped checkpoint for the fixture `root`, with `overrides` replacing its fields. */
export function baseCheckpoint(root: string, overrides: Partial<Checkpoint> = {}): Checkpoint {
  return {
    slug: "0001-a",
    planDir: "docs/plans/0001-a",
    baseBranch: "main",
    base: "c".repeat(COMMIT_OID_LENGTH),
    phase: "stopped",
    planBranch: "plan/0001-a",
    integrationWorktree: join(root, "wt"),
    startedAt: 0,
    updatedAt: 0,
    tasks: {},
    ...overrides,
  }
}
