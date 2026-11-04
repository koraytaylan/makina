import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { preExistingFailure } from "./baselineGates.ts"
import {
  type CheckoutState,
  checkoutSnapshot,
  checkoutState,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { saveCheckpoint, taskBranchName, taskState, taskWorktreePath } from "./checkpoint.ts"
import { parseDeveloperReport } from "./developerReport.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { removeBuildDirectory } from "./execution.ts"
import { CHILD_SESSION_ID_KEY, INVOKING_SESSION_ID_KEY, PARENT_ID_KEY } from "./externalKeys.ts"
import {
  assertOwnedBranchCheckout,
  branchLabel,
  resolvedRoleModel,
  writeTaskStatus,
} from "./factoryContext.ts"
import {
  finishAfterTurn,
  finishTrackedSession,
  isRecoverableRoleSession,
  MAX_ROLE_SESSION_RECOVERIES,
  promptVerdictWithFormatRetry,
  roleSessionLossLabel,
  roleTurnOptions,
  settled,
  spawnTrackedSession,
} from "./factoryRoleSessions.ts"
import { developerRules, implementingArchitectRules, reviewerRules } from "./factoryRoles.ts"
import { concurrentFailure, runStopRequested, stopCause } from "./factoryStop.ts"
import type {
  FactoryDeps,
  TaskLandingOptions,
  TaskOutcome,
  TaskRunContext,
  TaskRunOptions,
} from "./factoryTypes.ts"
import { lstatIfPresent, pathPresent } from "./fsPath.ts"
import { type GateResult, gateBlocker } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { git, gitOk, shortOid } from "./git.ts"
import { isLockfile, mergeBranch } from "./gitMerge.ts"
import { branchExists, branchHead, resolveRevision, revParse } from "./gitRepository.ts"
import { diffNameOnly, MAKINA_DIR, statusClean, uncommittedPaths } from "./gitStatus.ts"
import { commitAll } from "./gitTree.ts"
import { type CleanupStep, runCleanupSteps, serializedWorktree } from "./gitWorktree.ts"
import { dirtyPlanRecordPaths, planRecordsDirty } from "./integrationEdits.ts"
import { noop } from "./noop.ts"
import { MAKINA_PERMISSIONS } from "./permissions.ts"
import { amendPlanForTask } from "./planAmendment.ts"
import {
  acceptanceChecks,
  architectTaskChecks,
  planWideTaskChecks,
  taskChecks,
} from "./planChecks.ts"
import { landedTaskUpdates } from "./planFrontmatter.ts"
import { inPathTree, PLAN_ARCHITECTURE_DOCUMENT, PLAN_SCOPE_DOCUMENT } from "./planPaths.ts"
import { approvedPlanRef, restorePlanRecord } from "./planRecord.ts"
import {
  architectTakeoverPacket,
  developBriefPacket,
  developerFailurePacket,
  gateCorrectionPacket,
} from "./prompts.ts"
import { collectInstructionFiles, instructionBlock } from "./promptsInstructions.ts"
import {
  resolveConflictPacket,
  reviewBriefPacket,
  verdictRetryPacket,
} from "./promptsIntegration.ts"
import { ReviewDeliveryError } from "./reviewDeliveryError.ts"
import {
  AmbiguousReviewBaseline,
  restartTaskBranch,
  reviewBaseline,
  taskReviewDiff,
} from "./reviewDiff.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import {
  type PromptOptions,
  promptAndExtract,
  roleMilestone,
  type SpawnOptions,
  taskRoleApi,
} from "./sessions.ts"
import { SessionTurnError } from "./sessionTurnError.ts"
import {
  driveTaskOrchestrator,
  finishTaskOrchestrator,
  orchestratorStage,
  type TaskDriveResult,
  type TaskDriver,
  type TaskOrchestrator,
  TaskOrchestratorFailure,
  type TaskProgress,
} from "./taskOrchestrator.ts"
import { tokenRecorder } from "./tokenUsage.ts"
import { unclaimedChanges } from "./touchClaims.ts"
import { TransientError } from "./transientError.ts"
import {
  DEFAULT_FINDING_SEVERITY,
  type DeveloperFailure,
  type Gate,
  type PermissionRule,
  type Plan,
  type Task,
  type TaskCheckpoint,
  type Verdict,
} from "./types.ts"
import { parseVerdict } from "./verdict.ts"
import { failureFingerprint } from "./verification.ts"

/**
 * Plan-branch landing attempts one task may spend, persisted as `mergeAttempts`
 * so the budget survives checkpoint resumes; only an explicit retry of a
 * failed task re-arms it.
 */
const MAX_MERGE_ATTEMPTS = 9

/**
 * Correction passes a takeover architect gets after any failed attempt, whether
 * an invalid or failed report, a failed or provider-refused session, a gate failure,
 * timeout or repeat, or a review rejection or failed review delivery, persisted
 * as `architectCorrections`; exhausting this budget fails the task.
 */
const MAX_TAKEOVER_CORRECTIONS = 2

/**
 * Git's opening and closing conflict-marker lines. A bare `=======` line is
 * not matched on its own, because it is also a valid setext or reST heading
 * underline in a correctly resolved file.
 */
const CONFLICT_MARKER_PATTERN = /^(?:<{7}|>{7})(?: |\r?$)/mu

/** Failure-history placeholder for a worker that left no implementation report. */
const NO_IMPLEMENTATION_REPLY = "No implementation reply was available."

/** Git's binary heuristic: a NUL byte within this many leading bytes marks content as binary. */
const BINARY_SNIFF_BYTES = 8000

/**
 * Failed proof recorded when a passing task gate sweep still left project-file
 * changes behind that no individual gate's own checkout guard reported.
 */
const GATE_MUTATION_OUTPUT =
  "Task gates changed project files in the checkout; gates must not modify the code they prove, so this proof is invalid. Keep formatters and generators out of task gates, or commit their output as implementation work."

const GATE_MUTATION_RESULT: GateResult = {
  passed: false,
  output: GATE_MUTATION_OUTPUT,
  fingerprint: failureFingerprint(GATE_MUTATION_OUTPUT),
}

/** One task through develop → gates → review → land within its retry and merge budgets. */
async function runTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskOutcome> {
  const context = await prepareTask(deps, options)
  let outcome: TaskOutcome = {
    task: context.task,
    ok: false,
    detail: "host lifecycle failed before a task outcome was recorded",
  }
  let summary = "Task orchestration could not finish."
  const orchestration: { driven?: boolean } = {}
  try {
    const result = await driveFreshOrchestrators(context, orchestration)
    if (result.cleanupError !== undefined) {
      // A verified failure keeps its recorded cause; only a landed task fails closed below.
      if (result.outcome.ok || context.tstate.stage !== "failed") {
        throw result.cleanupError
      }
      const unconfirmed = `coordinator finish unconfirmed: ${errorMessage(result.cleanupError)}`
      deps.log(`task ${context.task.id}: ${unconfirmed}`)
      outcome = { task: context.task, ...result.outcome }
      summary = `${result.summary}\n${unconfirmed}`
      return outcome
    }
    outcome = { task: context.task, ...result.outcome }
    ;({ summary } = result)
    return outcome
  } catch (error) {
    if (context.tstate.stage === "done") {
      outcome = { task: context.task, ok: true, detail: context.tstate.landingOid ?? "landed" }
      summary = `Task landed, but orchestrator lifecycle failed: ${errorMessage(error)}`
      throw error
    }
    summary = errorMessage(error)
    // A run stop interrupts role turns and the coordinator; it is not a task failure,
    // but a real failure that coincided with it is still named.
    if (await runStopRequested(deps)) {
      outcome = await stopTask(
        context,
        `${stopCause(deps)}${concurrentFailure(error, deps.signal)}`,
      )
      return outcome
    }
    outcome = await failTask(context, errorMessage(error))
    return outcome
  } finally {
    try {
      await removeDeveloper(context)
    } finally {
      if (context.deps.taskOrchestrator) {
        if (orchestration.driven !== true) {
          await finishTrackedSession(deps, deps.invokingSessionID, context.deps.taskOrchestrator.id)
        }
        await finishTaskOrchestrator(context.deps.taskOrchestrator, outcome, summary)
      }
    }
  }
}

/**
 * Drive a coordinator to a verified outcome, replacing a deleted or silent
 * coordinator session with a fresh one bound to the persisted task stage.
 * Replacements draw from the same task-level session-recovery budget as stage
 * restarts, are parented to the invoking chat with the run-level session API,
 * and never start after a run stop. A coordinator is untracked only once its
 * drive confirms the session finished; an unconfirmed finish stays in the stop
 * monitor's set so a later kill switch still interrupts it.
 * @returns The verified outcome with any unconfirmed coordinator finish as its `cleanupError`.
 */
