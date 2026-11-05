import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, IntegrationProgress } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { MAX_ROLE_SESSION_RECOVERIES } from "./factoryRoleSessions.ts"
import { runStopRequested, stopCause } from "./factoryStop.ts"
import type { FactoryDeps, IntegrationOutcome, IntegrationRound } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { integrationReviewRound } from "./integrationRound.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { isSessionLostError } from "./sessionFailure.ts"

/** Productive integration rounds beyond the configured no-progress cap remain bounded by this factor. */
const INTEGRATION_ROUND_CEILING_FACTOR = 4

/** A review round without a valid verdict retries itself here before failing closed. */
const MAX_REVIEW_RECOVERIES = 2

/** Reject before another expensive round when the ceiling or convergence budget is spent. */
function integrationBudgetFailure(
  progress: IntegrationProgress,
  noProgressCap: number,
  ceiling: number,
): IntegrationOutcome | undefined {
  if (progress.rounds >= ceiling) {
    return {
      ok: false,
      detail: `reached the ${ceiling}-round integration ceiling at ${progress.rounds} round(s) without ACCEPT; resuming a stopped run keeps this bound, and only a failed run's resume starts a fresh campaign`,
    }
  }
  if (progress.stalled >= noProgressCap) {
    let choice: string
    if (progress.lastFindings === undefined) {
      choice = ""
    } else {
      choice = `; best review finding count was ${progress.lastFindings}`
    }
    return {
      ok: false,
      detail: `no integration review progress in ${progress.stalled} consecutive round(s) after ${progress.rounds} total round(s)${choice}; failing closed instead of retrying`,
    }
  }
  return undefined
}

/**
 * Settle the no-progress budget for one fix round. A round is productive only
 * when its fix commits and the NEXT complete review reports strictly fewer
 * findings than the best (lowest) count of every earlier complete review; a
 * committed fix therefore stays pending, without touching `stalled`, until
 * that review judges it. Every complete review lowers the best count, so a
 * regression never counts as progress. A round whose fix made no change, an
 * incomplete review and a gate or record repair round each count as one
 * stalled round and leave any pending fix unjudged; the round ceiling still
 * bounds a fix no complete review ever judges.
 */
function settleFixProgress(
  progress: IntegrationProgress,
  result: Extract<IntegrationRound, { kind: "fix" }>,
): void {
  let count: number | undefined
  if (result.complete === false) {
    count = undefined
  } else {
    count = result.findings
  }
  if (count === undefined) {
    progress.stalled += 1
    return
  }
  const best = progress.lastFindings
  if (progress.pendingFix === true) {
    if (best === undefined || count < best) {
      progress.stalled = 0
    } else {
      progress.stalled += 1
    }
  }
  if (best === undefined) {
    progress.lastFindings = count
  } else {
    progress.lastFindings = Math.min(best, count)
  }
  if (result.changed) {
    progress.pendingFix = true
    return
  }
  progress.pendingFix = undefined
  progress.stalled += 1
}

/** A stop observed before a round ran anything. */
function roundBoundaryStop(deps: FactoryDeps): IntegrationOutcome {
  return {
    ok: false,
    detail: `stop requested at an integration round boundary (${stopCause(deps)})`,
  }
}

/** Persist a round outcome; undefined means the loop may run the next round. */
async function settleIntegrationRound(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  progress: IntegrationProgress
  result: IntegrationRound
  round: number
}): Promise<IntegrationOutcome | undefined> {
  const { deps, checkpoint, progress, result, round } = options
  if (result.kind === "retry") {
    // A review without a valid verdict is a delivery failure, not a code
    // finding. Retry the same round without advancing the round budget.
    progress.reviewRecoveries = (progress.reviewRecoveries ?? 0) + 1
    progress.lastDetail = result.detail
    await saveCheckpoint(deps.root, checkpoint)
    if (progress.reviewRecoveries > MAX_REVIEW_RECOVERIES) {
      return {
        ok: false,
        detail: `${result.detail}; no valid independent verdict after ${progress.reviewRecoveries} attempts, so no code fix can be justified`,
      }
    }
    return undefined
  }
  if (result.kind === "stop" && !result.started) {
    // Nothing ran in this round, so it consumes neither the round ceiling nor the recovery count.
    await saveCheckpoint(deps.root, checkpoint)
    return roundBoundaryStop(deps)
  }
  progress.reviewRecoveries = 0
  progress.rounds = round
  if (result.kind === "amend") {
    // An authorized contract change is neither a fix nor a failed review. It
    // consumes a round but not the no-progress review budget; the amended
    // contract must receive a complete fresh review, not a delta against it.
    progress.lastDetail = result.detail
    progress.reviewedHead = undefined
    // A pending fix is never judged by a review of a different contract.
    progress.pendingFix = undefined
    await saveCheckpoint(deps.root, checkpoint)
    return undefined
  }
  if (result.kind === "accept") {
    return settleAcceptedRound(options, result)
  }
  if (result.kind === "stop") {
    await saveCheckpoint(deps.root, checkpoint)
    const concurrent = result.concurrent ?? ""
    return {
      ok: false,
      detail: `stop requested during integration round ${round} (${stopCause(deps)})${concurrent}`,
      concurrent,
    }
  }
  if (result.kind === "blocked") {
    progress.lastDetail = result.detail
    await saveCheckpoint(deps.root, checkpoint)
    return { ok: false, detail: result.detail }
  }
  settleFixProgress(progress, result)
  progress.lastDetail = result.detail
  await saveCheckpoint(deps.root, checkpoint)
  return undefined
}

