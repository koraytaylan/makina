/** Task gate stage: the acceptance gate sweep, touch confinement and in-session gate corrections. */
import { preExistingFailure } from "./baselineGates.ts"
import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { TaskRunContext } from "./factoryTypes.ts"
import { failureFingerprint } from "./gateFingerprint.ts"
import { type GateResult, gateBlocker } from "./gateResult.ts"
import { runGates } from "./gates.ts"
import { isLockfile } from "./gitMerge.ts"
import { revParse } from "./gitRepository.ts"
import { diffNameOnly, MAKINA_DIR, uncommittedPaths } from "./gitStatus.ts"
import { planRecordsDirty } from "./integrationEdits.ts"
import { acceptanceChecks, planWideTaskChecks } from "./planChecks.ts"
import { inPathTree } from "./planPaths.ts"
import { restorePlanRecord } from "./planRecord.ts"
import { gateCorrectionPacket } from "./prompts.ts"
import { reviewBaseline } from "./reviewDiff.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { implementationTurn } from "./taskImplementation.ts"
import type { TaskProgress } from "./taskOrchestratorTypes.ts"
import { escalateTaskBlocker, retryTaskImplementation } from "./taskRetry.ts"
import {
  assertOwnedTaskBranch,
  type TaskDriveState,
  taskProgress,
  taskStage,
} from "./taskRunState.ts"
import { implementationRole } from "./taskWorker.ts"
import { unclaimedChanges } from "./touchClaims.ts"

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
    gateCorrectionPacket(
      evidence,
      context.worktree,
      deps.toolCalling,
      implementationRole(context) === "architect",
    ),
    tstate.implementation?.instructions ?? "",
    `gate correction ${tstate.gateCorrections}/${deps.config.gateCorrections}`,
  )
  if ("progress" in turn) {
    return turn.progress
  }
  state.stage = "gate"
  return REPEAT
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

/**
 * Persist the gate stage and run commands in configured order within the
 * shared task checkout. Gates prove the tree they were given: a moved HEAD or
 * plan-record change fails closed, and any other project-file change (ignored
 * build output excepted) turns the sweep into a failed proof, so gate-produced
 * edits are never committed as the reviewed snapshot.
 */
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

export { advanceTaskGates }