function driveFreshOrchestrators(
  context: TaskRunContext,
  orchestration: { driven?: boolean },
): Promise<TaskDriveResult> {
  const { deps, checkpoint, tstate } = context
  return repeatSequentially(async () => {
    // Only a coordinator that reached its drive finishes itself; a replacement
    // spawned after a recovery must again be finished and untracked by runTask.
    orchestration.driven = false
    await startTaskOrchestrator(context)
    const orchestrator = context.deps.taskOrchestrator
    if (!orchestrator) {
      throw new Error("task orchestrator was not created")
    }
    orchestration.driven = true
    try {
      // An unconfirmed coordinator finish is returned with the verified outcome; runTask
      // keeps a recorded failure's cause and still fails a landed task closed.
      const result = await driveTaskOrchestrator(orchestrator, createTaskDriver(context))
      if (result.cleanupError === undefined) {
        deps.untrackSession?.(orchestrator.id)
      }
      return result
    } catch (caught) {
      const error = confirmedDriveError(deps, orchestrator.id, caught)
      // A deleted coordinator is a host-state failure, not a task failure; a landed or
      // recorded-failed task is terminal and never restarts in a fresh coordinator.
      const recoveries = tstate.transientRetries + 1
      if (
        !isRecoverableRoleSession(error) ||
        tstate.stage === "done" ||
        tstate.stage === "failed" ||
        recoveries > MAX_ROLE_SESSION_RECOVERIES ||
        (await runStopRequested(deps))
      ) {
        throw error
      }
      tstate.transientRetries = recoveries
      await saveCheckpoint(deps.root, checkpoint)
      deps.log(
        `task ${context.task.id}: orchestrator session ${roleSessionLossLabel(error)}; starting a fresh coordinator at ${tstate.stage} (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES})`,
      )
      // Retire the dead coordinator's worker under its own scope before restoring run-level deps.
      await removeDeveloper(context)
      context.deps = deps
      return REPEAT
    }
  })
}

/**
 * A coordinator drive failure to judge: one after a confirmed coordinator
 * finish is untracked and judged as its driver error; one whose finish also
 * failed stays combined, tracked for the stop monitor and never recoverable.
 */
function confirmedDriveError(deps: FactoryDeps, orchestratorId: string, caught: unknown): unknown {
  if (!(caught instanceof TaskOrchestratorFailure && caught.coordinatorFinished)) {
    return caught
  }
  deps.untrackSession?.(orchestratorId)
  return caught.cause
}

/** Nest task workers under an explicitly titled coordinator, leaving plan-level work in the main chat. */
async function startTaskOrchestrator(context: TaskRunContext): Promise<void> {
  const { deps, task, worktree, tstate, checkpoint } = context
  const model = resolvedRoleModel(deps.config, "orchestrator")
  const spawn: SpawnOptions = {
    [PARENT_ID_KEY]: deps.invokingSessionID,
    title: `Task orchestrator: ${task.file}`,
    directory: deps.root,
    permissions: [
      ...reviewerRules(deps.plan),
      { action: MAKINA_PERMISSIONS.task, resource: "*", effect: "allow" },
    ],
    model,
    verification: [],
  }
  const id = await spawnTrackedSession(deps, spawn)
  const taskOrchestrator: TaskOrchestrator = {
    api: deps.api,
    id,
    parentId: deps.invokingSessionID,
    slug: task.id,
    file: task.file,
    worktree,
    toolCalling: deps.toolCalling,
    brief: `Approved plan: ${join(worktree, deps.plan.relPath, PLAN_SCOPE_DOCUMENT)}\nArchitecture: ${join(worktree, deps.plan.relPath, PLAN_ARCHITECTURE_DOCUMENT)}\nTask worktree: ${worktree}\n${instructionBlock(context.instructions, worktree)}\n\n# Task ${task.file} — ${task.title}\n\n${task.body.trim()}`,
    spawn,
    architectModel: resolvedRoleModel(deps.config, "architect"),
    architectGates: architectTaskChecks(deps.plan, task, deps.config),
    // A run stop cancels the coordinator's own turn, not only the stages it starts.
    turns: roleTurnOptions(deps, deps.signal),
    // Its read-only architect consultation is a role session the stop monitor must interrupt too.
    ...(deps.trackSession && { trackSession: deps.trackSession }),
    ...(deps.untrackSession && { untrackSession: deps.untrackSession }),
  }
  context.deps = {
    ...deps,
    api: taskRoleApi(deps.api, id),
    [INVOKING_SESSION_ID_KEY]: id,
    taskOrchestrator,
  }
  tstate.orchestratorSessionID = id
  await saveCheckpoint(deps.root, checkpoint)
}

function taskStage(deps: FactoryDeps, stage: string): Promise<void> {
  if (deps.taskOrchestrator) {
    return orchestratorStage(deps.taskOrchestrator, stage)
  }
  return Promise.resolve()
}

/** Task role turns stop with the task's own signal, not only the run's. */
function taskTurnOptions(deps: FactoryDeps): PromptOptions {
  return roleTurnOptions(deps, deps.taskSignal)
}

/** Refuse checkpoint paths outside task ownership, then attach and claim the task's checkout. */
async function prepareTask(deps: FactoryDeps, options: TaskRunOptions): Promise<TaskRunContext> {
  const { checkpoint, task, statuses, serialized, contract } = options
  const tstate = taskState(checkpoint, task.id)
  const { root, plan } = deps
  const worktree = taskWorktreePath(root, plan.slug, task.id)
  const taskBranch = taskBranchName(plan.slug, task.id)
  if (
    (tstate.worktree && tstate.worktree !== worktree) ||
    (tstate.branch && tstate.branch !== taskBranch)
  ) {
    throw new Error(
      `refused: task ${task.id} checkpoint points outside its owned worktree or branch`,
    )
  }
  const context: TaskRunContext = {
    deps: { ...deps, recordTokens: tokenRecorder(tstate, "tokens") },
    checkpoint,
    task,
    statuses,
    serialized,
    contract,
    tstate,
    worktree,
    taskBranch,
    developed: false,
    instructions: { agreements: [], readmes: [] },
  }
  tstate.worktree = context.worktree
  tstate.branch = context.taskBranch
  tstate.startedAt ??= Date.now()
  tstate.finishedAt = undefined
  await saveCheckpoint(root, checkpoint)
  await attachTaskWorktree(context)
  await ensureReviewableBaseline(context)
  await claimTask(context)
  context.instructions = await collectInstructionFiles(context.worktree, task.touches)
  return context
}

/**
 * Restart a task branch whose history cannot form one review baseline with the
 * plan tip, before any role runs. Repaired plans reattach branches that merged
 * an older lineage and a newer base; those bases conflict outside the plan
 * record, so review would fail only after the developer had finished. The
 * branch's prior commits (and any uncommitted work) stay on a preserved ref,
 * and the task restarts from the plan tip with fresh retry counters.
 */
async function ensureReviewableBaseline(context: TaskRunContext): Promise<void> {
  const { deps, checkpoint, task, worktree, tstate, serialized } = context
  const { root, plan, log } = deps
  try {
    await reviewBaseline(worktree, { planBranch: checkpoint.planBranch, planPath: plan.relPath })
    return
  } catch (error) {
    if (!(error instanceof AmbiguousReviewBaseline)) {
      throw error
    }
  }
  const planTip = await serialized(() => branchHead(root, checkpoint.planBranch))
  const prior = await restartTaskBranch({
    root,
    worktree,
    planTip,
    preservedRef: (oid) => `refs/makina/preserved/${plan.slug}/${task.id}/${oid}`,
    message: `chore: preserve task ${task.id} before restart`,
  })
  Object.assign(tstate, {
    stage: "registered",
    transientRetries: 0,
    gateAttempts: 0,
    gateFailureFingerprint: undefined,
    reviewAttempts: 0,
    mergeAttempts: 0,
    gateCorrections: 0,
    developerFailureCount: 0,
    developerFailures: undefined,
    implementation: undefined,
    architectTakenOver: false,
    failureReason: undefined,
  })
  await saveCheckpoint(root, checkpoint)
  log(
    `task ${task.id}: restarted from ${shortOid(planTip)} because its review baseline was ambiguous; prior commits preserved at refs/makina/preserved/${plan.slug}/${task.id}/${prior}`,
  )
}

/**
 * Preserve an existing task checkout or reattach its branch before creating a
 * new task branch. Worktree registration runs only under the process-wide
 * worktree serializer; the landing lock is held just long enough to read a
 * settled plan-branch tip, so a new branch never forks between a landing's
 * merge and its record commit.
 */
async function attachTaskWorktree(context: TaskRunContext): Promise<void> {
  const { root, log } = context.deps
  const { task, worktree, taskBranch, checkpoint, serialized } = context
  if (await pathPresent(worktree)) {
    // Only the task's own branch may be resumed; anything else at this path
    // (another checkout, a detached HEAD) would receive the task's commits.
    await assertOwnedBranchCheckout({
      worktree,
      branch: taskBranch,
      subject: `task ${task.id} checkout`,
      action: "resume the task",
    })
    log(`task ${task.id}: resuming in existing worktree`)
    return
  }
  if (await branchExists(root, taskBranch)) {
    await serializedWorktree(() => gitOk(root, ["worktree", "add", worktree, taskBranch]))
    log(`task ${task.id}: reattached worktree on ${taskBranch}`)
    return
  }
  const forkPoint = await serialized(() => branchHead(root, checkpoint.planBranch))
  await serializedWorktree(() =>
    gitOk(root, ["worktree", "add", "-b", taskBranch, worktree, forkPoint]),
  )
  log(`task ${task.id}: worktree on ${taskBranch}`)
}

