import { spyOn } from "bun:test"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { registeredTask } from "../src/checkpoint.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { INVOKING_SESSION_ID_KEY, MAKINA_DRAFTS_DIR_KEY } from "../src/externalKeys.ts"
import { gitOk } from "../src/git.ts"
import { planningDirectory } from "../src/planningRecordRead.ts"
import { repoKey } from "../src/stateHome.ts"
import { withEnv, withStateHome } from "./env.ts"
import { initTestRepository } from "./execution.ts"

/** The fixture root and private state home a dashboard test runs in. */
interface DashboardContext {
  root: string
  stateBase: string
}

/**
 * Run `body` with a fresh checkout root from `scratch` and a private Makina state home from
 * withStateHome (`stateBase`), whose drafts directory is MAKINA_DRAFTS_DIR. The root is removed
 * with the test's other fixtures; the state home with its own directory.
 */
function withDashboardState(
  scratch: () => Promise<string>,
  label: string,
  body: (context: DashboardContext) => Promise<void>,
): Promise<void> {
  return withStateHome(`makina-dashboard-${label}-`, async (stateBase) => {
    const root = await scratch()
    return withEnv({ [MAKINA_DRAFTS_DIR_KEY]: join(stateBase, "drafts") }, () =>
      body({ root, stateBase }),
    )
  })
}

/** A repository with one linked worktree, each keying its own planning directory. */
async function linkedCheckoutFixture(
  root: string,
  stateBase: string,
): Promise<{ bases: string[] }> {
  await mkdir(root, { recursive: true })
  await writeFile(join(root, "README.md"), "# Fixture")
  await initTestRepository(root)
  await gitOk(root, ["add", "README.md"])
  await gitOk(root, ["commit", "-qm", "test: seed"])
  const linked = join(stateBase, "linked")
  await gitOk(root, ["worktree", "add", "-q", "-b", "feature", linked])
  const bases = [planningDirectory(root), planningDirectory(linked)]
  await Promise.all(bases.map((base) => mkdir(dirname(base), { recursive: true })))
  return { bases }
}

async function writeDashboardFixtures(
  published: string,
  staged: string,
  rootPath: string,
): Promise<void> {
  await mkdir(join(published, "tasks"), { recursive: true })
  await mkdir(join(staged, "tasks"), { recursive: true })
  await mkdir(join(rootPath, ".makina", "factory", "0001-add-widget"), { recursive: true })
  await writeFile(
    join(published, "STATUS.md"),
    "# Plan 0001 — Add widget\n- **Status:** In progress.\n- **Progress:** 1/2 tasks.\n- **Outcome:** Pending.\n",
  )
  await writeFile(join(published, "PLAN.md"), "# Plan\nBuild the widget.\n")
  await writeFile(
    join(published, "tasks", "0101-widget.md"),
    "---\nid: widget\ntitle: Build widget\nstatus: in_progress\n---\n",
  )
  await writeFile(join(staged, "STATUS.md"), "# Plan 0011 — New widget\n")
  await writeFile(
    join(staged, "tasks", "0101-new.md"),
    "---\nid: new-widget\ntitle: Draft widget\nstatus: planned\n---\n",
  )
  await writeFile(
    join(rootPath, ".makina", "factory", "0001-add-widget", "state.json"),
    JSON.stringify({
      slug: "0001-add-widget",
      planDir: "docs/plans/0001-add-widget",
      baseBranch: "main",
      base: FIXTURE_BASE_OID,
      planBranch: "plan/0001-add-widget",
      integrationWorktree: join(rootPath, "wt"),
      startedAt: 0,
      updatedAt: 0,
      phase: "running",
      [INVOKING_SESSION_ID_KEY]: "run-session",
      tasks: {
        widget: { ...registeredTask(), stage: "develop" },
      },
    }),
  )
  await writeFile(join(rootPath, ".makina", "factory", "0001-add-widget", "run.lock"), "active\n")
}

async function useDashboardFixtures(root: string, stateBase: string): Promise<string> {
  await writeDashboardFixtures(
    join(root, "docs", "plans", "0001-add-widget"),
    join(stateBase, "drafts", repoKey(root), "0011-new-widget"),
    root,
  )
  return join(root, ".makina", "factory", "0001-add-widget")
}

/** Rewrite the fixture run's checkpoint with `edit` applied to its parsed content. */
async function editRunCheckpoint(
  runDir: string,
  edit: (checkpoint: Checkpoint) => void,
): Promise<void> {
  const path = join(runDir, "state.json")
  const checkpoint = (await Bun.file(path).json()) as Checkpoint
  edit(checkpoint)
  await writeFile(path, JSON.stringify(checkpoint))
}

/** Seed a published plan with readable and soon-unreadable documents, a nested directory and a packet. */
async function seedPermissionPlan(root: string): Promise<string> {
  const partial = join(root, "docs", "plans", "0001-partial")
  await mkdir(join(partial, "tasks"), { recursive: true })
  await mkdir(join(partial, "notes"))
  await writeFile(join(partial, "PLAN.md"), "# Scope")
  await writeFile(join(partial, "STATUS.md"), "# Partial\n")
  await writeFile(join(partial, "notes", "x.md"), "hidden")
  await writeFile(join(partial, "tasks", "0101-a.md"), "---\nid: a\n---\n")
  return partial
}

/** Run `body` with every path unreadable, restoring access afterwards so cleanup can remove it. */
async function withoutAccess(paths: string[], body: () => Promise<void>): Promise<void> {
  await Promise.all(paths.map((path) => chmod(path, NO_ACCESS_MODE)))
  try {
    await body()
  } finally {
    await Promise.all(
      paths.map((path) => {
        let choice: 420 | 493
        if (path.endsWith(".md")) {
          choice = FILE_MODE
        } else {
          choice = DIRECTORY_MODE
        }
        return chmod(path, choice).catch(() => undefined)
      }),
    )
  }
}

/** No permission bits: reading fails with EACCES for any non-root owner. */
const NO_ACCESS_MODE = 0o000

/** Restores a directory's owner access so fixture cleanup can remove it. */
const DIRECTORY_MODE = 0o755

/** Restores a file's owner read access. */
const FILE_MODE = 0o644

/** Hex digits of a full SHA-1 object ID; checkpoints accept only a full ID as `base`. */
const SHA1_OID_LENGTH = 40

/** A full object ID for on-disk checkpoint fixtures, which refuse abbreviated or symbolic bases. */
const FIXTURE_BASE_OID = "c".repeat(SHA1_OID_LENGTH)

const STALE_LOCK_TIME = new Date(0)

/** Exceeds every valid pid, so the probe deterministically reports a dead owner. */
const DEAD_PID = 2_147_483_647

/** Status records use bounded opens, other Markdown documents use readFile. */
export function recordMarkdownReads(fs: typeof import("node:fs/promises")) {
  const reads = spyOn(fs, "readFile")
  const opens = spyOn(fs, "open")
  return {
    paths: () =>
      [...reads.mock.calls, ...opens.mock.calls]
        .map(([file]) => String(file))
        .filter((path) => path.endsWith(".md")),
    clear() {
      reads.mockClear()
      opens.mockClear()
    },
    [Symbol.dispose]() {
      opens.mockRestore()
      reads.mockRestore()
    },
  }
}

export type { DashboardContext }
export {
  DEAD_PID,
  editRunCheckpoint,
  linkedCheckoutFixture,
  STALE_LOCK_TIME,
  seedPermissionPlan,
  useDashboardFixtures,
  withDashboardState,
  withoutAccess,
  writeDashboardFixtures,
}
