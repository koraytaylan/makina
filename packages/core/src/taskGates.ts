/** Task gate stage: the acceptance gate sweep, touch confinement and in-session gate corrections. */
import { cardGateRows } from "./cardGateAgents.ts"
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import { countOf } from "./countText.ts"
import { errorMessage } from "./errorMessage.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { failureFingerprint } from "./gateFingerprint.ts"
import { type AppliedFix, type FixedSweep, runGatesApplyingFixes } from "./gateFix.ts"
import {
  type GateProgress,
  type GateResult,
  type GateRunOptions,
  gateBlocker,
} from "./gateResult.ts"
import { gitOk, LITERAL_PATHSPECS } from "./git.ts"
import { isLockfile } from "./gitMerge.ts"
import { revParse } from "./gitRepository.ts"
import { diffNameOnly, MAKINA_DIR, uncommittedPaths } from "./gitStatus.ts"
import { hostConfigurationChanged, taskScopeRefusal } from "./hostConfigurationChanges.ts"
import { planRecordsDirty } from "./integrationEdits.ts"
import { acceptanceChecks, planScopedChecks } from "./planChecks.ts"
import { inPathTree } from "./planPaths.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { recordedPlanTierProofs } from "./planTierProofs.ts"
import { gateCorrectionPacket } from "./prompts.ts"
import { reviewBaseline } from "./reviewDiff.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskProgress } from "./taskDriveTypes.ts"
import { implementationTurn } from "./taskImplementation.ts"
import { escalateTaskBlocker, retryTaskImplementation } from "./taskRetry.ts"
import {
  assertOwnedTaskBranch,
  type TaskDriveState,
  taskProgress,
  taskStage,
} from "./taskRunState.ts"
import { reportTaskStage, runCardAgentSink } from "./taskStages.ts"
import { implementationRole } from "./taskWorker.ts"
import { unclaimedChanges } from "./touchClaims.ts"
import type { Gate } from "./types.ts"

/**
 * Failed proof recorded when a passing task gate sweep still left project-file
 * changes behind that no individual gate's own checkout guard reported.
 */
const GATE_MUTATION_OUTPUT =
  "Task gates changed project files in the checkout; gates must not modify the code they prove, so this proof is invalid. Keep formatters and generators out of task gates: declare one as its check's fix, or commit its output as implementation work."

const GATE_MUTATION_RESULT: GateResult = {
  passed: false,
  output: GATE_MUTATION_OUTPUT,
  fingerprint: failureFingerprint(GATE_MUTATION_OUTPUT),
}

/**
 * Run every acceptance gate on the task checkout. A failure goes back to the live implementation
 * session, which keeps its context, for an in-place correction within the `gate_corrections` cap, and
 * the gates run again on its next report; only without a live session or correction budget does a
 * failure spend the ordinary retry path. A later sweep repeats a failure only once that failure was
 * handed on: one whose correction a stop or a lost session ended is never a repeat.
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
    const { deps, developerSessionId } = state.context
    const fingerprint = results.find((result) => !result.passed)?.fingerprint
    const blocker = gateBlocker(results, tstate.gateFailureFingerprint)
    const correctionsLeft = deps.config.gateCorrections - (tstate.gateCorrections ?? 0)
    if (!blocker && developerSessionId && correctionsLeft > 0) {
      return correctGatesInSession(state, evidence, fingerprint)
    }
    const beforeTransition = (): void => {
      tstate.gateFailureFingerprint = fingerprint
    }
    if (blocker) {
      return await escalateTaskBlocker(state, "gate", blocker, { beforeTransition })
    }
    return await retryTaskImplementation(state, "gate", evidence, { beforeTransition })
  })
}

/**
 * Return failed gate evidence to the live implementation session and, when its corrected report claims
 * success, run the gates again. The correction is a turn of the implementation stage: a session lost
 * in it restarts that stage in a fresh session, as a resume after a stop does. The correction is
 * counted, and the failure's `fingerprint` recorded as handed on, once its turn is judged and before
 * anything that judgement leads to, never for a stop or a lost session in the turn.
 */
