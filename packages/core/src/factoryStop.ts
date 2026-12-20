import { saveCheckpoint } from "./checkpoint.ts"
import { isStopRequestReason, stopRequested, stopRequestReasonSync } from "./checkpointStop.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import type { FactoryDeps, IntegrationOutcome } from "./factoryTypes.ts"
import { parentAbortCause } from "./runControl.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import { SessionTurnError } from "./sessionTurnError.ts"

/** A run stops once its signal aborts or the plan's kill-switch marker is persisted. */
function runStopRequested(deps: FactoryDeps): Promise<boolean> {
  if (deps.signal?.aborted) {
    return Promise.resolve(true)
  }
  return stopRequested(deps.root, deps.plan.slug)
}

/** Prefix of a stop cause recorded for an abort reason that is not a stop request. */
const INTERRUPTED_CAUSE_PREFIX = "interrupted: "

/**
 * The exact stop cause recorded for a host abort whose reason is not a stop
 * request; the single source for matching such a cause later.
 */
function interruptedCause(reason: string): string {
  return `${INTERRUPTED_CAUSE_PREFIX}${reason}`
}

/** Name the actual stop source so a report never says only that the run stopped. */
function stopCause(deps: FactoryDeps): string {
  if (deps.signal?.aborted) {
    const message = parentAbortCause(deps.signal.reason)
    if (isStopRequestReason(message)) {
      return message
    }
    return interruptedCause(message)
  }
  // The marker was seen before the stop monitor's next poll aborted the signal.
  return (
    stopRequestReasonSync(deps.root, deps.plan.slug) ??
    "stop requested by the kill switch, whose request was removed before its source was read"
  )
}

/**
 * Phases a run's own stop or failure never overwrites: a delivered request exists on the forge and
 * the phase `review` is what remembers it, and a landed base already holds the plan. Only the
 * settlement of the request takes a run out of review.
 */
const SETTLED_RUN_PHASES: ReadonlySet<Checkpoint["phase"]> = new Set(["review", "landed"])

/** Whether `checkpoint` is settled, so the run's `outcome` is logged and its phase kept. */
function keepsSettledPhase(deps: FactoryDeps, checkpoint: Checkpoint, outcome: string): boolean {
  if (!SETTLED_RUN_PHASES.has(checkpoint.phase)) {
    return false
  }
  deps.log(`the run's ${outcome} left its ${checkpoint.phase} checkpoint as it was`)
  return true
}

/**
 * Persist a stopped run: name its actual cause (with an optional suffix such as
 * a concurrent failure), record it as the checkpoint's stop reason in the
 * stopped phase, and return that cause for the caller's report. A run in review or landed keeps
 * its phase and record.
 */
async function persistStop(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  suffix = "",
): Promise<string> {
  const cause = `${stopCause(deps)}${suffix}`
  if (keepsSettledPhase(deps, checkpoint, `stop (${cause})`)) {
    return cause
  }
  checkpoint.phase = "stopped"
  checkpoint.stopReason = cause
  await saveCheckpoint(deps.root, checkpoint)
  return cause
}

/**
 * Persist a failed run: record its cause as the checkpoint's failure reason in the
 * failed phase, with the failing checks' own output as its evidence when there is
 * any, then save, and return that cause for the caller's report. A run in review or landed keeps
 * its phase and record.
 */
async function persistFailure(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  cause: string,
  gate?: Pick<Extract<IntegrationOutcome, { ok: false }>, "evidence" | "finalGateFingerprint">,
): Promise<string> {
  if (keepsSettledPhase(deps, checkpoint, `failure (${cause})`)) {
    return cause
  }
  checkpoint.phase = "failed"
  checkpoint.failureReason = cause
  checkpoint.failureEvidence = gate?.evidence || undefined
  checkpoint.finalGateFingerprint = gate?.finalGateFingerprint
  await saveCheckpoint(deps.root, checkpoint)
  return cause
}

/** The heading the failing checks' output follows in a failed run's report and repair blocker. */
const FAILING_GATE_OUTPUT_HEADING = "Failing gate output:"

/**
 * The blocker a failed run's checkpoint names for a repair: its failure reason, followed by the
 * failing checks' own output when the run recorded any. A repair that sees only a gate's name has
 * to rerun the gate to learn what fails, or guesses from an earlier attempt and repairs nothing.
 */
function failureBlocker(
  checkpoint: Pick<Checkpoint, "failureReason" | "failureEvidence">,
): string | undefined {
  const { failureReason, failureEvidence } = checkpoint
  if (failureReason === undefined || !failureEvidence) {
    return failureReason
  }
  return `${failureReason}\n${FAILING_GATE_OUTPUT_HEADING}\n${failureEvidence}`
}

/**
 * A run stop observed during the host's own work in the plan checkout (a correction, its review,
 * a plan amendment or a feedback round); it names no concurrent failure.
 */
class IntegrationReviewStoppedError extends Error {
  constructor(message = "integration work stopped: a run stop was requested") {
    super(message)
    this.name = "IntegrationReviewStoppedError"
  }
}

/**
 * Whether an error is purely the stop's own fallout: the run signal's reason,
 * an abort, an interrupted session turn or an {@link IntegrationReviewStoppedError}
 * anywhere in its cause chain, or a non-empty aggregate (such as the worker
 * pool's) whose every member is fallout. One memo is shared across the whole
 * walk: an error repeated in an aggregate keeps its verdict, and an error
 * reached again while still being classified (a cycle) counts as no fallout.
 */
function isStopFallout(
  error: unknown,
  signal: AbortSignal | undefined,
  memo: Map<unknown, boolean> = new Map(),
): boolean {
  if (error === undefined || error === null) {
    return false
  }
  const known = memo.get(error)
  if (known !== undefined) {
    return known
  }
  memo.set(error, false)
  let fallout =
    (signal?.aborted === true && error === signal.reason) ||
    (error as { name?: unknown }).name === "AbortError" ||
    error instanceof SessionInterruptedError ||
    error instanceof IntegrationReviewStoppedError
  if (!fallout) {
    if (error instanceof AggregateError && error.errors.length > 0) {
      fallout = error.errors.every((member) => isStopFallout(member, signal, memo))
    } else {
      fallout =
        error instanceof Error &&
        !(error instanceof SessionTurnError) &&
        isStopFallout(error.cause, signal, memo)
    }
  }
  memo.set(error, fallout)
  return fallout
}

/** Separator the factory places between a stop cause and a concurrent-failure suffix. */
const STOP_CAUSE_SUFFIX_SEPARATOR = "; "

/**
 * Suffix naming a real failure that coincided with a stop, or nothing when the
 * error is the stop's own fallout ({@link isStopFallout}); a single real
 * failure inside a mixed aggregate is still reported.
 */
function concurrentFailure(error: unknown, signal: AbortSignal | undefined): string {
  if (isStopFallout(error, signal)) {
    return ""
  }
  return `${STOP_CAUSE_SUFFIX_SEPARATOR}concurrent failure: ${errorMessage(error)}`
}

export {
  concurrentFailure,
  FAILING_GATE_OUTPUT_HEADING,
  failureBlocker,
  IntegrationReviewStoppedError,
  interruptedCause,
  isStopFallout,
  persistFailure,
  persistStop,
  runStopRequested,
  STOP_CAUSE_SUFFIX_SEPARATOR,
  stopCause,
}
