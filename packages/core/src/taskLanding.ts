/** Task landing: the persisted merge budget, the serialized plan-branch merge, its record and landed-checkout cleanup. */
import { setTimeout as delay } from "node:timers/promises"
import { doublingBackoffMs } from "./backoff.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import { errorMessage, refusalOf } from "./errorMessage.ts"
import { removeBuildDirectory } from "./execution.ts"
import { assertOwnedBranchCheckout, writeTaskStatus } from "./factoryContext.ts"
import { isRecoverableRoleSession } from "./factoryRoleSessions.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps, TaskLandingOptions } from "./factoryTypes.ts"
import { git, gitOk, shortOid } from "./git.ts"
import { type MergeResult, mergeBranch } from "./gitMerge.ts"
import { branchHead, resolveRevision, revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { type CleanupStep, runCleanupSteps, serializedWorktree } from "./gitWorktree.ts"
import { hostConfigurationRule, hostConfigurationSince } from "./hostConfigurationChanges.ts"
import { ignoreRejection, noop } from "./noop.ts"
import { landedTaskUpdates } from "./planFrontmatter.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { resolveTaskConflict, verifyCleanConflictReplay } from "./taskConflict.ts"
import { type TaskLandingRun, taskStage } from "./taskRunState.ts"
import { reportTaskStage } from "./taskStages.ts"

/**
 * Plan-branch landing attempts one task may spend, persisted as `mergeAttempts`
 * so the budget survives checkpoint resumes; only an explicit retry of a
 * failed task re-arms it.
 */
const MAX_MERGE_ATTEMPTS = 9

/** Times a plan-branch merge Git refused before it started is tried again. */
const MAX_REFUSED_MERGE_RETRIES = 3

/** Wait before the first retry of a refused merge; each later wait doubles. */
const REFUSED_MERGE_BACKOFF_MS = 250

/**
 * Whether a failed merge without conflicts changed nothing in `checkout`: the plan head is where it
 * was (`head`), and either no merge is recorded or one is recorded over an unchanged tree and index.
 * A Git that meets a held index lock only after it recorded the merge (2.43 does; a later one
 * refuses first) leaves that record, `MERGE_HEAD`, and nothing else. A merge that moved the head or
 * changed the tree or the index started, and is never tried again.
 */
async function refusedBeforeStart(checkout: string, head: string): Promise<boolean> {
  if ((await revParse(checkout, "HEAD")) !== head) {
    return false
  }
  return (await resolveRevision(checkout, "MERGE_HEAD")) === undefined || statusClean(checkout)
}

/**
 * Remove the record of a merge Git never started from `checkout`, so the next attempt meets the
 * checkout as it was. A record Git cannot remove yet, because the index lock is still held, stays:
 * the next merge is then refused for it and judged again.
 */
async function abandonRecordedMerge(checkout: string): Promise<void> {
  if ((await resolveRevision(checkout, "MERGE_HEAD")) !== undefined) {
    await git(checkout, ["merge", "--abort"])
  }
}

/** Check after any queue or retry wait. Once Git starts, settle its result even on a stop. */
async function checkLandingStop(deps: FactoryDeps): Promise<void> {
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  deps.taskSignal?.throwIfAborted()
}

/**
 * Merge the verified task revision into the plan checkout. A merge Git refused
 * before it started (no conflict, the plan head where it was and nothing in
 * the checkout changed) is tried again after a short doubling wait, at most
 * {@link MAX_REFUSED_MERGE_RETRIES} times: another process that holds the
 * checkout's index lock for a moment never fails a task. Such a retry is not a
 * judged landing attempt and spends no merge budget.
 */
function mergeTaskRevision(
  deps: FactoryDeps,
  integrationWorktree: string,
  taskOid: string,
  taskId: string,
): Promise<MergeResult> {
  return repeatSequentially(async (attempt) => {
    const head = await revParse(integrationWorktree, "HEAD")
    await checkLandingStop(deps)
    const result = await mergeBranch(integrationWorktree, taskOid, `chore: land task ${taskId}`)
    if (result.code === 0 || result.conflicts.length > 0) {
      return result
    }
    const refused = await refusedBeforeStart(integrationWorktree, head)
    if (!refused || attempt >= MAX_REFUSED_MERGE_RETRIES) {
      return result
    }
    deps.log(
      `task ${taskId}: Git refused the plan-branch merge before it started; trying again (${attempt + 1}/${MAX_REFUSED_MERGE_RETRIES})`,
    )
    ignoreRejection(
      roleMilestone(
        deps.api,
        deps.invokingSessionID,
        `Task ${taskId}: Git refused the plan-branch merge; trying again (${attempt + 1}/${MAX_REFUSED_MERGE_RETRIES}).`,
        { stage: "land" },
      ),
    )
    await delay(doublingBackoffMs(REFUSED_MERGE_BACKOFF_MS, attempt + 1))
    await abandonRecordedMerge(integrationWorktree)
    return REPEAT
  })
}

/**
 * Merge the task branch into the plan branch, replaying conflicts into the task
 * worktree, within the persisted {@link MAX_MERGE_ATTEMPTS} budget. An exhausted
 * budget, including one spent before a resume, fails closed before any further
 * stage update, merge or conflict-resolution spend. An attempt a stop ended, or
 * whose conflict worker's session was lost, was not judged: it is given back
 * before its failure propagates.
 * @returns The landed task revision's short OID, or undefined once the budget is spent.
 */
function landTask(deps: FactoryDeps, options: TaskLandingRun): Promise<string | undefined> {
  const { checkpoint, task } = options
  const { root } = deps
  const tstate = checkpoint.tasks[task.id]
  return repeatSequentially(async () => {
    const attempt = tstate.mergeAttempts + 1
    if (attempt > MAX_MERGE_ATTEMPTS) {
      return
    }
    tstate.stage = "land"
    tstate.mergeAttempts = attempt
    // Persist each attempt before performing its merge.
    await saveCheckpoint(root, checkpoint)
    await taskStage(deps, "land")
    const outcome = await attemptTaskLanding(deps, { ...options, attempt }).catch(
      async (error: unknown) => {
        if (
          isRecoverableRoleSession(error) ||
          deps.taskSignal?.aborted ||
          (await runStopRequested(deps))
        ) {
          tstate.mergeAttempts = attempt - 1
          await saveCheckpoint(root, checkpoint)
        }
        throw error
      },
    )
    if (outcome.kind === "exhausted") {
      return
    }
    if (outcome.kind === "retry") {
      return REPEAT
    }
    // Announce outside the landing chain so chat delivery never delays other landings.
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Task ${task.id} landed as ${shortOid(outcome.oid)}.`,
      { task: task.id, stage: "done", landingOid: outcome.oid },
    )
    return shortOid(outcome.oid)
  })
}

function currentLanding(
  deps: FactoryDeps,
  options: TaskLandingRun & { readonly attempt: number },
): {
  readonly deps: FactoryDeps
  readonly options: TaskLandingRun & { readonly attempt: number }
} {
  const currentPlan = options.contract.plan
  const currentTask =
    currentPlan.tasks.find((candidate) => candidate.id === options.task.id) ?? options.task
  let nextDeps = deps
  if (currentPlan !== deps.plan) {
    nextDeps = { ...deps, plan: currentPlan }
  }
  let nextOptions = options
  if (currentTask !== options.task) {
    nextOptions = { ...options, task: currentTask }
  }
  return { deps: nextDeps, options: nextOptions }
}

/** Serialize plan-branch merges, then replay conflicts outside that queue into the task checkout. */
async function attemptTaskLanding(
  deps: FactoryDeps,
  options: TaskLandingRun & { readonly attempt: number },
): Promise<{ kind: "retry" } | { kind: "exhausted" } | { kind: "landed"; oid: string }> {
  const current = currentLanding(deps, options)
  const { checkpoint, task, serialized, attempt } = current.options
  const { integrationWorktree } = checkpoint
  const outcome = await serialized(
    async (): Promise<{ kind: "landed"; oid: string } | { kind: "conflict"; planTip: string }> => {
      const taskOid = await verifiedTaskRevision(current.deps, current.options)
      await refuseHostConfiguration(current.deps, current.options, taskOid)
      // The verified commit is merged, never the branch name, so merged_as names exactly what landed.
      const result = await mergeTaskRevision(current.deps, integrationWorktree, taskOid, task.id)
      if (result.code === 0) {
        return {
          kind: "landed",
          oid: await finishTaskLanding(current.deps, current.options, taskOid),
        }
      }
      if (result.conflicts.length === 0) {
        await git(integrationWorktree, ["merge", "--abort"]).catch(noop)
        throw new Error(`task landing failed: ${result.stderr || result.stdout}`)
      }
      const planTip = await branchHead(current.deps.root, checkpoint.planBranch)
      await gitOk(integrationWorktree, ["merge", "--abort"])
      return { kind: "conflict", planTip }
    },
  )
  if (outcome.kind === "landed") {
    await cleanUpLandedTask(current.deps, current.options)
    return outcome
  }
  if (attempt >= MAX_MERGE_ATTEMPTS) {
    return { kind: "exhausted" }
  }
  return replayLandingConflict(current.deps, current.options, outcome.planTip)
}

/** Merge the immutable plan commit captured under `serialized` into the task worktree. */
async function replayLandingConflict(
  deps: FactoryDeps,
  options: TaskLandingRun & { readonly attempt: number },
  planTip: string,
): Promise<{ kind: "retry" }> {
  const { checkpoint, task } = options
  const { worktree } = checkpoint.tasks[task.id]
  deps.log(`task ${task.id}: plan-branch landing conflicted, replaying into the task worktree`)
  const headBefore = await revParse(worktree, "HEAD")
  await checkLandingStop(deps)
  // Merge the immutable plan commit captured under `serialized` so an unreviewed concurrent
  // plan-checkout correction can never be pulled into this task branch.
  const replay = await mergeBranch(worktree, planTip, `chore: merge plan head into ${task.id}`)
  if (replay.conflicts.length > 0) {
    await resolveTaskConflict(deps, options, replay.conflicts, planTip)
    return { kind: "retry" }
  }
  if (replay.code !== 0) {
    // A merge refused before it started (dirty or untracked paths, a bad ref)
    // is not a conflict a worker can resolve: fail closed on Git's
    // own cause, abandoning any merge state it left so the checkout stays clean.
    await git(worktree, ["merge", "--abort"]).catch(noop)
    throw new Error(`task replay failed: ${replay.stderr || replay.stdout}`)
  }
  if ((await revParse(worktree, "HEAD")) !== headBefore) {
    await verifyCleanConflictReplay(deps, options, planTip)
  }
  return { kind: "retry" }
}

/**
 * The task revision a landing may merge: the owned task branch's head, which
 * the task checkout must still have checked out. A checkout on another branch
 * or a detached HEAD fails closed before any merge.
 * @throws {Error} Naming the actual branch, or both commits when the branch
 *   head and the checkout's HEAD differ.
 */
async function verifiedTaskRevision(
  deps: FactoryDeps,
  options: TaskLandingOptions,
): Promise<string> {
  const { checkpoint, task } = options
  const { branch, worktree } = checkpoint.tasks[task.id]
  const head = await assertOwnedBranchCheckout({
    worktree,
    branch,
    subject: `task ${task.id} checkout`,
    action: "land the task",
  })
  const tip = await branchHead(deps.root, branch)
  if (tip !== head) {
    throw new Error(
      `refused: task ${task.id} branch ${branch} is at ${shortOid(tip)} but its checkout HEAD is ${shortOid(head)}; refusing to land the task`,
    )
  }
  return tip
}

/**
 * Refuse a task revision that brings a change of host configuration into the plan branch, whatever
 * its gates and review judged: nothing is merged and the plan branch is unchanged.
 * @throws {Error} A refusal naming the task, its branch and the paths.
 */
async function refuseHostConfiguration(
  deps: FactoryDeps,
  options: TaskLandingOptions,
  taskOid: string,
): Promise<void> {
  const { checkpoint, task } = options
  const planHead = await branchHead(deps.root, checkpoint.planBranch)
  const paths = await hostConfigurationSince(checkpoint.integrationWorktree, planHead, taskOid)
  if (paths.length > 0) {
    throw new Error(
      refusalOf(
        `task ${task.id} branch ${checkpoint.tasks[task.id].branch} at ${shortOid(taskOid)} changes ${hostConfigurationRule(paths)}; refusing to land the task; the plan branch is unchanged`,
      ),
    )
  }
}

/**
 * Record the merged task revision and done status on the plan branch and
 * persist the matching checkpoint completion. Only this record runs inside
 * the landing serializer; checkout cleanup follows outside it.
 */
async function finishTaskLanding(
  deps: FactoryDeps,
  options: TaskLandingOptions,
  taskOid: string,
): Promise<string> {
  const { root, plan, log } = deps
  const { checkpoint, task } = options
  const { integrationWorktree } = checkpoint
  const tstate = checkpoint.tasks[task.id]
  await writeTaskStatus(integrationWorktree, plan, task, landedTaskUpdates(taskOid))
  await commitAll(integrationWorktree, `chore: record landing of ${task.id}`)
  tstate.stage = "done"
  tstate.finishedAt = Date.now()
  tstate.landingOid = taskOid
  await saveCheckpoint(root, checkpoint)
  deps.onTaskLanded?.(task)
  log(`task ${task.id}: landed on ${checkpoint.planBranch} as ${shortOid(taskOid)}`)
  return taskOid
}

/**
 * Remove a landed task's checkout, branch and gate build output, the task's
 * scripted teardown. Each step is attempted on its own, in order, and every
 * failure is logged and named in a stage report, never thrown: the landing
 * record and checkpoint are already durable, so a cleanup failure can only leave
 * named leftovers, which are pruned when the plan lands. A resume runs it for a
 * landing it adopts from the crash window before the landing's checkpoint save.
 */
async function cleanUpLandedTask(
  deps: FactoryDeps,
  options: Pick<TaskLandingOptions, "checkpoint" | "task">,
): Promise<void> {
  const { root, log } = deps
  const { checkpoint, task } = options
  const { branch: taskBranch, worktree } = checkpoint.tasks[task.id]
  reportTaskStage(deps, task.id, "teardown")
  const steps: CleanupStep[] = [
    [
      "checkout removal",
      () => serializedWorktree(() => gitOk(root, ["worktree", "remove", "--force", worktree])),
    ],
    ["branch deletion", () => gitOk(root, ["branch", "-D", taskBranch])],
    // The landed checkout is gone, so its gate build output and scratch must not outlive it.
    ["build output cleanup", () => removeBuildDirectory(worktree)],
  ]
  await runCleanupSteps(steps, (label, error) => {
    log(`task ${task.id}: landed ${label} failed: ${errorMessage(error)}`)
    reportTaskStage(deps, task.id, "teardown", { note: `${label} failed` })
  })
}

export { cleanUpLandedTask, landTask, MAX_MERGE_ATTEMPTS, MAX_REFUSED_MERGE_RETRIES }