async function correctGatesInSession(
  state: TaskDriveState,
  evidence: string,
  fingerprint: string | undefined,
): Promise<TaskProgress | typeof REPEAT> {
  const { context } = state
  const { tstate, deps, task, worktree } = context
  const role = implementationRole(context)
  const correction = `${(tstate.gateCorrections ?? 0) + 1}/${deps.config.gateCorrections}`
  deps.log(
    `task ${task.id}: gates failed; returning them to the live ${role} session (correction ${correction})`,
  )
  state.stage = (role === "architect" && "architect") || "develop"
  const packet = gateCorrectionPacket(evidence, worktree, deps.toolCalling, role === "architect")
  const turn = await implementationTurn(state, packet, {
    note: `gate correction ${correction}`,
    judged: () => {
      tstate.gateCorrections = (tstate.gateCorrections ?? 0) + 1
      tstate.gateFailureFingerprint = fingerprint
    },
  })
  if ("progress" in turn) {
    return turn.progress
  }
  state.stage = "gate"
  return REPEAT
}

/**
 * Changes a role made outside its task's scope, against the review baseline plus the uncommitted
 * checkout: host configuration, whoever made it and whatever the touches claim, and a developer's
 * changes outside its task's exact touches. The plan record, Makina's own state and lockfiles are
 * host-protected and never count. Architect takeover is exempt from the touches only: an architect
 * owns the implementation it takes over, but never host configuration. A fix has no such exemption.
 */
async function outOfScopeChanges(context: TaskRunContext, forFix = false): Promise<string[]> {
  const { deps, checkpoint, task, worktree, tstate } = context
  const { base } = await reviewBaseline(worktree, {
    planBranch: checkpoint.planBranch,
    planPath: deps.plan.relPath,
  })
  const configuration = await hostConfigurationChanged(worktree, base)
  if (tstate.architectTakenOver && !forFix) {
    return configuration
  }
  const changed = [
    ...(await diffNameOnly(worktree, [base, "HEAD"])),
    ...(await uncommittedPaths(worktree)),
  ]
  const unclaimed = unclaimedChanges(
    changed,
    task.touches,
    (path) =>
      inPathTree(path, deps.plan.relPath) || inPathTree(path, MAKINA_DIR) || isLockfile(path),
  )
  return [...new Set([...configuration, ...unclaimed])]
}

/**
 * Refuse fixes that changed files outside the task's touches, undoing exactly those changes: a
 * role may not edit there, so it could neither keep nor remove them, and a change no role owns
 * must not ride into review. The paths were unchanged before the fix, so they return to HEAD.
 * @returns The refusal naming the fixes and paths, or undefined when the fixes stayed in scope.
 */
async function undoFixOutsideTouches(
  context: TaskRunContext,
  fix: AppliedFix,
  outsideBefore: readonly string[],
): Promise<string | undefined> {
  const { worktree } = context
  const known = new Set(outsideBefore)
  const outside = (await outOfScopeChanges(context, true)).filter((path) => !known.has(path))
  if (outside.length === 0) {
    return undefined
  }
  const paths = ["--", ...outside]
  await gitOk(worktree, [LITERAL_PATHSPECS, "reset", "-q", "HEAD", ...paths])
  const tracked = await gitOk(worktree, [LITERAL_PATHSPECS, "ls-files", "-z", ...paths])
  if (tracked !== "") {
    const restore = ["restore", "--source=HEAD", "--staged", "--worktree", "--"]
    await gitOk(worktree, [LITERAL_PATHSPECS, ...restore, ...tracked.split("\0").filter(Boolean)])
  }
  await gitOk(worktree, [LITERAL_PATHSPECS, "clean", "-f", "-q", ...paths])
  const remaining = (await outOfScopeChanges(context, true)).filter((path) => !known.has(path))
  if (remaining.length > 0) {
    throw new Error(
      `The fix for gate '${fix.gate}' left changes the host could not undo: ${remaining.join(", ")}`,
    )
  }
  const names = `'${fix.gate}' (${fix.command})`
  return `The approved fix of gate ${names} changed files outside this task's touches (${outside.join(", ")}), and the host undid those changes. A fix must rewrite only what its gate checks.`
}

/**
 * Run a task's gate sweep with each gate also shown as an agent row of the task's card: `sweep` is
 * given the observers that feed the rows and the card's notes, which only watch it. A sweep that
 * ends with a gate still queued or running ends that row too.
 */
