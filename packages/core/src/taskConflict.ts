/** Plan-branch conflict replay: the conflict worker, conflict-marker checks and fresh gates and review of the merged tree. */
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { writeTaskStatus } from "./factoryContext.ts"
import { isRecoverableRoleSession } from "./factoryRoleSessions.ts"
import type { FactoryDeps, TaskRunContext, TaskRunOptions } from "./factoryTypes.ts"
import { lstatIfPresent } from "./fsPath.ts"
import { git, gitOk } from "./git.ts"
import { mergeBranch } from "./gitMerge.ts"
import { branchHead } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { noop } from "./noop.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { collectInstructionFiles } from "./promptsInstructions.ts"
import { resolveConflictPacket } from "./promptsIntegration.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { collectFailureDiagnosis, rerouteTask } from "./taskRetry.ts"
import {
  failureHistoryPacket,
  rethrowIfStopping,
  type StageAdvance,
  type TaskDriveState,
  type TaskLandingRun,
  throwIfTerminal,
} from "./taskRunState.ts"
import {
  classifyWorkerError,
  classifyWorkerReply,
  developTask,
  implementationBrief,
  removeDeveloper,
  type WorkerReroute,
} from "./taskWorker.ts"

/**
 * Git's opening and closing conflict-marker lines. A bare `=======` line is
 * not matched on its own, because it is also a valid setext or reST heading
 * underline in a correctly resolved file.
 */
const CONFLICT_MARKER_PATTERN = /^(?:<{7}|>{7})(?: |\r?$)/mu

/** Git's binary heuristic: a NUL byte within this many leading bytes marks content as binary. */
const BINARY_SNIFF_BYTES = 8000

/**
 * Conflict workers share failure-aware retries and architect ownership with
 * ordinary implementation. One replay context, bound to the pool's real task
 * statuses, carries the resolution through fresh gates and review.
 */
async function resolveTaskConflict(
  deps: FactoryDeps,
  options: TaskLandingRun,
  conflicts: string[],
  planTip: string,
): Promise<void> {
  const { checkpoint, task } = options
  const { worktree } = checkpoint.tasks[task.id]
  const context = await replayTaskContext(deps, options)
  let outcome: "resolved" | "amended" | "failed"
  try {
    outcome = await runConflictImplementation(context, conflicts)
  } finally {
    await removeDeveloper(context)
  }
  if (outcome === "failed") {
    return
  }
  if (outcome === "resolved") {
    await commitResolvedConflict(worktree, deps, task, planTip)
    context.instructions = await collectInstructionFiles(worktree, context.task.touches)
    options.review.acceptedHead = await verifyConflictReplay(context, options.advanceReplay)
    return
  }
  await settleAmendedConflict(context, deps, options)
}

async function commitResolvedConflict(
  worktree: string,
  deps: FactoryDeps,
  task: TaskLandingRun["task"],
  planTip: string,
): Promise<void> {
  await restorePlanRecord(worktree, deps.plan.relPath, planTip)
  await writeTaskStatus(worktree, deps.plan, task, { status: "in_review" })
  await commitAll(worktree, `chore: resolve plan-branch conflicts for ${task.id}`)
}

