/** Whether a saved run is resumable, how a refused resume keeps its marker, and the labels of a failed resume. */
import {
  readAutoResumeMarker,
  SELF_REPAIR_REASON,
  UNLOAD_REASON,
  writeAutoResumeMarker,
} from "./backgroundRun.ts"
import { loadCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { asRefusal, errorMessage, isRefusal } from "./errorMessage.ts"
import { interruptedCause, STOP_CAUSE_SUFFIX_SEPARATOR } from "./factoryStop.ts"
import { InvalidCheckpointError } from "./invalidCheckpointError.ts"
import type { ResumableCheckpoint } from "./pluginContract.ts"
import { someWrappedError } from "./selfRepair.ts"

/** Leading word of a failed run's report. */
const FAILED_REPORT_PREFIX = "failed: "

/**
 * Exact checkpoint stop cause the factory records for a host unload (an abort
 * reason that is not a stop request is saved through {@link interruptedCause}).
 */
const UNLOAD_STOP_CAUSE = interruptedCause(UNLOAD_REASON)

/**
 * Label a thrown auto-resume error: a `refused:` error (an unpublished plan, an
 * unavailable inherited model) is a refusal before any work, labelled exactly
 * like a refusal the factory returns, and anything else is a failure.
 */
function resumeFailureCause(message: string): string {
  if (isRefusal(message)) {
    return asRefusal(message)
  }
  return `${FAILED_REPORT_PREFIX}${message}`
}

/** Whether `error` is a saved checkpoint found invalid on disk, thrown as it is or carried as a `cause`. */
function isInvalidCheckpoint(error: unknown): boolean {
  return someWrappedError(error, (inner) => inner instanceof InvalidCheckpointError)
}

/**
 * Whether a resume's thrown failure keeps its marker for a later load: a refusal, except an
 * invalid checkpoint ({@link isInvalidCheckpoint}), which no later load repairs.
 */
function isRetainableRefusal(error: unknown): boolean {
  return isRefusal(errorMessage(error)) && !isInvalidCheckpoint(error)
}

/**
 * Keep a refused resume's marker for the next makina load, spending one reload
 * attempt and keeping its reason, so a corrected plan or configuration resumes
 * the run, or the repair of its failure, without manual action while
 * MAX_AUTO_RESUME_ATTEMPTS still bounds the retries.
 */
function retainRefusedMarker(root: string, slug: string): void {
  const prior = readAutoResumeMarker(root, slug)
  writeAutoResumeMarker(root, slug, {
    ...prior,
    at: Date.now(),
    attempts: (prior?.attempts ?? 0) + 1,
    reason: prior?.reason ?? UNLOAD_REASON,
  })
}

/** The report a failed run settled with, rebuilt from its checkpoint for a repair resumed after a reload. */
function failedRunReport(checkpoint: Checkpoint): string {
  const cause = checkpoint.failureReason ?? "the run failed"
  if (cause.startsWith(FAILED_REPORT_PREFIX)) {
    return cause
  }
  return `${FAILED_REPORT_PREFIX}${cause}`
}

/** Phases no unload interrupts: the plan landed, or its delivered request awaits a merge. */
const SETTLED_PHASES: ReadonlySet<Checkpoint["phase"]> = new Set(["landed", "review"])

/**
 * A saved run is resumable only when a host unload, not a user stop,
 * interrupted it: the run itself, or the automatic repair of its failure, whether or not its engine
 * lived to record that. A fatal host fault, a landed run and a run in review never qualify.
 */
async function resumableCheckpoint(
  root: string,
  slug: string,
): Promise<ResumableCheckpoint | undefined> {
  const checkpoint = await loadCheckpoint(root, slug)
  const reason = readAutoResumeMarker(root, slug)?.reason
  const interrupted =
    isUnloadStopCause(checkpoint?.stopReason) ||
    (checkpoint?.phase === "failed" && reason === SELF_REPAIR_REASON) ||
    (reason === UNLOAD_REASON && diedUnwinding(checkpoint))
  if (
    !checkpoint?.invokingSessionID ||
    checkpoint.fatalHostFault ||
    SETTLED_PHASES.has(checkpoint.phase) ||
    !interrupted
  ) {
    return undefined
  }
  return checkpoint as ResumableCheckpoint
}

/**
 * Whether a marked run's engine ended before it could record the unload's stop: a host grants a dying
 * engine a moment, and a role still working outlasts it, so the checkpoint still reads as working.
 * Only the marker says what happened; this is judged once no live lock guards the checkpoint.
 */
function diedUnwinding(checkpoint: Checkpoint | undefined): boolean {
  return (
    checkpoint?.stopReason === undefined &&
    (checkpoint?.phase === "running" || checkpoint?.phase === "integrating")
  )
}

/**
 * A stop cause recorded for a host unload: exactly {@link UNLOAD_STOP_CAUSE},
 * optionally followed by a concurrent-failure suffix. A user or dashboard stop
 * whose suffix merely mentions an unload never qualifies.
 */
function isUnloadStopCause(stopReason: string | undefined): boolean {
  return (
    stopReason === UNLOAD_STOP_CAUSE ||
    stopReason?.startsWith(`${UNLOAD_STOP_CAUSE}${STOP_CAUSE_SUFFIX_SEPARATOR}`) === true
  )
}

export {
  failedRunReport,
  isInvalidCheckpoint,
  isRetainableRefusal,
  isUnloadStopCause,
  resumableCheckpoint,
  resumeFailureCause,
  retainRefusedMarker,
}
