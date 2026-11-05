import { checkoutSnapshot } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { IntegrationProgress } from "./checkpointTypes.ts"
import { compactFindings } from "./factoryFindings.ts"
import type { IntegrationRoundOptions } from "./factoryTypes.ts"
import { revParse } from "./gitRepository.ts"
import { statusClean } from "./gitStatus.ts"
import {
  completeIncrementalReview,
  deltaClearsForFinalReview,
  runDeltaReview,
  verifyReadOnlyReview,
} from "./integrationDelta.ts"
import type { CheckedVerdict } from "./integrationGates.ts"
import type { IntegrationReviewVerdict } from "./integrationReviewTypes.ts"

/** The committed integration head a review round pins, with its review range. */
interface PinnedReview {
  reviewedHead: string
  snapshot: string
  reviewBase: string
  incremental: boolean
  hasDelta: boolean
}

/**
 * Pin the clean integration head and its review range, or block. A dirty
 * checkout here is host or gate state, never a reviewer mutation, and must not
 * reach a reviewer or a fix commit. With no reviewed head the base itself is
 * under review, so a head equal to the run base has nothing reviewed to accept
 * and fails closed rather than starting from a synthetic acceptance.
 */
async function pinIntegrationReview(
  options: IntegrationRoundOptions,
): Promise<PinnedReview | { kind: "blocked"; detail: string }> {
  const { checkpoint, integrationWorktree, progress, round } = options
  if (!(await statusClean(integrationWorktree))) {
    return {
      kind: "blocked",
      detail: `round ${round}: the integration checkout was not clean after its gates passed, before any reviewer started; refusing to pin a review or commit uncommitted changes the host did not author`,
    }
  }
  const reviewedHead = await revParse(integrationWorktree, "HEAD")
  const snapshot = await checkoutSnapshot(integrationWorktree)
  const reviewBase = progress.reviewedHead ?? checkpoint.base
  const incremental = reviewBase !== checkpoint.base
  const hasDelta = reviewBase !== reviewedHead
  if (!(hasDelta || incremental)) {
    return {
      kind: "blocked",
      detail: `round ${round}: the integration head equals the run base; there is no reviewed implementation to accept`,
    }
  }
  return { reviewedHead, snapshot, reviewBase, incremental, hasDelta }
}

async function checkedIntegrationVerdict(
  options: IntegrationRoundOptions,
  gatesOutput: string,
): Promise<CheckedVerdict> {
  const { deps, checkpoint, progress } = options
  const pinned = await pinIntegrationReview(options)
  if ("kind" in pinned) {
    return pinned
  }
  const { reviewedHead, snapshot, reviewBase, incremental, hasDelta } = pinned
  // Only an incremental closure starts from this seed without a delta, and it
  // always proceeds to the fresh bounded delta-closure review below.
  let verdict: IntegrationReviewVerdict | null = { verdict: "ACCEPT", findings: [] }
  if (hasDelta) {
    const delta = await runDeltaReview(options, {
      reviewBase,
      reviewedHead,
      snapshot,
      gatesOutput,
      previousFindings: progress.openFindings ?? [],
    })
    if ("kind" in delta) {
      return delta
    }
    ;({ verdict } = delta)
  }
  const changed = await verifyReadOnlyReview(options, snapshot)
  if (changed) {
    return changed
  }
  if (verdict !== null) {
    recordReviewedRange(progress, verdict, { reviewedHead, hasDelta })
    await saveCheckpoint(deps.root, checkpoint)
  }
  if (incremental && deltaClearsForFinalReview(verdict)) {
    return completeIncrementalReview({
      options,
      reviewedHead,
      snapshot,
      gatesOutput,
      progress,
    })
  }
  return { kind: "verdict", verdict }
}

/**
 * Record what a review verdict covered. An incomplete review left material
 * unreviewed, so the reviewed head stays and the next round reviews this range
 * again (reusing the receipts of unchanged batches) instead of only the delta
 * after it. A skipped delta is an unchanged head: its open findings are kept
 * until the final delta-closure review has actually verified them.
 */
function recordReviewedRange(
  progress: IntegrationProgress,
  verdict: IntegrationReviewVerdict,
  range: { reviewedHead: string; hasDelta: boolean },
): void {
  if (!verdict.incomplete) {
    progress.reviewedHead = range.reviewedHead
  }
  if (range.hasDelta) {
    progress.openFindings = []
    if (verdict.verdict === "REJECT") {
      progress.openFindings = compactFindings(verdict.findings)
    }
  }
}

export { checkedIntegrationVerdict }
