/**
 * A repair on the Now view: the operation it starts when its command is accepted, how a person's stop
 * reaches it, and the outcome it leaves when it ends without what it was asked.
 */
import { runIsStoppable } from "./checkpointLock.ts"
import { stopRequested } from "./checkpointStop.ts"
import { draftRepairScope } from "./draftRepair.ts"
import { errorMessage } from "./errorMessage.ts"
import { BRANCH_REF_PREFIX, revParse } from "./gitRepository.ts"
import { journalFailure } from "./journal.ts"
import { startOperation } from "./operation.ts"
import type { OperationOutcome } from "./operationCards.ts"
import { commandArgument, repairCommandPrefixPattern } from "./patterns.ts"
import { PlanningBatchHeldError } from "./planningHold.ts"
import { listPlanningRecords } from "./planningRecords.ts"
import type { RepairRun } from "./repairRun.ts"
import { repairRequiredTargets, repairSelector } from "./repairTargets.ts"
import type { TaskDriveResult } from "./taskDriveTypes.ts"

/** Why a repair a person stopped from its own card ends. */
const STOPPED_REASON = "stopped by a person"
const INTERRUPTED_CAUSE = "It was interrupted before it finished."

/** What a repair was asked to do, as its command was given it. */
function repairRequest(run: RepairRun): string {
  return commandArgument(run.prompt.text, repairCommandPrefixPattern).trim()
}

/** The plans and planning batch admission settled, on the repair's card. */
function nameRepairSubjects(run: RepairRun): void {
  const plans = run.targets ?? []
  const batch = run.draft?.plans.map((brief) => brief.slug) ?? []
  let title: string | undefined
  if (batch.length > 0) {
    title = batch.join(", ")
  } else if (plans.length > 0) {
    title = plans.join(", ")
  }
  run.operation?.about({ plans, branch: run.draft?.branch, title })
}

/**
 * Name what the request asks to repair as soon as it can be read, so the block of those plans or of
 * that batch is the repair's from the start, not only once admission settled its targets. A request
 * admission will refuse, or one whose plans have a live run, names nothing here.
 */
async function nameRequestedSubjects(run: RepairRun, request: string): Promise<void> {
  try {
    const draft = await draftRepairScope(run.root, repairSelector(request))
    if (draft !== undefined) {
      run.operation?.about({ plans: draft.targets, branch: draft.record.branch })
      return
    }
    const plans = await repairRequiredTargets(run.root, request)
    const live = await Promise.all(plans.map((slug) => runIsStoppable(run.root, slug)))
    if (!live.includes(true)) {
      run.operation?.about({ plans })
    }
  } catch (error) {
    // Admission reads the same scope again and refuses the repair with this cause.
    journalFailure("repair subjects", error)
  }
}

/**
 * Put `run` on the Now view. A repair a person started can be stopped there and keeps its outcome; an
 * automatic one is its run's, which stops it and reports how it ended.
 */
async function startRepairOperation(run: RepairRun): Promise<void> {
  if (run.operation !== undefined) {
    return
  }
  const request = repairRequest(run)
  const own = run.scope === undefined
  let title = request
  if (!own) {
    title = run.scope?.join(", ") ?? request
  }
  const operation = await startOperation(run.root, {
    name: "Repair",
    running: "Repairing",
    title: title || "the failed run",
    note: "The repair was accepted.",
    repair: true,
    keeps: own,
    stoppable: own,
    ...(own && { request }),
    plans: run.scope,
  })
  run.operation = operation
  operation.stopped.addEventListener("abort", () => run.whenStopped?.(STOPPED_REASON), {
    once: true,
  })
  if (own) {
    await nameRequestedSubjects(run, request)
  }
}

/** Whether a person asked to stop `run`: its own stop, or one of a plan it repairs. */
async function personStopped(run: RepairRun): Promise<boolean> {
  if (run.stoppedByPerson || (await run.operation?.checkStop())) {
    return true
  }
  let plans: readonly string[] = []
  if (run.draft === undefined) {
    plans = run.targets ?? []
  }
  const asked = await Promise.all(plans.map((slug) => stopRequested(run.root, slug)))
  return asked.includes(true)
}

/** Whether approving the batch `run` repaired would be refused: its branch moved past its review. */
async function batchUnapprovable(run: RepairRun): Promise<boolean> {
  const branch = run.draft?.branch
  if (branch === undefined) {
    return false
  }
  try {
    const record = (await listPlanningRecords(run.root)).find((entry) => entry.branch === branch)
    return record?.readyOid !== (await revParse(run.root, `${BRANCH_REF_PREFIX}${branch}`))
  } catch {
    return true
  }
}

/** The outcome `run` leaves, with the command that starts it again. */
async function keptOutcome(run: RepairRun, outcome: OperationOutcome): Promise<OperationOutcome> {
  const request = repairRequest(run)
  return {
    ...outcome,
    ...(request !== "" &&
      outcome.state !== "answers" && {
        retry: { kind: "repair", label: "repair again", target: request },
      }),
    approvalRefused: await batchUnapprovable(run),
  }
}

/**
 * What a repair that ended on `error` leaves: nothing after a person's stop, or when another holder
 * of its batch refused it; interrupted when it was aborted; else the failure.
 */
async function failedRepairOutcome(
  run: RepairRun,
  error: unknown,
  aborted: boolean,
): Promise<OperationOutcome | undefined> {
  if (error instanceof PlanningBatchHeldError || (await personStopped(run))) {
    return undefined
  }
  if (aborted) {
    return keptOutcome(run, { state: "interrupted", cause: INTERRUPTED_CAUSE })
  }
  return keptOutcome(run, { state: "failed", cause: errorMessage(error) })
}

/** What a driven repair that did not close leaves: its questions, its failure or the reviewer's rejection. */
async function unclosedRepairOutcome(
  run: RepairRun,
  { outcome }: TaskDriveResult,
): Promise<OperationOutcome | undefined> {
  if (await personStopped(run)) {
    return undefined
  }
  if (outcome.questions !== undefined && outcome.questions.length > 0) {
    return keptOutcome(run, {
      state: "answers",
      cause: outcome.detail,
      questions: outcome.questions,
    })
  }
  let state: "failed" | "rejected" = "rejected"
  if (run.driver?.endedOn !== undefined) {
    state = "failed"
  }
  return keptOutcome(run, { state, cause: outcome.detail })
}

/**
 * The card of the host's own repair of `slug`'s run: it adds the blocker and the roles at work to the
 * block the plan shows while it is repaired, and goes when the repair does.
 */
function startAutomaticRepairOperation(root: string, slug: string, cause: string) {
  return startOperation(root, {
    name: "Automatic repair",
    running: "Repairing by itself",
    title: slug,
    note: "The repair was accepted.",
    repair: true,
    augments: true,
    keeps: false,
    stoppable: false,
    plans: [slug],
    cause,
  })
}

/** What a repair the host unloaded leaves. */
function interruptedRepairOutcome(run: RepairRun): Promise<OperationOutcome> {
  return keptOutcome(run, { state: "interrupted", cause: INTERRUPTED_CAUSE })
}

export {
  failedRepairOutcome,
  interruptedRepairOutcome,
  nameRepairSubjects,
  startAutomaticRepairOperation,
  startRepairOperation,
  unclosedRepairOutcome,
}
