/**
 * How a repair run ends: cancelled, stopped by a person, refused at admission, failed, left unclosed
 * or closed. Each end releases the run's workers and plans and says on the Now view what it left.
 */

import { aggregateFailures } from "./dispose.ts"
import { errorMessage } from "./errorMessage.ts"
import { journalFailure } from "./journal.ts"
import { ignoreRejection } from "./noop.ts"
import type { RepairHostDeps } from "./repairBinding.ts"
import { reportRepairTerminal } from "./repairCard.ts"
import { RepairNeedsAnswersError } from "./repairNeedsAnswersError.ts"
import { failedRepairOutcome, unclosedRepairOutcome } from "./repairOperation.ts"
import { NEEDS_ANSWERS_PHASE, outcomePhase, recordOutcome, withNote } from "./repairRecord.ts"
import type { RepairRun } from "./repairRun.ts"
import { forEachSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskDriveResult } from "./taskDriveTypes.ts"

/** The runs pending by conversation, and what reaches the host that runs them. */
interface RepairSlots {
  readonly runs: Map<string, RepairRun>
  readonly deps: RepairHostDeps
}

/** One pending run and the conversation it belongs to. */
interface RepairSlot {
  readonly slots: RepairSlots
  readonly parentId: string
  readonly run: RepairRun
}

/**
 * Abort one run, finish all its worker sessions (retaining transcripts) and release its hold on
 * the plans, in that order. Only that run's own map entry is released, and always, so a cleanup
 * failure never blocks the conversation from a later repair, and cleaning up a superseded run
 * never discards its replacement.
 * @throws {Error} The failure when one step failed, or an AggregateError of both, after every step ran.
 */
async function cancelRepairRun(
  { slots, parentId, run }: RepairSlot,
  detail = "repair stopped",
): Promise<void> {
  run.cancellation.abort()
  reportRepairTerminal(slots.deps, run, "stopped", detail)
  const failures: unknown[] = []
  await forEachSequentially(
    [() => run.driver?.dispose(), () => run.hold?.release()],
    async (step) => {
      try {
        await step()
      } catch (error) {
        failures.push(error)
      }
    },
  )
  if (slots.runs.get(parentId) === run) {
    slots.runs.delete(parentId)
  }
  if (failures.length === 1) {
    throw failures[0]
  }
  const failure = aggregateFailures(failures, "repair cleanup failed")
  if (failure) {
    throw failure
  }
}

/**
 * Clean up a run after a primary failure; the failure stays the reported outcome
 * and any cleanup failure is appended to it rather than replacing it.
 */
async function cleanupFailure(slot: RepairSlot, error: unknown): Promise<unknown> {
  try {
    await cancelRepairRun(slot)
    return error
  } catch (cleanup) {
    return new AggregateError(
      [error, cleanup],
      `${errorMessage(error)}\nRepair session cleanup also failed: ${errorMessage(cleanup)}`,
      { cause: error },
    )
  }
}

/** Say in the conversation something of a stopped repair, which may be awaiting nothing. */
function sayStopped({ slots, parentId }: RepairSlot, text: string): Promise<unknown> {
  return roleMilestone(slots.deps.api, parentId, text, { stage: "repair" })
}

/**
 * What a person's stop of a run does: abort it for that reason, then cancel it as any other stop
 * does, so a repair no conversation is awaiting is finished and releases its plans too, and tell
 * the conversation.
 */
function personStopOf(slot: RepairSlot): (reason: string) => void {
  const { run } = slot
  return (reason) => {
    run.stoppedByPerson = true
    run.operation?.doing({ state: "stopping" })
    run.cancellation.abort(new Error(reason))
    ignoreRejection(sayStopped(slot, `Repair stopped: ${reason}.`))
    cancelRepairRun(slot, `repair stopped: ${reason}`)
      .catch((error: unknown) => {
        const cause = errorMessage(error)
        ignoreRejection(sayStopped(slot, `Repair session cleanup could not be confirmed: ${cause}`))
      })
      .then(async () => {
        // A repair being admitted or driven is still unwinding, and ends its operation itself.
        if (!(run.admitting || run.busy)) {
          await run.operation?.settle()
        }
      })
      .catch((error: unknown) => journalFailure("repair operation", error))
  }
}

/**
 * Run the admission of a run, whose failure fails the repair. The admission owns the end of the
 * repair's operation while it runs: a stop that arrives meanwhile settles it here.
 * @throws {Error} The admission's own failure, with any cleanup failure appended.
 */
async function admittingRepair<Result>(
  slot: RepairSlot,
  admit: () => Promise<Result>,
): Promise<Result> {
  const { run } = slot
  run.admitting = true
  let result: Result
  try {
    result = await admit()
  } catch (error) {
    const { aborted } = run.cancellation.signal
    if (!aborted) {
      reportRepairTerminal(slot.slots.deps, run, "failed", errorMessage(error))
    }
    const outcome = await failedRepairOutcome(run, error, aborted)
    const failure = await cleanupFailure(slot, error)
    await run.operation?.settle(outcome)
    throw failure
  }
  run.admitting = false
  if (run.cancellation.signal.aborted) {
    await run.operation?.settle()
  }
  return result
}

/** What a drive that threw ends in: its cause recorded, the run cancelled and the outcome shown. */
async function failedDrive(
  slot: RepairSlot,
  caught: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const { run } = slot
  const recorded = await recordOutcome(run.root, {
    request: run.prompt.text,
    targets: run.targets,
    phase: "error",
    detail: errorMessage(caught),
  })
  const aborted = signal.aborted || run.cancellation.signal.aborted
  const outcome = await failedRepairOutcome(run, caught, aborted)
  const failure = await cleanupFailure(slot, withNote(caught, recorded))
  await run.operation?.settle(outcome)
  return failure
}

/** The failure of a drive that did not close: rejected, or asking the person something. */
async function unclosedDrive(
  slot: RepairSlot,
  result: TaskDriveResult,
  message: string,
): Promise<unknown> {
  const { run } = slot
  const cause = run.driver?.endedOn
  let terminalError = new Error(message, { cause })
  if (result.outcome.questions && result.outcome.questions.length > 0) {
    terminalError = new RepairNeedsAnswersError(message, result.outcome.questions, { cause })
  }
  const outcome = await unclosedRepairOutcome(run, result)
  const failure = await cleanupFailure(slot, terminalError)
  await run.operation?.settle(outcome)
  return failure
}

/**
 * Record what a drive that ended says and release the run.
 * @returns The verified outcome's text.
 * @throws {Error} When the repair did not close.
 */
async function endedDrive(slot: RepairSlot, result: TaskDriveResult): Promise<string> {
  const { run } = slot
  let phase = outcomePhase(result.outcome.ok)
  if (result.outcome.questions) {
    phase = NEEDS_ANSWERS_PHASE
  }
  const recorded = await recordOutcome(run.root, {
    request: run.prompt.text,
    targets: run.targets,
    phase,
    detail: result.outcome.detail,
  })
  const text = `${result.outcome.detail}${recorded}`
  if (!result.outcome.ok) {
    throw await unclosedDrive(slot, result, text)
  }
  // Cleanup failure cannot retract a host-verified repair, but it is reported, never swallowed.
  try {
    await cancelRepairRun(slot)
  } catch (cleanup) {
    return `${text}\nRepair session cleanup could not be confirmed: ${errorMessage(cleanup)}`
  } finally {
    await run.operation?.settle()
  }
  return text
}

export type { RepairSlot, RepairSlots }
export { admittingRepair, cancelRepairRun, endedDrive, failedDrive, personStopOf }