async function withGateRows(
  context: TaskRunContext,
  sweep: (
    observers: Pick<GateRunOptions, "onProgress" | "onResult" | "onRunning">,
  ) => Promise<FixedSweep>,
): Promise<FixedSweep> {
  const rows = cardGateRows(runCardAgentSink(context.deps))
  try {
    return await sweep({
      onProgress: (progress) => {
        rows?.progress(progress)
        return taskGateProgress(context, progress)
      },
      onResult: rows?.result,
      onRunning: rows?.running,
    })
  } finally {
    rows?.settle(context.deps.taskSignal)
  }
}

/**
 * Persist the gate stage and run commands in configured order within the
 * shared task checkout. Gates prove the tree they were given: a moved HEAD or
 * plan-record change fails closed, and any other project-file change (ignored
 * build output excepted) turns the sweep into a failed proof, so gate-produced
 * edits are never committed as the reviewed snapshot. A failed gate's approved
 * fix is the one exception: the host applies it and the sweep starts again, so
 * its edits are judged by every gate and by the review like the task's own.
 */
/** Build a failed gate result for out-of-scope edits, with a stable fingerprint for repeat detection. */
function scopeRefusalResult(context: TaskRunContext, outside: readonly string[]): GateResult {
  const output = taskScopeRefusal(context.worktree, outside, context.task.touches)
  return { passed: false, output, fingerprint: failureFingerprint(output) }
}