/** Restore the host-owned packet before claiming work; failed tasks receive fresh retry counters. */
async function claimTask(context: TaskRunContext): Promise<void> {
  const { plan, log } = context.deps
  const { task, worktree, tstate } = context
  await restorePlanRecord(worktree, plan.relPath)
  if (task.status === "todo") {
    await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
    // A stopped task resumes on a branch that already carries its claim.
    if (!(await statusClean(worktree))) {
      await commitAll(worktree, `chore: claim task ${task.id}`)
    }
    return
  }
  if (task.status !== "failed") {
    return
  }
  tstate.gateAttempts = 0
  tstate.gateFailureFingerprint = undefined
  tstate.gateCorrections = 0
  tstate.failureReason = undefined
  tstate.reviewAttempts = 0
  tstate.mergeAttempts = 0
  tstate.transientRetries = 0
  tstate.developerFailureCount = 0
  tstate.architectTakenOver = false
  tstate.architectCorrections = 0
  tstate.amendmentAttempts = 0
  tstate.toolchainAmendments = 0
  tstate.implementation = undefined
  await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
  // A failed run whose failure record was never committed already carries the claim.
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: retry task ${task.id}`)
  }
  log(`task ${task.id}: retrying with a fresh budget`)
}

/**
 * The implementation brief for the task's current owner: the architect
 * takeover packet once the architect owns implementation, otherwise the
 * developer brief, both naming the owner's own verification check catalog on its host.
 * Ordinary implementation and conflict resolution share this one choice.
 */
function implementationBrief(context: TaskRunContext): string {
  const { deps, task, worktree, instructions } = context
  const role = implementationRole(context)
  const input = {
    plan: deps.plan,
    task,
    worktree,
    instructions,
    checks: implementationChecks(context, role),
    toolCalling: deps.toolCalling,
  }
  if (role === "architect") {
    return architectTakeoverPacket(input)
  }
  return developBriefPacket(input)
}

/**
 * Where a failed implementation turn goes: a structural blocker escalates to
 * one architect owner, an ordinary failure spends a retry.
 */
interface WorkerReroute {
  route: "escalate" | "retry"
  evidence: string
  /** Set when the worker reported the approved plan contract itself as the blocker. */
  planBlocker?: true
}

/**
 * Classify an implementation worker's reply. A reported plan blocker
 * escalates; a FAILED report, or a reply without a valid report, retries.
 * Both ordinary implementation and conflict resolution route through this one
 * rule set so the blocker policy cannot drift between them.
 * @param reply The worker's raw reply text.
 * @param missingReportEvidence Evidence recorded when the reply has no valid report.
 * @returns The reroute, or undefined when the report claims success.
 */
function classifyWorkerReply(
  reply: string,
  missingReportEvidence: string,
): WorkerReroute | undefined {
  const report = parseDeveloperReport(reply)
  if (!report) {
    return { route: "retry", evidence: missingReportEvidence }
  }
  const detail = `${report.reason}\n${report.failed.join("\n")}`
  if (report.blocker === "plan") {
    return { route: "escalate", evidence: `Plan contract blocker: ${detail}`, planBlocker: true }
  }
  if (report.status === "FAILED") {
    return { route: "retry", evidence: detail }
  }
  return undefined
}

/**
 * Classify an implementation worker's thrown turn failure. Callers rethrow
 * stops and recoverable sessions first; what remains is a terminal provider
 * failure, which escalates, or an ordinary failure, which retries.
 * @param error The non-recoverable error the worker turn threw.
 * @param prefix The caller's evidence prefix naming the failed worker.
 */
function classifyWorkerError(error: unknown, prefix: string): WorkerReroute {
  let choice: "escalate" | "retry"
  if (error instanceof SessionTurnError) {
    choice = "escalate"
  } else {
    choice = "retry"
  }
  return {
    route: choice,
    evidence: `${prefix}: ${errorMessage(error)}`,
  }
}

function implementationRole(context: TaskRunContext): "developer" | "architect" {
  if (context.task.role === "architect" || context.tstate.architectTakenOver) {
    return "architect"
  }
  return "developer"
}

/**
 * The checks an implementation role's makina_verify session is bound to; its
 * packet names this same catalog, so the prompt never advertises a different one.
 * A developer gets every gate its work is accepted against, an architect every
 * configured gate.
 */
function implementationChecks(context: TaskRunContext, role: "developer" | "architect"): Gate[] {
  const { deps, task } = context
  if (role === "architect") {
    return architectTaskChecks(deps.plan, task, deps.config)
  }
  return acceptanceChecks(deps.plan, task, deps.config)
}

/** Persist implementation context; failed workers are retired before a fresh retry or architect takeover. */
async function developTask(
  context: TaskRunContext,
  prompt: string,
  instructions = "",
  titleSuffix?: string,
): Promise<string> {
  const { deps, checkpoint, task, tstate, worktree } = context
  const { api, config, invokingSessionID, log, plan, root } = deps
  const role = implementationRole(context)
  let stage: "architect" | "develop"
  if (role === "architect") {
    stage = "architect"
  } else {
    stage = "develop"
  }
  const model = resolvedRoleModel(config, role)
  if (!context.developed) {
    context.developed = true
    log(`task ${task.id}: developing in a ${role} subagent on ${model} — ${task.title}`)
  }
  tstate.stage = stage
  tstate.implementation = { role, instructions, report: "" }
  await saveCheckpoint(root, checkpoint)
  await taskStage(deps, stage)
  if (!context.developerSessionId) {
    context.developerSessionId = await spawnTrackedSession(deps, {
      [PARENT_ID_KEY]: invokingSessionID,
      title: `${(role === "architect" && "Architect") || "Developer"}: ${task.file}${titleSuffix ?? ((role === "architect" && task.role !== "architect" && " — takeover") || "")}`,
      directory: worktree,
      permissions: implementationPermissions(role, plan, task),
      verification: implementationChecks(context, role),
      unrestrictedVerification: role === "architect",
      model,
    })
  }
  const reply = await promptAndExtract(
    api,
    context.developerSessionId,
    prompt,
    taskTurnOptions(deps),
  )
  tstate.implementation.report = reply
  await saveCheckpoint(root, checkpoint)
  let choice2: "Architect" | "Developer"
  if (role === "architect") {
    choice2 = "Architect"
  } else {
    choice2 = "Developer"
  }
  await roleMilestone(
    api,
    invokingSessionID,
    `${choice2} ${task.id}:\n${excerpt(reply, MAX_ROLE_SUMMARY_CHARACTERS)}`,
    {
      [CHILD_SESSION_ID_KEY]: context.developerSessionId,
      task: task.id,
      role,
      stage: "result",
    },
  )
  return reply
}

/** Clear the owned developer ID before best-effort removal so repeated cleanup is harmless. */
async function removeDeveloper(context: TaskRunContext): Promise<void> {
  if (!context.developerSessionId) {
    return
  }
  const sessionId = context.developerSessionId
  context.developerSessionId = undefined
  await finishTrackedSession(context.deps, context.deps.invokingSessionID, sessionId)
}

/**
 * Keep a task interrupted by a run stop resumable: its persisted stage and
 * retry budgets stay as they are, its interrupted work is preserved on the task
 * branch, no failure record or milestone is written, and the scheduler reports
 * the run as stopped rather than failed.
 */
async function stopTask(context: TaskRunContext, cause: string): Promise<TaskOutcome> {
  const { deps, task, checkpoint, tstate } = context
  await preserveInterruptedWork(context)
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(`task ${task.id}: stopped at ${tstate.stage} — ${cause}`)
  return { task, ok: false, stopped: true, detail: `stopped at ${tstate.stage}: ${cause}` }
}

/**
 * Leave an interrupted task checkout clean for an owned resume: abandon an
 * unfinished conflict merge (landing replays it), restore the host-owned plan
 * record, and commit any in-progress implementation work on the task branch.
 */
async function preserveInterruptedWork(context: TaskRunContext): Promise<void> {
  const { deps, task, worktree } = context
  if ((await resolveRevision(worktree, "MERGE_HEAD")) !== undefined) {
    await gitOk(worktree, ["merge", "--abort"])
  }
  await restorePlanRecord(worktree, deps.plan.relPath)
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: preserve interrupted work on task ${task.id}`)
  }
}

/** Bound on the one-line cause a failed task keeps in its checkpoint, plan summary and log. */
const FAILURE_SUMMARY_CHARACTERS = 400

/**
 * The one-line cause a failed task records: whitespace collapsed and bounded.
 * A header line such as "Architect takeover failed at review:" names no cause on
 * its own, so the summary carries the evidence that follows it.
 */