/**
 * Accept the round at the head its review pinned. Landing must merge exactly
 * that reviewed commit, so an acceptance that recorded none fails closed.
 */
async function settleAcceptedRound(
  options: {
    deps: FactoryDeps
    checkpoint: Checkpoint
    progress: IntegrationProgress
    round: number
  },
  result: Extract<IntegrationRound, { kind: "accept" }>,
): Promise<IntegrationOutcome> {
  const { deps, checkpoint, progress, round } = options
  const head = progress.reviewedHead
  if (head === undefined) {
    progress.lastDetail = `round ${round}: review accepted without a recorded reviewed head; refusing to land an unpinned tree`
    await saveCheckpoint(deps.root, checkpoint)
    return { ok: false, detail: progress.lastDetail }
  }
  progress.stalled = 0
  progress.pendingFix = undefined
  progress.lastDetail =
    result.detail ?? `round ${round}: independent review accepted ${shortOid(head)}`
  await saveCheckpoint(deps.root, checkpoint)
  return { ok: true, rounds: round, followUps: result.followUps ?? [], plan: deps.plan, head }
}

/**
 * Keep reviewing and fixing while rounds converge, so a plan reaches ACCEPT
 * without a fresh invocation; fail closed on repeated non-converging rounds.
 * After a committed authorized amendment every later round runs against
 * the amended plan, never the caller's superseded copy, and an acceptance
 * returns the plan it was accepted against for completion and landing.
 */
function runIntegrationRounds(
  runDeps: FactoryDeps,
  checkpoint: Checkpoint,
  integrationWorktree: string,
): Promise<IntegrationOutcome> {
  const { config } = runDeps
  // Rebound (never mutated in place) when an amendment replaces the contract.
  let deps = runDeps
  const failures: { previous?: string } = {}
  const progress: IntegrationProgress = checkpoint.integration ?? { rounds: 0, stalled: 0 }
  checkpoint.integration = progress
  const noProgressCap = Math.max(1, config.integrationReviewIterations)
  const ceiling = noProgressCap * INTEGRATION_ROUND_CEILING_FACTOR
  // Each review/fix round changes the tree judged by the next, so rounds run strictly in order.
  return repeatSequentially(async () => {
    const budget = integrationBudgetFailure(progress, noProgressCap, ceiling)
    if (budget) {
      return budget
    }
    const round = progress.rounds + 1
    let result: IntegrationRound
    try {
      result = await integrationReviewRound({
        deps,
        checkpoint,
        integrationWorktree,
        round,
        failures,
        progress,
      })
    } catch (error) {
      const recovered = await recoverLostIntegrationSession({
        deps,
        checkpoint,
        progress,
        round,
        error,
      })
      return recovered ?? REPEAT
    }
    progress.sessionRecoveries = 0
    if (result.kind === "amend") {
      deps = { ...deps, plan: result.plan }
    }
    const settled = await settleIntegrationRound({
      deps,
      checkpoint,
      progress,
      result,
      round,
    })
    return settled ?? REPEAT
  })
}

/**
 * A vanished role session is a host-state failure, not a rejected round. Keep
 * the round and finding budget intact, discard only the dead conversation, and
 * let the next iteration spawn fresh review/fix sessions. The restart count is
 * persisted and bounded so a recurring host deletion still fails closed.
 */
async function recoverLostIntegrationSession(options: {
  deps: FactoryDeps
  checkpoint: Checkpoint
  progress: IntegrationProgress
  round: number
  error: unknown
}): Promise<IntegrationOutcome | undefined> {
  const { deps, checkpoint, progress, round, error } = options
  if (!isSessionLostError(error)) {
    throw error
  }
  // A kill switch interrupts role turns before its marker becomes an abort; a session lost
  // to a requested stop goes to the stop report, never counted as a recovery or restart.
  if (await runStopRequested(deps)) {
    throw error
  }
  const recoveries = (progress.sessionRecoveries ?? 0) + 1
  progress.sessionRecoveries = recoveries
  const exhausted = recoveries > MAX_ROLE_SESSION_RECOVERIES
  // A failed run's last action is the exhausted recovery, never a restart that did not happen.
  if (exhausted) {
    progress.lastDetail = `round ${round}: a role session disappeared again; session recovery exhausted after ${recoveries} attempts`
  } else {
    progress.lastDetail = `round ${round}: a role session disappeared; restarting the round in fresh sessions`
  }
  // The exhausted detail already names the attempt count; an over-budget counter would only mislead.
  let counter: string
  if (exhausted) {
    counter = ""
  } else {
    counter = ` (${recoveries}/${MAX_ROLE_SESSION_RECOVERIES})`
  }
  deps.log(`integration ${progress.lastDetail}${counter}: ${errorMessage(error)}`)
  await saveCheckpoint(deps.root, checkpoint)
  if (!exhausted) {
    return undefined
  }
  return {
    ok: false,
    detail: `role sessions disappeared ${recoveries} consecutive times at round ${round} after all tasks were accepted; the host keeps deleting the run's sessions, so a fresh invocation is required`,
  }
}

export { runIntegrationRounds, settleFixProgress }
