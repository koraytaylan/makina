/**
 * A finished plan ready for delivery, without a run: a base checkout whose `origin` is a bare
 * repository one commit behind it, a plan branch whose tip is the completion commit in its own
 * integration checkout, and the factory deps and state `deliverCompletedPlan` reads.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CHECKPOINT_FILE, planBranchName, slugDir } from "../src/checkpoint.ts"
import { ensureGitignore } from "../src/checkpointIgnore.ts"
import type { Checkpoint } from "../src/checkpointTypes.ts"
import { INVOKING_SESSION_ID_KEY } from "../src/externalKeys.ts"
import { deliverCompletedPlan } from "../src/factoryDelivery.ts"
import type { FactoryDeps, FactoryExecutionState, TaskStageEvent } from "../src/factoryTypes.ts"
import { pathPresent, unlessMissing } from "../src/fsPath.ts"
import { gitOk } from "../src/git.ts"
import { revParse } from "../src/gitRepository.ts"
import { commitAll } from "../src/gitTree.ts"
import { finalSweepChecks } from "../src/planChecks.ts"
import { runTracker } from "../src/planFollowers.ts"
import type { SessionApi } from "../src/sessions.ts"
import type { FactoryConfig, Plan, Task } from "../src/types.ts"
import { baseCheckpoint } from "./checkpointFixtures.ts"
import { parsedLines } from "./configRefusal.ts"
import { commitChange, type RemoteFixture, remoteFixture } from "./gitRemoteFixtures.ts"

const DELIVERY_SLUG = "0001-deliver-widgets"
const DELIVERY_PLAN_DIR = `docs/plans/${DELIVERY_SLUG}`
const DELIVERY_BRANCH = planBranchName(DELIVERY_SLUG)
const REPOSITORY = "acme/widgets"
const TOKEN_VARIABLE = "FORGE_TOKEN"
const TOKEN = "test-token"
/** The plan title the fixture's STATUS.md heading states. */
const PLAN_TITLE = "Deliver widgets"
/** The one landed task and the one gated task the fixture's run has. */
const LANDED_TASK: Task = { id: "add-widget", title: "Add the widget" } as Task
const SKIPPED_TASK = "later-widget"
/** The plan's own check, which the final plan gates ran. */
const PLAN_CHECK = { name: "widgets", command: "bun run check-widgets" }

/** The `[delivery]` lines of a pull request delivery to `origin`, more lines after them. */
function deliveryLines(...more: string[]): string[] {
  return ["[delivery]", 'kind = "pull_request"', 'forge = "github"', ...more]
}

/** The `[github]` lines of a repository on the fake GitHub at `apiUrl`. */
function githubLines(apiUrl: string): string[] {
  return [
    "[github]",
    `token_env = "${TOKEN_VARIABLE}"`,
    `api_url = "${apiUrl}"`,
    `repository = "${REPOSITORY}"`,
  ]
}

/** The top-level line naming the fixture's base branch, which every table follows. */
const BASE_BRANCH_LINE = 'base_branch = "main"'

/** The settings of a delivery to the fake GitHub at `apiUrl`. */
function githubDelivery(apiUrl: string, ...more: string[]): FactoryConfig {
  return parsedLines(BASE_BRANCH_LINE, ...githubLines(apiUrl), ...deliveryLines(...more))
}

interface DeliveryFixture {
  readonly remote: RemoteFixture
  readonly root: string
  /** The remote's `main`, as pushed before the run. */
  readonly remoteBase: string
  /** The run's base, one commit ahead of the remote's `main`. */
  readonly base: string
  /** The completion commit at the tip of the plan branch. */
  readonly head: string
  readonly worktree: string
  readonly checkpoint: Checkpoint
  readonly stages: TaskStageEvent[]
  readonly logs: string[]
  /** Deliver the plan with `config`; `signal` stands for the run's own. */
  readonly deliver: (config: FactoryConfig, signal?: AbortSignal) => Promise<string>
  /** The checkpoint as saved on disk, or undefined before the first save. */
  readonly saved: () => Promise<Record<string, unknown> | undefined>
}