function failureSummary(detail: string): string {
  return excerpt(detail.replace(/\s+/gu, " ").trim(), FAILURE_SUMMARY_CHARACTERS)
}

/** Preserve failed work, record failure in the scheduler and checkpoint, and release its developer. */
async function failTask(context: TaskRunContext, detail: string): Promise<TaskOutcome> {
  const { deps, task, statuses, worktree, checkpoint, tstate } = context
  const { root, plan, log } = deps
  statuses.set(task.id, "failed")
  await restorePlanRecord(worktree, plan.relPath)
  // The failure record is best-effort, but a lost one is named for the operator.
  const recordLost = (error: unknown): void =>
    log(`task ${task.id}: failure record not committed: ${errorMessage(error)}`)
  await writeTaskStatus(worktree, plan, task, { status: "failed" }).catch(recordLost)
  await commitAll(worktree, `chore: mark task ${task.id} failed`).catch(recordLost)
  tstate.stage = "failed"
  tstate.finishedAt = Date.now()
  tstate.failureReason = failureSummary(detail)
  await saveCheckpoint(root, checkpoint)
  log(`task ${task.id}: failed — ${tstate.failureReason}`)
  await roleMilestone(deps.api, deps.invokingSessionID, `Task ${task.id} failed: ${detail}`, {
    task: task.id,
    stage: "failed",
  })
  await removeDeveloper(context)
  return { task, ok: false, detail }
}

interface TaskDriveState {
  context: TaskRunContext
  stage: "develop" | "architect" | "gate" | "review" | "land"
  accepted: boolean
  acceptedHead?: string
}

/** Only the task-orchestrator's native tool invokes these transitions; the main scheduler waits. */
function createTaskDriver(context: TaskRunContext): TaskDriver {
  const state: TaskDriveState = {
    context,
    stage: initialTaskStage(context),
    accepted: false,
  }
  return {
    initial: taskProgress(
      state,
      `Task ready for its orchestrator.\n${failureHistoryPacket(context.tstate)}`,
    ),
    advance: async (instructions, signal) => {
      context.deps = { ...context.deps, taskSignal: signal }
      try {
        signal.throwIfAborted()
        const progress = await advanceTaskWithSessionRecovery(state, instructions)
        if (!progress.done) {
          signal.throwIfAborted()
        }
        return progress
      } catch (error) {
        if (error instanceof TaskTerminalError) {
          return error.progress
        }
        if (context.tstate.stage === "done") {
          throw error
        }
        if (signal.aborted || (await runStopRequested(context.deps))) {
          // An interrupted tool call, lost coordinator or run stop is not a task failure: keep the
          // persisted stage and every retry budget, and retire only the interrupted worker.
          await removeDeveloper(context).catch((cleanupError: unknown) =>
            context.deps.log(
              `task ${context.task.id}: interrupted worker cleanup failed: ${errorMessage(cleanupError)}`,
            ),
          )
          throw error
        }
        return terminalTaskProgress(await failTask(context, errorMessage(error)))
      }
    },
  }
}

/**
 * Rethrow a role failure unchanged once the task stage or the run is stopping.
 * A kill switch persists its marker and interrupts every role turn before the
 * stop monitor's next poll aborts the run signal, so the marker is read here
 * too: an interrupted turn must keep its persisted stage and every retry,
 * recovery and escalation budget instead of being classified as a failure.
 */
async function rethrowIfStopping(deps: FactoryDeps, error: unknown): Promise<void> {
  deps.taskSignal?.throwIfAborted()
  if (await runStopRequested(deps)) {
    throw error
  }
}

/** Resume at the persisted stage so a replacement orchestrator cannot replay landed or reviewed work. */
function initialTaskStage(context: TaskRunContext): TaskDriveState["stage"] {
  const persisted = context.tstate.stage
  if (persisted === "review" || persisted === "land") {
    return "review"
  }
  if (persisted === "gate" || context.task.status === "in_review") {
    return "gate"
  }
  if (implementationRole(context) === "architect") {
    return "architect"
  }
  return "develop"
}

/**
 * Retry one stage after its role session disappeared or never replied. Session
 * recovery draws from the task-level {@link MAX_ROLE_SESSION_RECOVERIES} budget,
 * shared with coordinator replacement, and never consumes the developer-retry
 * or merge budget; cancellation (the stage signal or a run stop) is never recovered.
 */
function advanceTaskWithSessionRecovery(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  return repeatSequentially(async () => {
    try {
      return await advanceTaskStage(state, instructions)
    } catch (error) {
      const { context } = state
      const { deps, tstate, checkpoint } = context
      await rethrowIfStopping(deps, error)
      if (!isRecoverableRoleSession(error)) {
        throw error
      }
      const recoveries = tstate.transientRetries + 1
      if (recoveries > MAX_ROLE_SESSION_RECOVERIES) {
        throw error
      }
      const condition = roleSessionLossLabel(error)
      tstate.transientRetries = recoveries
      await saveCheckpoint(deps.root, checkpoint)
      deps.log(
        `task ${context.task.id}: role session ${condition} at ${state.stage}; restarting the stage in a fresh session (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES})`,
      )
      await roleMilestone(
        deps.api,
        deps.invokingSessionID,
        `Task ${context.task.id}: a ${state.stage} role session ${condition}; the host is restarting the stage in a fresh session.`,
        {
          task: context.task.id,
          stage: state.stage,
          recovery: recoveries,
        },
      )
      await removeDeveloper(context)
      return REPEAT
    }
  })
}

function taskProgress(state: TaskDriveState, evidence: string): TaskProgress {
  return {
    stage: state.stage,
    done: false,
    evidence,
  }
}

/**
 * A task outcome {@link failTask} already recorded inside nested landing work
 * (conflict resolution or its replayed proof). Outer drivers return the carried
 * progress rather than recording the failure a second time.
 */
class TaskTerminalError extends Error {
  readonly progress: TaskProgress

  constructor(progress: TaskProgress) {
    super(progress.evidence)
    this.name = "TaskTerminalError"
    this.progress = progress
  }
}

/** Surface terminal progress from nested landing work as a {@link TaskTerminalError}. */
function throwIfTerminal(progress: TaskProgress): void {
  if (progress.done) {
    throw new TaskTerminalError(progress)
  }
}

function terminalTaskProgress(outcome: TaskOutcome): TaskProgress {
  let choice4: "done" | "failed"
  if (outcome.ok) {
    choice4 = "done"
  } else {
    choice4 = "failed"
  }
  return {
    stage: choice4,
    done: true,
    evidence: outcome.detail,
    outcome: { ok: outcome.ok, detail: outcome.detail },
  }
}

/** Orchestrator guidance narrows the work; it never grants authority the host withholds. */
function focusedPacket(packet: string, instructions: string): string {
  return `${packet}\n\n# Task orchestrator instructions\nThese narrow your work; they never authorize editing a plan record (the host discards the edit and treats it as a plan blocker), waiving a gate or changing a model.\n${instructions}`
}

async function advanceTaskStage(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  switch (state.stage) {
    case "develop":
    case "architect":
      return advanceTaskImplementation(state, instructions)
    case "gate":
      return advanceTaskGates(state)
    case "review":
      return advanceTaskReview(state, instructions)
    case "land": {
      if (!state.accepted) {
        throw new Error("refused: landing requires independent review acceptance")
      }
      await assertOwnedTaskBranch(state.context, "land the task")
      if (
        (await revParse(state.context.worktree, "HEAD")) !== state.acceptedHead ||
        !(await statusClean(state.context.worktree))
      ) {
        throw new Error("Task checkout changed after review; refusing to land unverified work")
      }
      return terminalTaskProgress(await acceptTaskReview(state))
    }
    default:
      throw new Error("refused: unknown task stage")
  }
}

function failureHistoryPacket(tstate: TaskCheckpoint): string {
  const failures = tstate.developerFailures ?? []
  if (failures.length === 0) {
    return ""
  }
  return `# Failed implementation history
The prior attempt did not pass; use every report and check below to avoid repeating failed approaches.
${failures.map((failure, index) => `## Failure ${index + 1} (${failure.stage})\nOrchestrator instructions:\n${failure.instructions}\nWorker report and diagnosis:\n${failure.report}\nHost evidence:\n${failure.evidence}`).join("\n\n")}`
}

async function advanceTaskImplementation(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  const prompt = focusedPacket(
    `${implementationBrief(state.context)}\n\n${failureHistoryPacket(state.context.tstate)}`,
    instructions,
  )
  const turn = await implementationTurn(state, prompt, instructions)
  if ("progress" in turn) {
    return turn.progress
  }
  state.stage = "gate"
  return taskProgress(state, turn.reply)
}

/**
 * One implementation turn in the task's live (or a fresh) implementation
 * session, classified like every other implementation reply.
 * @returns The reroute's progress, or the reply of a turn that claims success.
 */