async function mergeAmendedPlanPass(
  context: TaskRunContext,
  deps: FactoryDeps,
  options: TaskLandingRun,
): Promise<"ready" | "failed" | typeof REPEAT> {
  const { checkpoint, task, serialized } = options
  const { worktree } = context
  context.deps = { ...deps, plan: options.contract.plan, stageNote: "replay" }
  const planTip = await serialized(() => branchHead(context.deps.root, checkpoint.planBranch))
  const replay = await mergeBranch(worktree, planTip, `chore: merge plan head into ${task.id}`)
  if (replay.conflicts.length > 0) {
    let resolved: "resolved" | "amended" | "failed"
    try {
      resolved = await runConflictImplementation(context, replay.conflicts)
    } finally {
      await removeDeveloper(context)
    }
    if (resolved === "failed") {
      return "failed"
    }
    if (resolved === "amended") {
      return REPEAT
    }
    await commitResolvedConflict(worktree, context.deps, task, planTip)
    return "ready"
  }
  if (replay.code === 0) {
    await restorePlanRecord(worktree, context.deps.plan.relPath, planTip)
    await writeTaskStatus(worktree, context.deps.plan, task, { status: "in_review" })
    if (!(await statusClean(worktree))) {
      await commitAll(worktree, `chore: record plan-branch replay for ${task.id}`)
    }
    return "ready"
  }
  await git(worktree, ["merge", "--abort"]).catch(noop)
  throw new Error(`task replay failed: ${replay.stderr || replay.stdout}`)
}

async function settleAmendedConflict(
  context: TaskRunContext,
  deps: FactoryDeps,
  options: TaskLandingRun,
): Promise<void> {
  const maxAmendments = deps.config.taskAmendments + 1
  const settled = await repeatSequentially((pass) => {
    if (pass >= maxAmendments) {
      return Promise.reject(new Error("refused: conflict replay exceeded the plan amendment limit"))
    }
    return mergeAmendedPlanPass(context, deps, options)
  })
  if (settled === "failed") {
    return
  }
  context.instructions = await collectInstructionFiles(context.worktree, context.task.touches)
  options.review.acceptedHead = await verifyConflictReplay(
    context,
    options.advanceReplay,
    "architect",
  )
}

/**
 * Run one conflict worker and classify its failure as ordinary implementation
 * does: a lost or silent session abandons the replayed merge and restarts the
 * landing on the session-recovery budget, a terminal turn failure or a FAILED
 * report goes straight to the architect, and only an invalid report or
 * leftover markers spend a developer retry.
 * @returns True once every conflicted path is free of conflict markers.
 */
async function runConflictImplementation(
  context: TaskRunContext,
  conflicts: string[],
): Promise<"resolved" | "amended" | "failed"> {
  const { deps, worktree, tstate } = context
  const packet = `${resolveConflictPacket(conflicts, worktree)}\n\n${implementationBrief(context)}\n\n${failureHistoryPacket(tstate)}`
  let reply: string
  try {
    reply = await developTask(context, packet, { titleSuffix: " — conflict resolution" })
  } catch (error) {
    await rethrowIfStopping(deps, error)
    if (isRecoverableRoleSession(error)) {
      // The restarted landing must find its reviewed snapshot, not a half-resolved merge.
      await abortConflictMerge(worktree)
      throw error
    }
    return rerouteConflict(context, classifyWorkerError(error, "Conflict worker failed"))
  }
  const reroute = classifyWorkerReply(
    reply,
    "Conflict worker did not return a valid implementation report.",
  )
  if (reroute) {
    return rerouteConflict(context, reroute)
  }
  const unresolved = await conflictMarkerPaths(worktree, conflicts)
  if (unresolved.length === 0) {
    return "resolved"
  }
  const evidence = `Unresolved conflict markers remain in: ${unresolved.join(", ")}`
  await collectFailureDiagnosis(context, evidence)
  return rerouteConflict(context, { route: "retry", evidence })
}

/** The conflicted paths whose resolved content still carries a Git conflict marker. */
async function conflictMarkerPaths(worktree: string, paths: string[]): Promise<string[]> {
  const marked = await Promise.all(
    paths.map(async (path) => {
      if (await hasConflictMarkers(join(worktree, path))) {
        return path
      }
      return ""
    }),
  )
  return marked.filter(Boolean)
}

/**
 * Scan one resolved path for conflict markers. A path resolved by deletion, or
 * replaced by a link or directory, has no text to scan, and binary content
 * (Git's heuristic: a NUL byte in its first {@link BINARY_SNIFF_BYTES} bytes)
 * is never decoded as text; every other read error propagates.
 */
