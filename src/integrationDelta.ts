import { saveCheckpoint } from "./checkpoint.ts"
import type { IntegrationProgress } from "./checkpointTypes.ts"
import { publishProgress } from "./factoryActivity.ts"
import { repairFactoryPlanRecord } from "./factoryContext.ts"
import { blockingFindings, compactFindings } from "./factoryFindings.ts"
import { integrationReviewReporter } from "./factoryReporters.ts"
import { concurrentFailure, runStopRequested } from "./factoryStop.ts"
import type { IntegrationRoundOptions } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { boundedReviewOptions, finalIntegrationVerdict } from "./integrationFinalVerdict.ts"
import { integrationFix } from "./integrationFix.ts"
import type { CheckedVerdict } from "./integrationGates.ts"
import { boundedIntegrationReview } from "./integrationReview.ts"
import type { IntegrationReviewVerdict } from "./integrationReviewTypes.ts"
import {
  checkoutUnchanged,
  collectReviewInstructions,
  IntegrationReviewChangedError,
  integrationReviewPacket,
  judgeIntegrationScope,
} from "./integrationScope.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { Finding, Verdict } from "./types.ts"

/**
 * Whether an incremental delta verdict may proceed to the fresh bounded
 * delta-closure review: an ACCEPT, or a REJECT whose findings are all minor. A
 * delta covers only the fix-pass changes, so neither may close the plan by
 * itself; a bare REJECT without findings, or any blocking finding, still
 * blocks and goes to a fix pass instead.
 */
function deltaClearsForFinalReview(
  verdict: IntegrationReviewVerdict | null,
): verdict is IntegrationReviewVerdict {
  if (verdict === null || verdict.incomplete) {
    return false
  }
  if (verdict.verdict === "ACCEPT") {
    return true
  }
  return verdict.findings.length > 0 && blockingFindings(verdict.findings).length === 0
}

/** Review only the delta since the last complete review; the initial round remains exhaustive. */
async function runDeltaReview(
  options: IntegrationRoundOptions,
  input: {
    reviewBase: string
    reviewedHead: string
    snapshot: string
    gatesOutput: string
    previousFindings: Finding[]
  },
): Promise<{ verdict: Verdict | null } | Extract<CheckedVerdict, { kind: "stop" }>> {
  const { deps, checkpoint, integrationWorktree, round } = options
  const { reviewBase, reviewedHead, snapshot, gatesOutput, previousFindings } = input
  let choice6: string | undefined
  if (reviewBase === checkpoint.base) {
    choice6 = undefined
  } else {
    choice6 = `Incremental delta review: prior independent reviews covered ${shortOid(checkpoint.base)}..${shortOid(reviewBase)}; this round reviews only ${shortOid(reviewBase)}..${shortOid(reviewedHead)} after a fix pass. Verify every open finding below and inspect actual source for interactions with the previously reviewed code.`
  }
  const review = await integrationReviewPacket({
    ...options,
    worktree: integrationWorktree,
    gatesOutput,
    base: reviewBase,
    head: reviewedHead,
    previousFindings,
    scopeNote: choice6,
  })
  const reviewStarted = Date.now()
  await publishProgress(deps, {
    stage: "review",
    label: "independent review",
    completed: 0,
    total: 1,
    startedAt: reviewStarted,
  })
  let choice7: "complete" | "incremental delta"
  if (reviewBase === checkpoint.base) {
    choice7 = "complete"
  } else {
    choice7 = "incremental delta"
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review round ${round}: starting an independent ${choice7} review of ${shortOid(reviewBase)}..${shortOid(reviewedHead)} (${Buffer.byteLength(review.packet)} packet bytes).`,
    { stage: "review", round },
  )
  try {
    const verdict = await boundedIntegrationReview(
      boundedReviewOptions(deps, {
        packet: review.packet,
        base: reviewBase,
        head: reviewedHead,
        worktree: integrationWorktree,
        progress: integrationReviewReporter(deps, round, reviewStarted),
      }),
      (request) => judgeIntegrationScope(options, snapshot, request),
    )
    return { verdict }
  } catch (error) {
    // A real failure that coincides with the stop is still named in the stop cause.
    if (await runStopRequested(deps)) {
      return { kind: "stop", concurrent: concurrentFailure(error, deps.signal) }
    }
    if (!(error instanceof IntegrationReviewChangedError)) {
      throw error
    }
    return { verdict: null }
  }
}

/**
 * Confirm no reviewer mutated the pinned integration checkout before recording
 * its verdict. A changed plan record is repaired first; any other change to the
 * pinned checkout goes to a blocker fix pass naming the `reviewer` role, while
 * an unchanged one returns `undefined` so the caller keeps its verdict.
 */
async function verifyReadOnlyReview(
  options: IntegrationRoundOptions,
  snapshot: string,
  reviewer = "integration reviewer",
): Promise<CheckedVerdict | undefined> {
  const { deps, checkpoint, integrationWorktree, round } = options
  if (await repairFactoryPlanRecord(deps, checkpoint, integrationWorktree)) {
    return { kind: "changed" }
  }
  if (await checkoutUnchanged(integrationWorktree, snapshot)) {
    return undefined
  }
  await integrationFix(deps, {
    integrationWorktree,
    round,
    findings: [
      {
        title: `Read-only ${reviewer} changed the checkout; rerun gates and independent review`,
        severity: "blocker",
      },
    ],
  })
  return { kind: "changed" }
}

/**
 * Close an incremental round with a fresh bounded delta-closure review. Its
 * instruction files are always collected over the whole plan range, so
 * collateral paths changed in earlier rounds keep their instructions even
 * though the last delta review never saw them.
 */
async function completeIncrementalReview(input: {
  options: IntegrationRoundOptions
  reviewedHead: string
  snapshot: string
  gatesOutput: string
  progress: IntegrationProgress
}): Promise<CheckedVerdict> {
  const { options, reviewedHead, snapshot, gatesOutput, progress } = input
  const { deps, checkpoint, integrationWorktree } = options
  try {
    const final = await finalIntegrationVerdict({
      options,
      reviewedHead,
      snapshot,
      gatesOutput,
      instructions: await collectReviewInstructions(
        integrationWorktree,
        deps.plan,
        checkpoint.base,
        reviewedHead,
      ),
    })
    if (final) {
      if (final.verdict === "REJECT") {
        progress.openFindings = compactFindings(final.findings)
      } else {
        progress.openFindings = []
      }
      await saveCheckpoint(deps.root, checkpoint)
    }
    return { kind: "verdict", verdict: final }
  } catch (error) {
    if (await runStopRequested(deps)) {
      return { kind: "stop", concurrent: concurrentFailure(error, deps.signal) }
    }
    if (!(error instanceof IntegrationReviewChangedError)) {
      throw error
    }
    // As on the delta path, a dirty disposable per-batch checkout over an unchanged pinned
    // checkout is an unusable review, retried as a review recovery rather than a fix pass.
    return (
      (await verifyReadOnlyReview(options, snapshot, "final integration reviewer")) ?? {
        kind: "verdict",
        verdict: null,
      }
    )
  }
}

export {
  completeIncrementalReview,
  deltaClearsForFinalReview,
  runDeltaReview,
  verifyReadOnlyReview,
}