async function implementationTurn(
  state: TaskDriveState,
  prompt: string,
  instructions: string,
): Promise<{ progress: TaskProgress } | { reply: string }> {
  const { context } = state
  let reply: string
  try {
    reply = await developTask(context, prompt, instructions)
  } catch (error) {
    await rethrowIfStopping(context.deps, error)
    if (isRecoverableRoleSession(error)) {
      throw error
    }
    return {
      progress: await rerouteTask(
        state,
        classifyWorkerError(error, "Implementation session failed"),
      ),
    }
  }
  const reroute =
    (await discardedPlanRecordEdits(context)) ??
    classifyWorkerReply(
      reply,
      "Implementation did not return a valid report with attempted approaches and failure diagnostics.",
    )
  if (reroute) {
    return { progress: await rerouteTask(state, reroute) }
  }
  return { reply }
}

/** Bound on the edited plan-record paths named in the evidence of a discarded edit. */
const MAX_DISCARDED_RECORD_CHARACTERS = 600

/**
 * Discard plan-record edits an implementation turn left in the task checkout.
 * Only a recorded plan amendment may change the record, so the edits can never
 * reach a gate or a review; a worker's successful report beside them is false.
 * The turn becomes a reported plan blocker instead, which reaches the task's
 * architect, or the one plan amendment, rather than a review of unauthorized code.
 * @returns The plan-blocker reroute, or undefined when the record is untouched.
 */
async function discardedPlanRecordEdits(
  context: TaskRunContext,
): Promise<WorkerReroute | undefined> {
  const { worktree, deps } = context
  const paths = await dirtyPlanRecordPaths(worktree, deps.plan.relPath)
  if (paths.length === 0) {
    return undefined
  }
  await restorePlanRecord(worktree, deps.plan.relPath)
  const listed = excerpt(paths.join(", "), MAX_DISCARDED_RECORD_CHARACTERS)
  return {
    route: "escalate",
    evidence: `Plan contract blocker: the ${implementationRole(context)} edited protected plan record(s) (${listed}); the host discarded the edits because only a recorded plan amendment may change the record. If the approved contract must change, report blocker: plan with the source-backed correction.`,
    planBlocker: true,
  }
}

/** Send a failed implementation turn to its classified escalation or retry path. */
function rerouteTask(state: TaskDriveState, reroute: WorkerReroute): Promise<TaskProgress> {
  if (reroute.route === "escalate") {
    return escalateTaskBlocker(state, "develop", reroute.evidence, reroute.planBlocker)
  }
  return retryTaskImplementation(state, "develop", reroute.evidence)
}

/** Append one failed implementation attempt, with its instructions, report and host evidence, to the task's durable history. */
function recordDeveloperFailure(
  tstate: TaskCheckpoint,
  stage: DeveloperFailure["stage"],
  evidence: string,
): void {
  const failures = tstate.developerFailures ?? []
  failures.push({
    stage,
    instructions: tstate.implementation?.instructions ?? "",
    report: tstate.implementation?.report || NO_IMPLEMENTATION_REPLY,
    evidence,
  })
  tstate.developerFailures = failures
}

/**
 * Move the task to its next implementation stage: persist the stage (and any
 * state the caller set beforehand) in the checkpoint before retiring the
 * current developer session, then announce the stage.
 */
async function enterTaskStage(
  state: TaskDriveState,
  stage: TaskDriveState["stage"],
): Promise<void> {
  const { context } = state
  state.stage = stage
  context.tstate.stage = stage
  await saveCheckpoint(context.deps.root, context.checkpoint)
  await removeDeveloper(context)
  await taskStage(context.deps, stage)
}

/**
 * Structural blockers get one editable architect owner, never another
 * developer; that architect's own plan blocker escalates to a plan amendment,
 * and any other blocker it meets spends its correction budget.
 */
async function escalateTaskBlocker(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
  planBlocker = false,
): Promise<TaskProgress> {
  const { context } = state
  const { tstate } = context
  recordDeveloperFailure(tstate, stage, evidence)
  if (implementationRole(context) === "architect") {
    if (planBlocker) {
      return amendTaskPlan(state, evidence)
    }
    return retryArchitect(state, stage, evidence)
  }
  tstate.architectTakenOver = true
  state.accepted = false
  state.acceptedHead = undefined
  await enterTaskStage(state, "architect")
  return taskProgress(
    state,
    `Architect resolution required: diagnose the blocker and implement a solution within the approved contract; do not amend requirements, waive gates, change pinned models or approve your own work.\n${failureHistoryPacket(tstate)}`,
  )
}

/**
 * Escalate an architect-owned plan blocker to one plan amendment. An applied
 * amendment returns the task to its architect under the amended contract; a
 * declined, refused or already spent escalation fails the task with its cause.
 */
async function amendTaskPlan(state: TaskDriveState, evidence: string): Promise<TaskProgress> {
  const { context } = state
  const { deps, checkpoint, task, tstate, worktree, serialized } = context
  const result = await amendPlanForTask({
    deps,
    checkpoint,
    taskId: task.id,
    taskWorktree: worktree,
    tstate,
    evidence: `${evidence}\n${failureHistoryPacket(tstate)}`,
    serialized,
  })
  if ("blocked" in result) {
    return terminalTaskProgress(
      await failTask(
        context,
        `Plan amendment not applied: ${result.blocked}; authorized stopped-run repair is required if the approved contract must change.\n${evidence}\n${failureHistoryPacket(tstate)}`,
      ),
    )
  }
  await adoptAmendedPlan(context, result.plan)
  state.accepted = false
  state.acceptedHead = undefined
  await enterTaskStage(state, "architect")
  return taskProgress(
    state,
    `The plan amendment architect amended the approved plan record and recorded it in the plan's authorization record; implement the task under the amended contract.\n${failureHistoryPacket(tstate)}`,
  )
}

/**
 * Make an amended plan this task's and every later task's contract, and bring
 * the amended record into the task branch by merging the approved revision.
 * Conflicts confined to the plan record resolve to the approved revision, since
 * the host owns that record. A conflict in any other path is real work the task
 * shares with tasks landed since it forked: the merge is abandoned and only the
 * approved record is adopted, leaving that conflict to the landing's own
 * resolution, replay and fresh gates and review.
 */
