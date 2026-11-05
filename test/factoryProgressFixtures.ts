import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import process from "node:process"
import { planBranchName } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { scratchDirectories } from "./execution.ts"

export const scratch = scratchDirectories("makina-progress-")

// The module namespace is imported dynamically so its exports can be spied on.
export const runModule = await import("../src/dashboardRun.ts")

export const tasksModule = await import("../src/dashboardTasks.ts")

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
export const SHA1_OID_LENGTH = 40

/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
export const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)

export const OLD_LOCK_TIME = new Date(0)

/** Exceeds every valid pid, so the liveness probe deterministically reports a dead owner. */
export const DEAD_PID = 2_147_483_647

export const NEWER_RUN_TIME = 100

export const RUN_STARTED_MS = 1000

export const RUN_SAVED_MS = 61_000

export const ACTIVITY_START_AGO_MS = 60_000

export const ACTIVITY_LAST_AGO_MS = 1000

/** No permission bits: reading fails with EACCES for any non-root owner. */
export const NO_ACCESS_MODE = 0o000

/** Restores a file's owner read access before cleanup. */
export const FILE_MODE = 0o644

/** Root bypasses permission bits, so EACCES fixtures cannot fail as root. */
export const RUNS_AS_ROOT = process.getuid?.() === 0

export async function writeCheckpoint(
  root: string,
  slug: string,
  overrides: Partial<Checkpoint> = {},
): Promise<void> {
  await writeFile(
    join(root, ".makina", "factory", slug, "state.json"),
    JSON.stringify({
      slug,
      planDir: `docs/plans/${slug}`,
      baseBranch: "main",
      base: FIXTURE_BASE_OID,
      planBranch: planBranchName(slug),
      integrationWorktree: join(root, "wt"),
      startedAt: 0,
      updatedAt: 0,
      phase: "running",
      [INVOKING_SESSION_ID_KEY]: "session-1",
      tasks: {},
      ...overrides,
    }),
  )
}

export async function writeProgressFixture(root: string, slug: string): Promise<string> {
  const planDir = join(root, "docs", "plans", slug)
  const tasksDir = join(planDir, "tasks")
  const stateDir = join(root, ".makina", "factory", slug)
  await mkdir(tasksDir, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  await writeFile(join(planDir, "PLAN.md"), "# Progress plan\n")
  await writeFile(
    join(planDir, "ARCHITECTURE.md"),
    "# Architecture\n\n## Invariants\n\nNone.\n\n## State\n\nNone.\n\n## Untrusted inputs\n\nNone.\n",
  )
  await writeFile(join(planDir, "STATUS.md"), "# Progress\n")
  const tasks: [string, boolean][] = [
    ["first", false],
    ["second", false],
    ["gated", true],
  ]
  await Promise.all(
    tasks.map(([id, gated]) =>
      writeFile(
        join(tasksDir, `0101-${id}.md`),
        `---\nid: ${id}\ntitle: ${id}\nworkstream: "0101"\nkind: task\ndepends_on: []\ngated: ${gated}\ntouches: [src/${id}.ts]\nstatus: todo\nmerged_as: ""\n---\n**Steps:**\n1. Build ${id}.\n\n- **Done when:** verify ${id} output.\n`,
      ),
    ),
  )
  return stateDir
}

/** Lets the coarse kernel clock advance, so a rewrite in the same tick still gets a later change time. */
export const CLOCK_TICK_MS = 20
