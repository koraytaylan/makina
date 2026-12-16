/** Original-blocker replay: a failed task's real gates, proved on its saved branch in a fresh checkout. */
import { loadCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { planRecordPrefix } from "./executionContract.ts"
import { WITNESS_SCOPE } from "./executionWitness.ts"
import { branchHead, revParse } from "./gitRepository.ts"
import { type CleanupFailure, withDisposableScratchCheckout } from "./gitWorktree.ts"
import {
  assertWitnessRecord,
  changedTrackedPaths,
  guardedCheckout,
  prove,
} from "./lifecycleProof.ts"
import { noop } from "./noop.ts"
import { acceptanceChecks } from "./planChecks.ts"
import { forEachSequentially } from "./sequential.ts"
import { landedDependenciesMissing, mergeLandedDependencies } from "./taskDependencies.ts"
import type { ExecutionCheck, FactoryConfig, Plan, Task } from "./types.ts"

/** Cancellation and cleanup reporting of {@link replayPlanBlockers}. */
interface ReplayOptions {
  signal?: AbortSignal
  /** Receives each failed replay checkout cleanup step; see {@link logCheckoutCleanup}. */
  onCleanupFailure: CleanupFailure
}

/** What every replay of one run shares. */
interface BlockerReplay {
  root: string
  plan: Plan
  config: FactoryConfig
  checkpoint: Checkpoint
  recordPrefix: string
  options: ReplayOptions
}

/**
 * The commit a resume would run `task` on: its saved branch, merged with any landed dependency the
 * branch lacks. The merge is made in its own disposable checkout, because a replay checkout refuses
 * any change of history; its commit stays on no ref.
 * @returns The commit, or undefined when the work conflicts with the dependencies.
 */
async function resumedRevision(
  { root, plan, checkpoint, options }: BlockerReplay,
  task: Task,
  branch: string,
): Promise<string | undefined> {
  if ((await landedDependenciesMissing(root, task, checkpoint, branch)).length === 0) {
    return branch
  }
  const { onCleanupFailure } = options
  return withDisposableScratchCheckout(
    root,
    { ref: branch, name: "dependencies", onCleanupFailure },
    async (directory) => {
      if ((await landedDependenciesMissing(directory, task, checkpoint)).length === 0) {
        return branch
      }
      const planTip = await branchHead(root, checkpoint.planBranch)
      const merge = { taskId: task.id, planTip, planPath: plan.relPath }
      if ((await mergeLandedDependencies(directory, merge)) === "conflicted") {
        return
      }
      return revParse(directory, "HEAD")
    },
  )
}

/**
 * The dependencies a failed task waits for since it failed: a repair or amendment that adds a
 * dependency edge makes a task wait for work its saved branch cannot carry. Only runnable tasks
 * count, since a gated or unknown dependency never lands, so none is waited for and the task is
 * replayed.
 */
function awaitedDependencies(plan: Plan, checkpoint: Checkpoint, task: Task): string[] {
  const unlanded = task.dependsOn.filter((id) => {
    const dependency = plan.tasks.find((candidate) => candidate.id === id)
    return dependency?.status !== "done" && checkpoint.tasks[id]?.stage !== "done"
  })
  const runnable = unlanded.every((id) =>
    plan.tasks.some((candidate) => candidate.id === id && !candidate.gated),
  )
  if (runnable) {
    return unlanded
  }
  return []
}

/**
 * Prove one failed task's real gates on the tree its resume would run.
 * @returns The proof line; a branch that conflicts with its dependencies restarts on resume, so nothing remains to replay.
 */
async function replayBlocker(
  replay: BlockerReplay,
  task: Task,
  check: ExecutionCheck,
  branch: string,
): Promise<string> {
  const { root, config, recordPrefix } = replay
  const { signal, onCleanupFailure } = replay.options
  const commandEvidence: string[] = []
  try {
    const revision = await resumedRevision(replay, task, branch)
    if (revision === undefined) {
      return `Original plan blocker '${task.id}': its branch conflicts with landed dependencies, so the resume restarts it from the plan branch and nothing preserved remains to replay`
    }
    await guardedCheckout(
      root,
      revision,
      async (directory) => {
        // No prototype fixtures here: this is the exact preserved implementation.
        // Approved actions may add what the architect itself would create (such as an
        // initial lockfile) but never rewrite, delete or stage its tracked bytes.
        commandEvidence.push(...(await prove(check.actions ?? [], directory, noop, { signal })))
        const rewritten = await changedTrackedPaths(directory)
        if (rewritten.length > 0) {
          throw new Error(
            `Replay action changed the preserved implementation: ${rewritten.join(", ")}`,
          )
        }
        // Like the real task gate sweep, a replayed gate may write only ignored output.
        commandEvidence.push(
          ...(await prove(acceptanceChecks(task, config), directory, noop, {
            signal,
            rejectCheckoutChanges: true,
          })),
        )
        await assertWitnessRecord(directory, recordPrefix)
      },
      { onCleanupFailure, scope: WITNESS_SCOPE },
    )
  } catch (error) {
    throw new Error(
      `Original plan blocker '${task.id}' (branch ${branch}): ${errorMessage(error)}`,
      { cause: error },
    )
  }
  return `Original plan blocker '${task.id}': approved actions left tracked files unchanged and actual task gates passed against preserved implementation in a fresh checkout\n${commandEvidence.join("\n")}`
}

/**
 * Reproduce structural failures against preserved implementation, not a
 * substitute compatibility program. A failed task that now waits for a task that has not landed is
 * deferred, with its execution route still required: its gates cannot pass before that work lands,
 * and the resume runs them on the tree that carries it. Replayed gate output stays quiet, but each
 * failed cleanup step of a replay checkout reaches `onCleanupFailure` (see
 * {@link logCheckoutCleanup}) without changing the proof's outcome.
 */
async function replayPlanBlockers(
  root: string,
  plan: Plan,
  config: FactoryConfig,
  options: ReplayOptions,
): Promise<string[]> {
  const { signal } = options
  const checkpoint = await loadCheckpoint(root, plan.slug)
  const proof: string[] = []
  if (!checkpoint || checkpoint.phase === "landed") {
    return proof
  }
  const recordPrefix = await planRecordPrefix(root, plan)
  const replay = { root, plan, config, checkpoint, recordPrefix, options }
  await forEachSequentially(Object.entries(checkpoint.tasks), async ([id, progress]) => {
    signal?.throwIfAborted()
    if (progress.stage !== "failed") {
      return
    }
    const task = plan.tasks.find((candidate) => candidate.id === id)
    if (!task || task.status === "done") {
      return
    }
    const check = plan.executionChecks?.find((candidate) => candidate.tasks.includes(id))
    if (!check) {
      throw new Error(`Missing execution route for original plan blocker '${id}'`)
    }
    const awaited = awaitedDependencies(plan, checkpoint, task)
    if (awaited.length > 0) {
      proof.push(
        `Original plan blocker '${id}': deferred, it now waits for ${awaited.join(", ")} to land, so its gates run on a tree that carries that work once the resume reaches it`,
      )
      return
    }
    proof.push(await replayBlocker(replay, task, check, progress.branch))
  })
  return proof
}

export { awaitedDependencies, replayPlanBlockers }