async function adoptAmendedPlan(context: TaskRunContext, plan: Plan): Promise<void> {
  const { checkpoint, worktree } = context
  const amended = plan.tasks.find((candidate) => candidate.id === context.task.id)
  if (!amended) {
    throw new Error(`refused: the amended plan no longer defines task ${context.task.id}`)
  }
  context.contract.plan = plan
  context.deps = { ...context.deps, plan }
  context.task = { ...amended, status: context.task.status }
  const { task } = context
  await restorePlanRecord(worktree, plan.relPath)
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: preserve work on task ${task.id} before the plan amendment`)
  }
  const approved = approvedPlanRef(checkpoint)
  const message = `chore: adopt amended plan record for task ${task.id}`
  const merge = await mergeBranch(worktree, approved, message)
  if (merge.code !== 0) {
    if (merge.conflicts.length === 0) {
      await git(worktree, ["merge", "--abort"]).catch(noop)
      throw new Error(
        `task ${task.id} could not adopt the amended plan revision ${shortOid(approved)}: ${merge.stderr || merge.stdout}`,
      )
    }
    if (merge.conflicts.some((path) => !inPathTree(path, plan.relPath))) {
      await gitOk(worktree, ["merge", "--abort"])
    }
    await restorePlanRecord(worktree, plan.relPath, approved)
    await commitAll(worktree, message)
  }
  await writeTaskStatus(worktree, plan, task, { status: "in_progress" })
  if (!(await statusClean(worktree))) {
    await commitAll(worktree, `chore: claim task ${task.id} under the amended plan`)
  }
}

/**
 * Append the failed implementer's diagnosis to its report.
 * @returns Whether that diagnosis names the approved plan contract as the blocker.
 */
async function collectFailureDiagnosis(
  context: TaskRunContext,
  evidence: string,
): Promise<boolean> {
  const { developerSessionId, deps, tstate } = context
  if (!(developerSessionId && tstate.implementation)) {
    return false
  }
  let planBlocker = false
  let diagnosis: string
  try {
    const reply = await promptAndExtract(
      deps.api,
      developerSessionId,
      developerFailurePacket(evidence),
      taskTurnOptions(deps),
    )
    const report = parseDeveloperReport(reply)
    planBlocker = report?.status === "FAILED" && report.blocker === "plan"
    if (report?.status === "FAILED") {
      diagnosis = reply
    } else {
      diagnosis = `Invalid failure diagnosis (expected FAILED):\n${reply}`
    }
  } catch (error) {
    await rethrowIfStopping(deps, error)
    diagnosis = `Failure diagnosis unavailable: ${errorMessage(error)}`
  }
  tstate.implementation.report += `\n\nFailure diagnosis:\n${diagnosis}`
  return planBlocker
}

/** Retire the failed worker, persist its complete diagnostics, and enforce a shared task retry budget. */
async function retryTaskImplementation(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate } = context
  if (stage !== "develop" && (await collectFailureDiagnosis(context, evidence))) {
    // A diagnosed plan blocker reaches the architect, and the architect's reaches an amendment.
    return escalateTaskBlocker(
      state,
      stage,
      `Plan contract blocker at ${stage}:\n${evidence}`,
      true,
    )
  }
  recordDeveloperFailure(tstate, stage, evidence)
  if (implementationRole(context) === "architect") {
    return retryArchitect(state, stage, evidence)
  }
  tstate.developerFailureCount = (tstate.developerFailureCount ?? 0) + 1
  tstate.architectTakenOver = developerBudgetExhausted(context)
  let decision: string
  if (tstate.architectTakenOver) {
    decision =
      "Developer retry budget exhausted; advance to let the architect implement this task itself with the entire failure history."
  } else {
    decision = `Fresh developer retry ${tstate.developerFailureCount}/${deps.config.developerRetries}; include the failure reason and a corrective direction in your next instructions.`
  }
  deps.log(`task ${context.task.id}: ${decision}`)
  let choice5: "develop" | "architect"
  if (tstate.architectTakenOver) {
    choice5 = "architect"
  } else {
    choice5 = "develop"
  }
  await enterTaskStage(state, choice5)
  return taskProgress(state, `${decision}\n${failureHistoryPacket(tstate)}`)
}

function developerBudgetExhausted(context: TaskRunContext): boolean {
  const { tstate, deps } = context
  return (tstate.developerFailureCount ?? 0) > deps.config.developerRetries
}

/**
 * Return an architect's already recorded failed attempt to the architect: an
 * assigned architect spends the shared retry budget, a takeover its correction
 * passes; only an exhausted budget fails the task.
 */
async function retryArchitect(
  state: TaskDriveState,
  stage: DeveloperFailure["stage"],
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { deps, tstate, checkpoint } = context
  state.accepted = false
  state.acceptedHead = undefined
  if (context.task.role === "architect") {
    return retryAssignedArchitect(state, evidence)
  }
  if ((tstate.architectCorrections ?? 0) < MAX_TAKEOVER_CORRECTIONS) {
    tstate.architectCorrections = (tstate.architectCorrections ?? 0) + 1
    await enterTaskStage(state, "architect")
    return taskProgress(
      state,
      `Architect takeover correction ${tstate.architectCorrections}/${MAX_TAKEOVER_CORRECTIONS} after the ${stage} failure; retain architect implementation ownership.\n${failureHistoryPacket(tstate)}`,
    )
  }
  await saveCheckpoint(deps.root, checkpoint)
  return terminalTaskProgress(
    await failTask(
      context,
      `Architect takeover failed at ${stage}:\n${evidence}\n${failureHistoryPacket(tstate)}`,
    ),
  )
}

/** Assigned architects retain bounded ownership across proof/review corrections, never spawning a developer. */
async function retryAssignedArchitect(
  state: TaskDriveState,
  evidence: string,
): Promise<TaskProgress> {
  const { context } = state
  const { tstate, deps, checkpoint } = context
  tstate.developerFailureCount = (tstate.developerFailureCount ?? 0) + 1
  if (developerBudgetExhausted(context)) {
    // Make the spent budget durable before the failure record is written.
    await saveCheckpoint(deps.root, checkpoint)
    return terminalTaskProgress(
      await failTask(
        context,
        `Assigned architect retry budget exhausted:\n${evidence}\n${failureHistoryPacket(tstate)}`,
      ),
    )
  }
  await enterTaskStage(state, "architect")
  return taskProgress(
    state,
    `Assigned architect correction ${tstate.developerFailureCount}/${deps.config.developerRetries}; retain architect implementation ownership.\n${failureHistoryPacket(tstate)}`,
  )
}

/**
 * Run every acceptance gate on the task checkout. A failure goes back to the
 * live implementation session, which keeps its context, for an in-place
 * correction within the `gate_corrections` cap, and the gates run again on
 * its next report; only without a live session or correction budget does a
 * failure spend the ordinary retry path.
 */
function advanceTaskGates(state: TaskDriveState): Promise<TaskProgress> {
  return repeatSequentially(async () => {
    const { tstate } = state.context
    // Catch a role's branch switch before any gate or review spend.
    await assertOwnedTaskBranch(state.context, "run task gates")
    const results = await runTaskGates(state.context)
    const evidence = results.map((result) => result.output).join("\n")
    if (results.every((result) => result.passed)) {
      tstate.gateFailureFingerprint = undefined
      state.stage = "review"
      return taskProgress(state, evidence)
    }
    tstate.gateAttempts += 1
    const blocker = gateBlocker(results, tstate.gateFailureFingerprint)
    tstate.gateFailureFingerprint = results.find((result) => !result.passed)?.fingerprint
    if (blocker) {
      return escalateTaskBlocker(state, "gate", blocker)
    }
    if (
      state.context.developerSessionId &&
      (tstate.gateCorrections ?? 0) < state.context.deps.config.gateCorrections
    ) {
      return correctGatesInSession(state, evidence)
    }
    return retryTaskImplementation(state, "gate", evidence)
  })
}

/**
 * Return failed gate evidence to the live implementation session and, when its
 * corrected report claims success, run the gates again.
 */
async function correctGatesInSession(
  state: TaskDriveState,
  evidence: string,
): Promise<TaskProgress | typeof REPEAT> {
  const { context } = state
  const { tstate, deps, task } = context
  tstate.gateCorrections = (tstate.gateCorrections ?? 0) + 1
  deps.log(
    `task ${task.id}: gates failed; returning them to the live ${implementationRole(context)} session (correction ${tstate.gateCorrections}/${deps.config.gateCorrections})`,
  )
  const turn = await implementationTurn(
    state,
    gateCorrectionPacket(evidence, context.worktree, deps.toolCalling),
    tstate.implementation?.instructions ?? "",
  )
  if ("progress" in turn) {
    return turn.progress
  }
  state.stage = "gate"
  return REPEAT
}

async function advanceTaskReview(
  state: TaskDriveState,
  instructions: string,
): Promise<TaskProgress> {
  let review: TaskReview
  try {
    review = await requestTaskReview(state.context, instructions)
  } catch (error) {
    await rethrowIfStopping(state.context.deps, error)
    if (!(error instanceof ReviewDeliveryError)) {
      throw error
    }
    return escalateTaskBlocker(
      state,
      "review",
      `Independent review session failed: ${errorMessage(error)}`,
    )
  }
  const { verdict, reviewedHead } = review
  if (!verdict) {
    return escalateTaskBlocker(
      state,
      "review",
      "Independent review returned no valid verdict after format correction",
    )
  }
  if (verdict.verdict === "ACCEPT") {
    state.accepted = true
    // The review's read-only guard already proved HEAD is this snapshot with a clean tree.
    state.acceptedHead = reviewedHead
    state.stage = "land"
    return taskProgress(state, JSON.stringify(verdict))
  }
  state.context.tstate.reviewAttempts += 1
  return retryTaskImplementation(state, "review", rejectionChecklist(verdict))
}

/**
 * Persist the gate stage and run commands in configured order within the
 * shared task checkout. Gates prove the tree they were given: a moved HEAD or
 * plan-record change fails closed, and any other project-file change (ignored
 * build output excepted) turns the sweep into a failed proof, so gate-produced
 * edits are never committed as the reviewed snapshot.
 */
/** Architect implementation keeps its authority; a developer is confined to its task's touches. */
function implementationPermissions(role: string, plan: Plan, task: Task): PermissionRule[] {
  if (role === "architect") {
    return implementingArchitectRules()
  }
  return developerRules(plan, task)
}

/**
 * Changes a developer made outside its task's exact touches, against the review
 * baseline plus the uncommitted checkout. The plan record, Makina's own state and
 * lockfiles are host-protected and never count. Architect takeover is exempt: an
 * architect owns the implementation it takes over.
 */
async function outOfScopeChanges(context: TaskRunContext): Promise<string[]> {
  const { deps, checkpoint, task, worktree, tstate } = context
  if (tstate.architectTakenOver) {
    return []
  }
  const { base } = await reviewBaseline(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: deps.plan.relPath,
  })
  const changed = [
    ...(await diffNameOnly(worktree, [base, "HEAD"])),
    ...(await uncommittedPaths(worktree)),
  ]
  return unclaimedChanges(
    changed,
    task.touches,
    (path) =>
      inPathTree(path, deps.plan.relPath) || inPathTree(path, MAKINA_DIR) || isLockfile(path),
  )
}

async function runTaskGates(context: TaskRunContext): Promise<GateResult[]> {
  const { config } = context.deps
  const { tstate, checkpoint, worktree } = context
  tstate.stage = "gate"
  await saveCheckpoint(context.deps.root, checkpoint)
  await taskStage(context.deps, "gate")
  await restorePlanRecord(worktree, context.deps.plan.relPath)
  const gateHead = await revParse(worktree, "HEAD")
  const before = await checkoutSnapshot(worktree)
  const planWide = new Set(
    planWideTaskChecks(context.deps.plan, context.task, config).map((gate) => gate.name),
  )
  const results = await runGates(
    acceptanceChecks(context.deps.plan, context.task, config),
    worktree,
    context.deps.log,
    {
      signal: context.deps.taskSignal,
      rejectCheckoutChanges: true,
      excuse: async (gate, failure) => {
        if (!planWide.has(gate.name)) {
          return
        }
        return await preExistingFailure(context, gate, failure)
      },
    },
  )
  // Explicit untracked and ignored listing, so neither status.showUntrackedFiles nor a
  // self-ignoring record can hide a gate-created plan-record file from this refusal.
  const recordsDirty = await planRecordsDirty(worktree, context.deps.plan.relPath)
  if (recordsDirty || (await revParse(worktree, "HEAD")) !== gateHead) {
    await restorePlanRecord(worktree, context.deps.plan.relPath)
    throw new Error("Task gate changed the approved plan record; its proof is invalid")
  }
  const outside = await outOfScopeChanges(context)
  if (outside.length > 0) {
    results.push({
      passed: false,
      output: `Changes outside this task's touches are refused: ${outside.join(", ")}. Edit only the exact files in touches (${context.task.touches.join(", ")}); a task that needs another file is under-scoped, so report it as a blocker.`,
    })
  }
  // Each executed gate already fails itself on a checkout change; this sweep-wide check only
  // catches a change no gate was charged with, so one cause never yields two failures.
  if (results.every((result) => result.passed) && (await checkoutSnapshot(worktree)) !== before) {
    results.push({ ...GATE_MUTATION_RESULT })
  }
  context.gatesOutput = `Checkout: ${worktree}\nVerified task: ${context.task.id}\n${results.map((result) => result.output).join("\n")}\nThese are every gate this task is accepted against, plan-wide gates included; a failure marked pre-existing also fails on the task's base, so it is not this task's finding.`
  await roleMilestone(
    context.deps.api,
    context.deps.invokingSessionID,
    results.map((result) => result.output).join("\n"),
    {
      task: context.task.id,
      stage: "gate",
      passed: results.every((result) => result.passed),
    },
  )
  return results
}