/** Record gate output and milestone for a task gate sweep. */
async function recordTaskGateSweep(
  context: TaskRunContext,
  gates: readonly Gate[],
  results: readonly GateResult[],
  planEvidence: string,
): Promise<void> {
  context.gatesOutput = `Checkout: ${context.worktree}\nVerified task: ${context.task.id}\n${results.map((result) => result.output).join("\n")}\nThese are the gates this task is accepted against: its own task checks and the configured task-scoped gates. ${planTierNote(context)}${planEvidence}`
  await roleMilestone(
    context.deps.api,
    context.deps.invokingSessionID,
    gateSweepSummary(context.task.id, gates, results),
    { task: context.task.id, stage: "gate", passed: results.every((result) => result.passed) },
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
  const gates = acceptanceChecks(context.task, config)
  let outsideBefore = await outOfScopeChanges(context)
  if (outsideBefore.length > 0) {
    const results = [scopeRefusalResult(context, outsideBefore)]
    await recordTaskGateSweep(context, gates, results, "")
    return results
  }
  let before = ""
  let afterSnapshot: string | undefined
  const { results } = await withGateRows(context, (observers) =>
    runGatesApplyingFixes(gates, worktree, context.deps.log, {
      signal: context.deps.taskSignal,
      readOnlyObservers: true,
      rejectCheckoutChanges: true,
      onFinalSnapshot: (snapshot) => {
        afterSnapshot = snapshot
      },
      ...observers,
      beforePass: async () => {
        before = await checkoutSnapshot(worktree, context.deps.taskSignal)
        afterSnapshot = undefined
        return before
      },
      beforeFixes: async () => {
        outsideBefore = await outOfScopeChanges(context, true)
      },
      checkFix: (fix) => undoFixOutsideTouches(context, fix, outsideBefore),
    }),
  )
  const planEvidence = await settleTaskGateResults(context, results, {
    gateHead,
    before,
    afterSnapshot,
  })
  await recordTaskGateSweep(context, gates, results, planEvidence)
  return results
}

async function settleTaskGateResults(
  context: TaskRunContext,
  results: GateResult[],
  snapshots: { gateHead: string; before: string; afterSnapshot?: string },
): Promise<string> {
  const { worktree } = context
  // Explicit untracked and ignored listing, so neither status.showUntrackedFiles nor a
  // self-ignoring record can hide a gate-created plan-record file from this refusal.
  const recordsDirty = await planRecordsDirty(worktree, context.deps.plan.relPath)
  if (recordsDirty || (await revParse(worktree, "HEAD")) !== snapshots.gateHead) {
    await restorePlanRecord(worktree, context.deps.plan.relPath)
    throw new Error("Task gate changed the approved plan record; its proof is invalid")
  }
  const outside = await outOfScopeChanges(context)
  if (outside.length > 0) {
    results.push(scopeRefusalResult(context, outside))
  }
  // Each executed gate already fails itself on a checkout change; this sweep-wide check only
  // catches a change no gate was charged with, so one cause never yields two failures.
  if (!results.every((result) => result.passed)) {
    return ""
  }
  const finalSnapshot =
    snapshots.afterSnapshot ?? (await checkoutSnapshot(worktree, context.deps.taskSignal))
  if (finalSnapshot !== snapshots.before) {
    results.push({ ...GATE_MUTATION_RESULT })
    return ""
  }
  return await planTierEvidence(context, finalSnapshot)
}

/**
 * One line for the invoking conversation on a task's gate sweep: how many gates passed, or which
 * failed. The gates' output stays with the role that must act on it and in the review evidence;
 * the conversation's model gains nothing from reading it.
 */
function gateSweepSummary(
  task: string,
  gates: readonly Gate[],
  results: readonly GateResult[],
): string {
  const failed = results.flatMap((result, index) => {
    if (result.passed) {
      return []
    }
    return [gates[index]?.name ?? "host check"]
  })
  if (failed.length === 0) {
    return `Task ${task}: ${countOf(results.length, "gate")} passed.`
  }
  return `Task ${task}: ${countOf(failed.length, "gate")} failed: ${failed.join(", ")}.`
}

/**
 * Tells the reviewer which gates the plan tier owns. A packet may still name
 * one as a step of its own; the host runs it on the combined plan tree before
 * the plan lands, so its having no result for this task is no defect of it.
 */
function planTierNote({ deps }: TaskRunContext): string {
  const names = planScopedChecks(deps.plan, deps.config).map((gate) => `'${gate.name}'`)
  const named = (names.length > 0 && ` (${names.join(", ")})`) || ""
  return `The plan's repo-wide gates${named} judge the combined plan tree at the plan tier, not this worktree: a packet step that names one of them is met by that run before the plan lands, and its having no result here is never a finding against this task.`
}

/**
 * The repo-wide gates a role already proved on this exact checkout through
 * verify, reported beside the task gates so a review that needs them reads the
 * host's recorded result instead of asking for a run it cannot request.
 */
async function planTierEvidence(
  context: TaskRunContext,
  precomputedSnapshot?: string,
): Promise<string> {
  const { deps, task, worktree } = context
  const proofs = await recordedPlanTierProofs(
    { plan: deps.plan, task, config: deps.config },
    worktree,
    deps.taskSignal,
    precomputedSnapshot,
  )
  if (proofs.length === 0) {
    return ""
  }
  return `\nRepo-wide gates a role already proved on this exact checkout through verify (the host's recorded result for identical content, not a request):\n${proofs.map((proof) => proof.output).join("\n")}`
}

/**
 * Show one event of a task's gate sweep: its card note, and a chat milestone for every new command.
 * A gate's start keeps the milestone the chat has always had; a setup, fix or queued command names
 * its exact text; an output line only refreshes the card.
 */
async function taskGateProgress(context: TaskRunContext, progress: GateProgress): Promise<void> {
  try {
    await showTaskGateStep(context, progress)
  } catch (error) {
    // A failed report is a diagnostic: the gate sweep it describes keeps running.
    context.deps.log(`task ${context.task.id}: gate progress report failed: ${errorMessage(error)}`)
  }
}

/** The card note and chat milestone of one gate step; see {@link taskGateProgress}. */
async function showTaskGateStep(context: TaskRunContext, progress: GateProgress): Promise<void> {
  const { deps, task } = context
  const step = `${progress.step}: ${progress.command}`
  if (progress.kind === "output") {
    reportTaskStage(deps, task.id, "gate", {
      note: `${step} · ${progress.output ?? ""}`,
      logKind: "output",
    })
    return
  }
  if (progress.kind === "wait") {
    const reason = progress.output ?? "waiting to run"
    reportTaskStage(deps, task.id, "gate", {
      note: `queued, ${step} · ${reason}`,
      logKind: "queued",
    })
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Task ${task.id} queued ${step} (${reason}).`,
      { task: task.id, stage: "gate" },
    )
    return
  }
  if (progress.phase === "gate") {
    reportTaskStage(deps, task.id, "gate", { note: step })
    await roleMilestone(
      deps.api,
      deps.invokingSessionID,
      `Task ${task.id} gate ${progress.index}/${progress.total}: ${progress.gate.name}.`,
      { stage: "gate" },
    )
    return
  }
  reportTaskStage(deps, task.id, "gate", { note: step })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Task ${task.id} ${progress.phase} ${step}.`,
    {
      task: task.id,
      stage: "gate",
    },
  )
}

export { advanceTaskGates }