async function hasConflictMarkers(path: string): Promise<boolean> {
  const info = await lstatIfPresent(path)
  if (!info?.isFile()) {
    return false
  }
  const content = await readFile(path)
  if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return false
  }
  return CONFLICT_MARKER_PATTERN.test(content.toString("utf8"))
}

/** Abandon the replayed plan-branch merge; a missing merge means the checkout moved, so this fails closed. */
async function abortConflictMerge(worktree: string): Promise<void> {
  await gitOk(worktree, ["merge", "--abort"])
}

/**
 * Abandon the replayed merge and send a failed conflict worker to its
 * classified path: a reported failure gets one architect owner without spending
 * a developer retry, a reply with no valid report spends one.
 * @returns False, since the conflict stays unresolved; a terminal task failure throws.
 */
async function rerouteConflict(
  context: TaskRunContext,
  reroute: WorkerReroute,
): Promise<"amended" | "failed"> {
  await abortConflictMerge(context.worktree)
  const planBefore = context.contract.plan
  const replayState: TaskDriveState = { context, stage: "develop", accepted: false }
  throwIfTerminal(await rerouteTask(replayState, reroute, { consult: false }))
  if (replayState.stage === "architect" && context.contract.plan !== planBefore) {
    return "amended"
  }
  return "failed"
}

/**
 * Build the replay context for one conflict. It shares the pool's task
 * statuses, so a failure recorded during replay is visible to the scheduler.
 */
async function replayTaskContext(
  deps: FactoryDeps,
  options: TaskRunOptions,
): Promise<TaskRunContext> {
  const { checkpoint, task, serialized, statuses, contract } = options
  const tstate = checkpoint.tasks[task.id]
  return {
    deps: { ...deps, stageNote: "replay" },
    checkpoint,
    task,
    serialized,
    contract,
    tstate,
    worktree: tstate.worktree,
    taskBranch: tstate.branch,
    statuses,
    developed: false,
    instructions: await collectInstructionFiles(tstate.worktree, task.touches),
  }
}

/**
 * Conflict edits invalidate prior proof and acceptance; a fresh reviewer must judge the merged tree.
 * @returns The commit the replay's independent review accepted.
 */
async function verifyConflictReplay(
  context: TaskRunContext,
  advance: StageAdvance,
  initialStage: "architect" | "gate" = "gate",
): Promise<string> {
  const state: TaskDriveState = { context, stage: initialStage, accepted: false }
  try {
    await verifyReplayRounds(state, advance)
  } finally {
    await removeDeveloper(context)
  }
  if (!(state.accepted && state.acceptedHead)) {
    throw new Error("refused: conflict replay reached landing without an accepted review snapshot")
  }
  return state.acceptedHead
}

/**
 * Drive the conflict-resolved tree through fresh gates and review on its own
 * replay state, so a lost replay session restarts only that inner stage rather
 * than the outer landing whose accepted snapshot the resolution superseded.
 */
async function verifyReplayRounds(state: TaskDriveState, advance: StageAdvance): Promise<void> {
  if (state.stage === "land") {
    return
  }
  const progress = await advance(state)
  throwIfTerminal(progress)
  return verifyReplayRounds(state, advance)
}

/**
 * Verify a clean replay merge of the plan branch into a task worktree: restore the plan record,
 * refresh task status, commit if dirty, and run fresh gates and independent review.
 */
async function verifyCleanConflictReplay(
  deps: FactoryDeps,
  options: TaskLandingRun,
  planTip: string,
): Promise<void> {
  const { plan } = deps
  const { checkpoint, task } = options
  const { worktree } = checkpoint.tasks[task.id]
  await restorePlanRecord(worktree, plan.relPath, planTip)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: record plan-branch replay for ${task.id}`)
  }
  const context = await replayTaskContext(deps, options)
  options.review.acceptedHead = await verifyConflictReplay(context, options.advanceReplay)
}

export { resolveTaskConflict, verifyCleanConflictReplay }