/** One independent task review: its verdict, if valid, and the snapshot it judged. */
interface TaskReview {
  verdict: Verdict | null
  /** Commit the reviewer judged; HEAD still equals it with a clean tree after cleanup. */
  reviewedHead: string
}

/**
 * Commit the task's review snapshot after restoring the approved plan record.
 * Each configured reviewer gets a fresh read-only session, one verdict-format retry, and cleanup.
 */
async function requestTaskReview(context: TaskRunContext, instructions = ""): Promise<TaskReview> {
  const { deps, task, worktree, checkpoint, tstate } = context
  const { config, invokingSessionID, log, plan, root } = deps
  // The host commits the review snapshot on HEAD, so HEAD must be the owned branch.
  await assertOwnedTaskBranch(context, "submit the task for review")
  await restorePlanRecord(worktree, plan.relPath)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  if (!(await statusClean(worktree))) {
    // Hook-free, so the snapshot the reviewer judges is exactly the tree the gates proved.
    await commitAll(worktree, `chore: submit task ${task.id} for review`, { withoutHooks: true })
  }
  tstate.stage = "review"
  await saveCheckpoint(root, checkpoint)
  await taskStage(deps, "review")
  const review = await taskReviewDiff(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: plan.relPath,
  })
  const { diff, head: reviewedHead } = review
  const pinned = await pinnedReviewCheckout(context, reviewedHead)
  const model = resolvedRoleModel(config, "reviewer")
  log(
    `task ${task.id}: review round ${tstate.reviewAttempts + 1} — a fresh read-only subagent on ${model} judges the diff`,
  )
  const packet = `${taskReviewPacket(context, diff, instructions)}\n\n# Host review provenance\nSnapshot: ${reviewedHead}\nAll best common ancestors: ${review.bases.join(", ")}\nComparison base: ${review.base}\nOnly this plan's independently protected records and tool lockfiles are omitted; all implementation changes, including paths outside touches, remain in the diff.`
  const reviewerSessionId = await spawnTrackedSession(deps, {
    [PARENT_ID_KEY]: invokingSessionID,
    title: `Reviewer: ${task.file}`,
    directory: worktree,
    permissions: reviewerRules(plan),
    verification: taskChecks(task, config),
    model,
  })
  // A failed save is the turn's terminal error, so the spawned reviewer is still finished.
  const turn = await settled(
    (async () => {
      tstate.reviewerSessionID = reviewerSessionId
      await saveCheckpoint(root, checkpoint)
      await assertReadOnlyReview(worktree, pinned)
      return taskReviewVerdict(context, reviewerSessionId, packet)
    })(),
  )
  try {
    // An unconfirmed finish stays terminal and still names the review turn's own failure.
    await finishAfterTurn(deps, invokingSessionID, reviewerSessionId, turn)
  } finally {
    // A read-only violation overrides every turn and cleanup outcome.
    await assertReadOnlyReview(worktree, pinned)
  }
  if (!("error" in turn)) {
    return { verdict: turn.value, reviewedHead }
  }
  reviewDeliveryFailure(turn.error)
}

/**
 * Rethrows a failed review turn unless it is a transient delivery failure, which becomes a
 * retryable ReviewDeliveryError. Cleanup and snapshot errors must remain terminal, never be
 * mistaken for a recoverable model reply.
 */
function reviewDeliveryFailure(deliveryError: unknown): never {
  if (!(deliveryError instanceof TransientError)) {
    throw deliveryError
  }
  // A vanished reviewer session is recoverable in a fresh independent session.
  if (isRecoverableRoleSession(deliveryError)) {
    throw deliveryError
  }
  throw new ReviewDeliveryError(deliveryError.message, { cause: deliveryError })
}

const READ_ONLY_REVIEW_CHANGED =
  "Read-only task reviewer changed the checkout; review and prior proofs are invalid"

/**
 * Require the task checkout to be on its owned task branch before the host
 * takes HEAD as the task's work. Landing merges what that branch holds, so a
 * role that switched branches or detached HEAD would otherwise have one tree
 * reviewed while another landed.
 */
async function assertOwnedTaskBranch(context: TaskRunContext, action: string): Promise<void> {
  await assertOwnedBranchCheckout({
    worktree: context.worktree,
    branch: context.taskBranch,
    subject: `task ${context.task.id} checkout`,
    action,
  })
}

/**
 * Capture the reviewed checkout before any reviewer session exists; it must be
 * clean on the owned task branch at the reviewed snapshot commit, or the
 * review cannot start. A branch mismatch is refused on its own, naming the
 * actual branch, because no reviewer has run yet to blame.
 */
async function pinnedReviewCheckout(
  context: TaskRunContext,
  reviewedHead: string,
): Promise<CheckoutState> {
  const { worktree, taskBranch, task } = context
  const pinned = await checkoutState(worktree)
  if (pinned.branch !== taskBranch) {
    throw new Error(
      `refused: task ${task.id} checkout ${worktree} is on ${branchLabel(pinned.branch)}, not its owned branch ${taskBranch}; refusing to review work outside the task branch`,
    )
  }
  if (pinned.head !== reviewedHead || !pinned.clean) {
    throw new Error(READ_ONLY_REVIEW_CHANGED)
  }
  return pinned
}

/**
 * Require the reviewer checkout to match its pinned state: the same HEAD,
 * branch and content snapshot, so a branch switch at the same commit or any
 * edit, staged or untracked change fails closed.
 */
async function assertReadOnlyReview(worktree: string, pinned: CheckoutState): Promise<void> {
  if (!sameCheckout(pinned, await checkoutState(worktree))) {
    throw new Error(READ_ONLY_REVIEW_CHANGED)
  }
}

function taskReviewVerdict(
  context: TaskRunContext,
  sessionId: string,
  packet: string,
): Promise<Verdict | null> {
  const { deps } = context
  return promptVerdictWithFormatRetry(deps.api, sessionId, {
    packet,
    retryPacket: verdictRetryPacket(),
    options: taskTurnOptions(deps),
    parse: parseVerdict,
    announce: (verdict) => announceTaskVerdict(context, sessionId, verdict),
  })
}

/** Report a parsed task verdict in the main chat, whether the first reply or its retry produced it. */
async function announceTaskVerdict(
  context: TaskRunContext,
  sessionId: string,
  verdict: Verdict,
): Promise<Verdict> {
  const { deps, task } = context
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Task ${task.id}: ${verdict.verdict} (${verdict.findings.length} findings).`,
    {
      [CHILD_SESSION_ID_KEY]: sessionId,
      task: task.id,
      role: "reviewer",
      verdict: verdict.verdict,
    },
  )
  return verdict
}

function taskReviewPacket(context: TaskRunContext, diff: string, instructions: string): string {
  const packet = reviewBriefPacket({
    plan: context.deps.plan,
    task: context.task,
    diff,
    instructions: context.instructions,
    root: context.worktree,
    toolCalling: context.deps.toolCalling,
  })
  const evidence =
    context.gatesOutput ||
    "No host task gate evidence is available; request approved lightweight checks and reject any unproved executable Done when."
  return focusedPacket(`${packet}\n\n# Host task gate evidence\n${evidence}`, instructions)
}