/** The repository with its `origin` one commit behind, and the plan branch ending in its completion. */
async function finishedPlanRepository() {
  const remote = await remoteFixture()
  const { root } = remote
  await ensureGitignore(root)
  await commitAll(root, "test: ignore the run state")
  await gitOk(root, ["remote", "add", "origin", remote.remote])
  await gitOk(root, ["push", "-q", "origin", "main"])
  const remoteBase = await revParse(root, "HEAD")
  const base = await commitChange(root, "local")
  const worktree = join(remote.parent, "wt")
  await gitOk(root, ["worktree", "add", "-q", "-b", DELIVERY_BRANCH, worktree, base])
  await mkdir(join(worktree, DELIVERY_PLAN_DIR), { recursive: true })
  await writeFile(
    join(worktree, DELIVERY_PLAN_DIR, "STATUS.md"),
    `---\nstatus: completed\n---\n# Plan 0001 — ${PLAN_TITLE}\n`,
  )
  const head = await commitAll(worktree, `chore: record completion of ${DELIVERY_SLUG}`)
  return { remote, root, remoteBase, base, worktree, head }
}

/** The run's state at the end of its final plan gates, with one landed and one skipped task. */
function finishedRunState(root: string, base: string, worktree: string): FactoryExecutionState {
  const checkpoint = baseCheckpoint(root, {
    slug: DELIVERY_SLUG,
    planDir: DELIVERY_PLAN_DIR,
    base,
    phase: "integrating",
    planBranch: DELIVERY_BRANCH,
    integrationWorktree: worktree,
  })
  return {
    checkpoint,
    planBranch: DELIVERY_BRANCH,
    integrationWorktree: worktree,
    runnable: [LANDED_TASK],
    statuses: new Map([[LANDED_TASK.id, "done"]]),
    skipped: [SKIPPED_TASK],
    failed: [],
  } as unknown as FactoryExecutionState
}

/** The checkpoint of `root`'s run as saved on disk, or undefined before the first save. */
async function savedCheckpoint(root: string): Promise<Record<string, unknown> | undefined> {
  const path = join(slugDir(root, DELIVERY_SLUG), CHECKPOINT_FILE)
  const text = await unlessMissing(readFile(path, "utf8"))
  if (text === undefined) {
    return undefined
  }
  return JSON.parse(text) as Record<string, unknown>
}

/** The finished plan's repository, its remote and its plan branch, ready to deliver. */
async function deliveryFixture(): Promise<DeliveryFixture> {
  const repository = await finishedPlanRepository()
  const { root, base, worktree, head } = repository
  const state = finishedRunState(root, base, worktree)
  const stages: TaskStageEvent[] = []
  const logs: string[] = []
  const plan = {
    slug: DELIVERY_SLUG,
    relPath: DELIVERY_PLAN_DIR,
    dir: join(worktree, DELIVERY_PLAN_DIR),
    tasks: [LANDED_TASK],
    checks: [PLAN_CHECK],
  } as unknown as Plan
  const deliver = async (config: FactoryConfig, signal?: AbortSignal): Promise<string> => {
    // A run reaches a delivery with its plan checkout attached; an earlier delivery removed it.
    if (!(await pathPresent(worktree))) {
      await gitOk(root, ["worktree", "add", "-q", worktree, DELIVERY_BRANCH])
    }
    const deps = {
      api: {} as SessionApi,
      root,
      plan,
      config,
      [INVOKING_SESSION_ID_KEY]: "session",
      toolCalling: "code-mode",
      log: (message: string) => logs.push(message),
      onTaskStage: (event: TaskStageEvent) => stages.push(event),
      signal,
    } as FactoryDeps
    const tracker = runTracker({ root, config, slug: plan.slug, log: deps.log })
    return deliverCompletedPlan(
      deps,
      { ...state, tracker },
      {
        ok: true,
        plan,
        head,
        gates: finalSweepChecks(plan, config).gates,
      },
    )
  }
  return {
    ...repository,
    checkpoint: state.checkpoint,
    stages,
    logs,
    deliver,
    saved: () => savedCheckpoint(root),
  }
}

export type { DeliveryFixture }
export {
  BASE_BRANCH_LINE,
  DELIVERY_BRANCH,
  DELIVERY_PLAN_DIR,
  DELIVERY_SLUG,
  deliveryFixture,
  deliveryLines,
  githubDelivery,
  githubLines,
  LANDED_TASK,
  PLAN_CHECK,
  PLAN_TITLE,
  REPOSITORY,
  SKIPPED_TASK,
  TOKEN,
  TOKEN_VARIABLE,
}
