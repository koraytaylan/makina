import { reviewEvidenceDir, reviewReceiptLedgerPath } from "./checkpoint.ts"
import { publishProgress } from "./factoryActivity.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { integrationReviewReporter } from "./factoryReporters.ts"
import type { FactoryDeps, IntegrationRoundOptions } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { DIRECT_REVIEW_LABEL } from "./integrationLevel.ts"
import {
  type BoundedIntegrationReviewInput,
  boundedIntegrationReview,
} from "./integrationReview.ts"
import type { IntegrationDecision, IntegrationReviewProgress } from "./integrationReviewTypes.ts"
import { judgeIntegrationScope } from "./integrationScope.ts"
import { isolatedCheckout, logCheckoutCleanup } from "./lifecycle.ts"
import { planAuthorizationPath } from "./planPaths.ts"
import type { InstructionFiles } from "./promptsInstructions.ts"
import { integrationFinalReviewPacket } from "./promptsIntegration.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { sha256Hex } from "./sha256.ts"

/** Label of the fresh final delta-closure review that closes an incremental round. */
const FINAL_REVIEW_LABEL = "final delta-closure review"

/**
 * Close an incremental round with a fresh bounded delta-closure review. The reviewer gets
 * every acceptance criterion and the actual final checkout, not the full diff,
 * so unchanged files are not re-read through a redundant batch partition.
 */
async function finalIntegrationVerdict(input: {
  options: IntegrationRoundOptions
  reviewedHead: string
  snapshot: string
  gatesOutput: string
  instructions: InstructionFiles
}): Promise<IntegrationDecision | null> {
  const { options, reviewedHead, snapshot, gatesOutput, instructions } = input
  const { deps, checkpoint, integrationWorktree, round, progress } = options
  const packet = integrationFinalReviewPacket({
    plan: deps.plan,
    worktree: integrationWorktree,
    base: checkpoint.base,
    head: reviewedHead,
    instructions,
    gatesOutput,
    previousFindings: progress.openFindings,
    toolCalling: deps.toolCalling,
  })
  const id = sha256Hex(packet)
  const started = Date.now()
  const reporter = integrationReviewReporter(deps, round, started)
  await publishProgress(deps, {
    stage: "review",
    label: FINAL_REVIEW_LABEL,
    completed: 0,
    total: 1,
    startedAt: started,
  })
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration review round ${round}: delta review raised no blocking finding; starting the fresh final delta-closure review at ${shortOid(reviewedHead)}.`,
    { stage: "review", round },
  )
  const decision = await runFinalReviewDecision({
    options,
    packet,
    id,
    reviewedHead,
    snapshot,
    reporter,
  })
  await publishProgress(deps, {
    stage: "review",
    label: FINAL_REVIEW_LABEL,
    completed: 1,
    total: 1,
    startedAt: started,
  })
  return decision
}

/**
 * Options shared by every bounded review of one pinned integration head: the
 * plan's amendment authorization record, the run's review evidence directory, the
 * run signal and log, the worker cap, and disposable checkouts at that head.
 */
function boundedReviewOptions(
  deps: FactoryDeps,
  scope: {
    packet: string
    base: string
    head: string
    worktree: string
    progress: (progress: IntegrationReviewProgress) => void
  },
): BoundedIntegrationReviewInput {
  return {
    ...scope,
    authorizationPath: planAuthorizationPath(scope.worktree, deps.plan.relPath),
    evidenceRoot: reviewEvidenceDir(deps.root, deps.plan.slug),
    ledger: {
      path: reviewReceiptLedgerPath(deps.root, deps.plan.slug),
      reviewer: resolvedRoleModel(deps.config, "architect"),
    },
    signal: deps.signal,
    log: deps.log,
    concurrency: deps.config.concurrency,
    isolate: (work) =>
      isolatedCheckout(deps.root, scope.head, work, {
        onCleanupFailure: logCheckoutCleanup("integration review", deps.log),
        scope: "integration review",
      }),
  }
}

/**
 * Use one direct final review, acknowledging the packet's own receipt id, unless
 * the delta-closure packet framed by its receipt instructions needs bounded
 * partitioning. The direct review's progress is already published by the caller,
 * so only partitioned progress is reported, relabelled as this final review.
 */
function runFinalReviewDecision(input: {
  options: IntegrationRoundOptions
  packet: string
  id: string
  reviewedHead: string
  snapshot: string
  reporter: (progress: IntegrationReviewProgress) => void
}): Promise<IntegrationDecision | null> {
  const { options, packet, id, reviewedHead, snapshot, reporter } = input
  const { deps, checkpoint, integrationWorktree } = options
  return boundedIntegrationReview(
    {
      ...boundedReviewOptions(deps, {
        packet,
        base: checkpoint.base,
        head: reviewedHead,
        worktree: integrationWorktree,
        progress: (progress) => {
          if (progress.label !== DIRECT_REVIEW_LABEL) {
            reporter({ ...progress, label: FINAL_REVIEW_LABEL })
          }
        },
      }),
      receiptId: id,
      label: FINAL_REVIEW_LABEL,
    },
    (request) => judgeIntegrationScope(options, snapshot, request),
  )
}

export { boundedReviewOptions, finalIntegrationVerdict }