/**
 * Land an independently accepted task. A conflict replay's fresh acceptance
 * supersedes the outer accepted snapshot, so a landing restarted after a lost
 * session compares the checkout with the latest reviewed commit.
 */
async function acceptTaskReview(state: TaskDriveState): Promise<TaskOutcome> {
  const { context } = state
  const { task, statuses, deps, checkpoint, serialized, contract } = context
  await removeDeveloper(context)
  const landed = await landTask(deps, {
    checkpoint,
    task,
    serialized,
    statuses,
    contract,
    onReplayAccepted: (head) => {
      state.acceptedHead = head
    },
  })
  if (!landed) {
    return failTask(context, "landing exhausted its merge budget")
  }
  statuses.set(task.id, "done")
  return { task, ok: true, detail: landed }
}

function rejectionChecklist(verdict: Verdict): string {
  const { findings } = verdict
  return [
    "Files to commit (fix these findings):",
    ...findings.map((finding) => {
      let choice6: string
      if (finding.fix) {
        choice6 = ` — ${finding.fix}`
      } else {
        choice6 = ""
      }
      return `- ${finding.file ?? "(file n/a)"}: ${finding.title}${choice6}`
    }),
    "Files to undo (collateral edits, if any): none known",
    "",
    "Reviewer notes:",
    ...findings.map((finding) => {
      let choice7: string
      if (finding.note) {
        choice7 = `\n  ${finding.note}`
      } else {
        choice7 = ""
      }
      return `- [${finding.severity ?? DEFAULT_FINDING_SEVERITY}] ${finding.title}${choice7}`
    }),
  ].join("\n")
}

/** Landing options, plus the hook that adopts a conflict replay's freshly reviewed snapshot. */
interface TaskLandingRun extends TaskRunOptions {
  /** Receives the commit a conflict replay's independent review accepted. */
  onReplayAccepted?: (head: string) => void
}

/**
 * Merge the task branch into the plan branch, replaying conflicts into the task
 * worktree, within the persisted {@link MAX_MERGE_ATTEMPTS} budget. An exhausted
 * budget, including one spent before a resume, fails closed before any further
 * stage update, merge or conflict-resolution spend.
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
    const outcome = await attemptTaskLanding(deps, options)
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

/** Serialize plan-branch merges, then replay conflicts outside that queue into the task checkout. */
async function attemptTaskLanding(
  deps: FactoryDeps,
  options: TaskLandingRun,
): Promise<{ kind: "retry" } | { kind: "landed"; oid: string }> {
  const { checkpoint, task, serialized } = options
  const { integrationWorktree } = checkpoint
  const { worktree } = checkpoint.tasks[task.id]
  const oid = await serialized(async () => {
    const taskOid = await verifiedTaskRevision(deps, options)
    // The verified commit is merged, never the branch name, so merged_as names exactly what landed.
    const result = await mergeBranch(integrationWorktree, taskOid, `chore: land task ${task.id}`)
    if (result.code === 0) {
      return finishTaskLanding(deps, options, taskOid)
    }
    if (result.conflicts.length === 0) {
      // A merge Git started but refused to commit (a rejecting pre-merge-commit
      // or commit-msg hook) leaves MERGE_HEAD and a staged merge behind; abandon
      // it so every later landing and integration step sees a clean plan checkout.
      await git(integrationWorktree, ["merge", "--abort"]).catch(noop)
      throw new Error(`task landing failed: ${result.stderr || result.stdout}`)
    }
    await gitOk(integrationWorktree, ["merge", "--abort"])
  })
  if (oid) {
    // Cleanup runs outside the landing chain so it never delays another task's landing.
    await cleanUpLandedTask(deps, options)
    return { kind: "landed", oid }
  }
  deps.log(`task ${task.id}: plan-branch landing conflicted, replaying into the task worktree`)
  const replay = await mergeBranch(
    worktree,
    checkpoint.planBranch,
    `chore: merge plan head into ${task.id}`,
  )
  if (replay.conflicts.length > 0) {
    await resolveTaskConflict(deps, options, replay.conflicts)
    return { kind: "retry" }
  }
  if (replay.code !== 0) {
    // A merge refused before it started (dirty or untracked paths, a bad ref, a
    // failing hook) is not a conflict a worker can resolve: fail closed on Git's
    // own cause, abandoning any merge state it left so the checkout stays clean.
    await git(worktree, ["merge", "--abort"]).catch(noop)
    throw new Error(`task replay failed: ${replay.stderr || replay.stdout}`)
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
  log(`task ${task.id}: landed on ${checkpoint.planBranch} as ${shortOid(taskOid)}`)
  return taskOid
}

/**
 * Remove a landed task's checkout, branch and gate build output. Each step is
 * attempted on its own, in order, and every failure is logged, never thrown:
 * the landing record and checkpoint are already durable, so a cleanup failure
 * can only leave named leftovers, which are pruned when the plan lands. A
 * resume runs it for a landing it adopts from the crash window before the
 * landing's checkpoint save.
 */
async function cleanUpLandedTask(
  deps: FactoryDeps,
  options: Pick<TaskLandingOptions, "checkpoint" | "task">,
): Promise<void> {
  const { root, log } = deps
  const { checkpoint, task } = options
  const { branch: taskBranch, worktree } = checkpoint.tasks[task.id]
  const steps: CleanupStep[] = [
    [
      "checkout removal",
      () => serializedWorktree(() => gitOk(root, ["worktree", "remove", "--force", worktree])),
    ],
    ["branch deletion", () => gitOk(root, ["branch", "-D", taskBranch])],
    // The landed checkout is gone, so its gate build output and scratch must not outlive it.
    ["build output cleanup", () => removeBuildDirectory(worktree)],
  ]
  await runCleanupSteps(steps, (label, error) =>
    log(`task ${task.id}: landed ${label} failed: ${errorMessage(error)}`),
  )
}

/**
 * Conflict workers share failure-aware retries and architect ownership with
 * ordinary implementation. One replay context, bound to the pool's real task
 * statuses, carries the resolution through fresh gates and review.
 */
async function resolveTaskConflict(
  deps: FactoryDeps,
  options: TaskLandingRun,
  conflicts: string[],
): Promise<void> {
  const { plan } = deps
  const { checkpoint, task } = options
  const { worktree } = checkpoint.tasks[task.id]
  const context = await replayTaskContext(deps, options)
  try {
    if (!(await runConflictImplementation(context, conflicts))) {
      return
    }
  } finally {
    await removeDeveloper(context)
  }
  await restorePlanRecord(worktree, plan.relPath, checkpoint.planBranch)
  await writeTaskStatus(worktree, plan, task, { status: "in_review" })
  // commitAll's `git add -A` stages every conflicted path, which marks it resolved;
  // conflict markers were already rejected above.
  await commitAll(worktree, `chore: resolve plan-branch conflicts for ${task.id}`)
  // The merge can change instruction files under the task's touches.
  context.instructions = await collectInstructionFiles(worktree, task.touches)
  options.onReplayAccepted?.(await verifyConflictReplay(context))
}

/**
 * Run one conflict worker and classify its failure as ordinary implementation
 * does: a lost or silent session abandons the replayed merge and restarts the
 * landing on the session-recovery budget, a terminal provider failure or a
 * reported plan blocker goes straight to the architect, and only an ordinary
 * failed or invalid report or leftover markers spend a developer retry.
 * @returns True once every conflicted path is free of conflict markers.
 */
async function runConflictImplementation(
  context: TaskRunContext,
  conflicts: string[],
): Promise<boolean> {
  const { deps, worktree, tstate } = context
  const packet = `${resolveConflictPacket(conflicts, worktree)}\n\n${implementationBrief(context)}\n\n${failureHistoryPacket(tstate)}`
  let reply: string
  try {
    reply = await developTask(
      context,
      packet,
      `Resolve conflicts in ${conflicts.join(", ")}`,
      " — conflict resolution",
    )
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
    return true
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
 * classified path: a structural blocker gets one architect owner without
 * spending a developer retry, an ordinary failure spends one.
 * @returns False, since the conflict stays unresolved; a terminal task failure throws.
 */
async function rerouteConflict(context: TaskRunContext, reroute: WorkerReroute): Promise<false> {
  await abortConflictMerge(context.worktree)
  throwIfTerminal(await rerouteTask({ context, stage: "develop", accepted: false }, reroute))
  return false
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
    deps,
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
async function verifyConflictReplay(context: TaskRunContext): Promise<string> {
  const state: TaskDriveState = { context, stage: "gate", accepted: false }
  try {
    await verifyReplayRounds(state)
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
async function verifyReplayRounds(state: TaskDriveState): Promise<void> {
  if (state.stage === "land") {
    return
  }
  const progress = await advanceTaskWithSessionRecovery(
    state,
    "Verify and repair the merged task without repeating failed approaches.",
  )
  throwIfTerminal(progress)
  return verifyReplayRounds(state)
}

export type { WorkerReroute }
export {
  classifyWorkerError,
  classifyWorkerReply,
  cleanUpLandedTask,
  failureSummary,
  MAX_TAKEOVER_CORRECTIONS,
  runTask,
}
