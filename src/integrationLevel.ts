import { rejectedScope } from "./integrationFixes.ts"
import { decide, decideBatch, receipt, store } from "./integrationReceipts.ts"
import type {
  IntegrationDecision,
  IntegrationReviewVerdict,
  ReviewContext,
  ReviewNode,
  ScopeOutcome,
} from "./integrationReviewTypes.ts"
import { mapBounded } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"
import type { Finding } from "./types.ts"

/** Progress and scope label of the single review that closes every batched synthesis. */
const FINAL_CROSS_CUTTING_LABEL = "final cross-cutting review"

/** Progress label of the single direct review a packet within the transport envelope receives. */
const DIRECT_REVIEW_LABEL = "complete review"

/**
 * Progress label of the first, lossless partition level of a large packet's
 * review; reporters name it for display without matching a bare literal.
 */
const BATCH_REVIEW_LABEL = "batch"

/** The judgement of one scope; a missing slot means the level's judge results were not complete. */
function requireJudgement(
  decision: IntegrationDecision | null | undefined,
  label: string,
): IntegrationDecision | null {
  if (decision === undefined) {
    throw new Error(`Integration review ${label} has no judgement slot`)
  }
  return decision
}

/**
 * Classify one scope's decision: an accepted receipt, its retained rejection, or an
 * invalid delivery whose blocker finding records that its coverage is unavailable.
 */
async function scopeOutcome(
  context: ReviewContext,
  node: ReviewNode,
  decision: IntegrationDecision | null,
  scope: { kind: string; label: string },
): Promise<ScopeOutcome> {
  if (!decision) {
    return {
      invalid: true,
      findings: [
        {
          title: `Integration ${scope.kind} scope produced no valid verdict`,
          severity: "blocker",
          note: `Scope ${node.id}; its coverage cannot be accepted. Full acceptance is unavailable.`,
        },
      ],
    }
  }
  if (decision.verdict === "REJECT") {
    context.log?.(
      `Integration ${scope.label}: REJECT; findings retained with the level's other scope results`,
    )
    return { findings: await rejectedScope(context, node, decision) }
  }
  return { node: await receipt(context, node, decision) }
}

/**
 * Review every scope of one level: all accepted scopes with their receipts, or a
 * level-wide REJECT. Beside a real rejection, a scope without a valid verdict is
 * recorded in the level's evidence as a blocker marking coverage incomplete, and
 * the REJECT carries only the real rejections, marked `incomplete`; when invalid
 * delivery is the only obstacle, the level returns null, so the caller retries the
 * review of the unchanged head instead of sending an architect to fix a transport
 * failure. Invalid delivery never establishes coverage either way.
 */
/** Judges every scope of one review level, bounded by `concurrency`, in scope order. */
function judgeLevel(
  context: ReviewContext,
  scopes: { node: ReviewNode; label: string }[],
  kind: string,
  concurrency: number,
): Promise<(IntegrationDecision | null)[]> {
  return mapBounded(
    scopes,
    concurrency,
    ({ node, label }, _index, signal) => {
      signal.throwIfAborted()
      // Only exhaustive leaf batches may resume; synthesis always judges afresh.
      if (kind === BATCH_REVIEW_LABEL) {
        return decideBatch({ ...context, signal }, node, label)
      }
      return decide({ ...context, signal }, node, label)
    },
    {
      onDone: (completed) => context.progress?.({ completed, total: scopes.length, label: kind }),
      parent: context.signal,
    },
  )
}

async function reviewLevel(
  context: ReviewContext,
  nodes: ReviewNode[],
  kind: string,
  concurrency: number,
): Promise<ReviewNode[] | IntegrationReviewVerdict | null> {
  context.progress?.({ completed: 0, total: nodes.length, label: kind })
  // One label per scope names both its judge session and its REJECT log line.
  const scopes = nodes.map((node, index) => ({
    node,
    label: `${kind} ${index + 1}/${nodes.length}`,
  }))
  const decisions = await judgeLevel(context, scopes, kind, concurrency)
  const outcomes = await Promise.all(
    scopes.map(({ node, label }, index) =>
      scopeOutcome(context, node, requireJudgement(decisions[index], label), { kind, label }),
    ),
  )
  const accepted: ReviewNode[] = []
  const findings: Finding[] = []
  // Real rejections only: a scope without a verdict names no defect a fix could close.
  const rejections: Finding[] = []
  for (const outcome of outcomes) {
    if ("node" in outcome) {
      accepted.push(outcome.node)
    } else {
      findings.push(...outcome.findings)
      if (!("invalid" in outcome)) {
        rejections.push(...outcome.findings)
      }
    }
  }
  if (findings.length === 0) {
    return accepted
  }
  const invalid = outcomes.filter((outcome) => "invalid" in outcome).length
  if (outcomes.every((outcome) => "node" in outcome || "invalid" in outcome)) {
    context.log?.(
      `Integration ${kind}: ${invalid} scope(s) produced no valid verdict and none rejected; coverage is incomplete, so review delivery will be retried`,
    )
    return null
  }
  const evidence = await store(
    context,
    `findings-${sha256Hex(kind)}.json`,
    JSON.stringify(
      {
        kind,
        complete: invalid === 0,
        scopes: nodes.map((node) => node.id),
        findings,
      },
      null,
      2,
    ),
  )
  context.log?.(
    `Integration ${kind}: ${findings.length} finding(s) retained at ${evidence.file}; no synthesis or acceptance is permitted`,
  )
  if (invalid > 0) {
    context.log?.(
      `Integration ${kind}: ${invalid} scope(s) produced no valid verdict; only the real rejections go to a fix, and the range is reviewed again`,
    )
    return { verdict: "REJECT" as const, findings: rejections, incomplete: true }
  }
  return { verdict: "REJECT" as const, findings }
}

export { BATCH_REVIEW_LABEL, DIRECT_REVIEW_LABEL, FINAL_CROSS_CUTTING_LABEL, reviewLevel }
