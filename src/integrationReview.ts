import { mkdir, mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { PRIVATE_DIRECTORY_MODE } from "./fsPath.ts"
import { assertAcceptedReceipt } from "./integrationDecision.ts"
import { rejectedScope, synthesisNodes } from "./integrationFixes.ts"
import {
  BATCH_REVIEW_LABEL,
  DIRECT_REVIEW_LABEL,
  FINAL_CROSS_CUTTING_LABEL,
  reviewLevel,
} from "./integrationLevel.ts"
import { directReviewPacket, partitionIntegrationMaterial } from "./integrationPacket.ts"
import { assertCoverage, decide, receipt, store } from "./integrationReceipts.ts"
import type {
  FinishReviewOptions,
  IntegrationDecision,
  IntegrationReviewProgress,
  IntegrationReviewVerdict,
  IsolateReview,
  ReceiptLedger,
  ReviewContext,
  ReviewNode,
} from "./integrationReviewTypes.ts"
import { createSerializer, mapSequentially } from "./sequential.ts"
import { sha256Hex } from "./sha256.ts"

async function finishReview(
  options: FinishReviewOptions,
): Promise<IntegrationReviewVerdict | null> {
  const { context, accepted, total, concurrency, tier = 0 } = options
  assertCoverage(accepted, 0, total)
  const parents = await synthesisNodes(context, accepted, tier)
  if (parents.length === 1) {
    const [parent] = parents
    if (parent === undefined) {
      throw new Error("Integration review synthesis has no scope")
    }
    context.progress?.({ completed: 0, total: 1, label: FINAL_CROSS_CUTTING_LABEL })
    const decision = await decide(context, parent, FINAL_CROSS_CUTTING_LABEL)
    context.progress?.({ completed: 1, total: 1, label: FINAL_CROSS_CUTTING_LABEL })
    if (decision?.verdict === "REJECT") {
      return { verdict: "REJECT", findings: await rejectedScope(context, parent, decision) }
    }
    if (decision?.verdict === "ACCEPT") {
      await receipt(context, parent, decision)
    }
    return decision
  }
  if (parents.length >= accepted.length) {
    throw new Error("Integration review synthesis cannot reduce its input")
  }
  const reviewed = await reviewLevel(context, parents, `synthesis tier ${tier + 1}`, concurrency)
  if (!Array.isArray(reviewed)) {
    return reviewed
  }
  return finishReview({ context, accepted: reviewed, total, concurrency, tier: tier + 1 })
}

/** One pinned packet to review and the host resources its bounded review may use. */
interface BoundedIntegrationReviewInput {
  packet: string
  base: string
  head: string
  worktree: string
  authorizationPath?: string
  evidenceRoot: string
  signal?: AbortSignal
  log?: (message: string) => void
  isolate?: IsolateReview<IntegrationDecision | null>
  concurrency?: number
  progress?: (progress: IntegrationReviewProgress) => void
  /** Receipt scope id a direct review must acknowledge; partitioned scopes use their own. */
  receiptId?: string
  /** Label of a direct review request; partitioned scopes use their own. */
  label?: string
  /** Where accepted batch receipts are remembered across an interrupted review. */
  ledger?: ReceiptLedger
}

/** Judge the complete direct request `packet` as one fresh review, reporting its progress. */
async function directReview(
  input: BoundedIntegrationReviewInput,
  packet: string,
  judge: ReviewContext["judge"],
): Promise<IntegrationDecision | null> {
  input.progress?.({ completed: 0, total: 1, label: DIRECT_REVIEW_LABEL })
  let choice4: Partial<{ id: string }>
  if (input.receiptId === undefined) {
    choice4 = {}
  } else {
    choice4 = { id: input.receiptId }
  }
  let choice5: Partial<{ signal: AbortSignal }>
  if (input.signal) {
    choice5 = { signal: input.signal }
  } else {
    choice5 = {}
  }
  const verdict = await judge({
    packet,
    label: input.label ?? "",
    ...choice4,
    ...choice5,
  })
  if (input.receiptId !== undefined) {
    assertAcceptedReceipt(verdict, input.receiptId)
  }
  input.progress?.({ completed: 1, total: 1, label: DIRECT_REVIEW_LABEL })
  return verdict
}

/**
 * Exact full-packet coverage, fresh bounded leaf reviews, then bounded reduction and
 * independent cross-cutting acceptance. A packet whose complete direct request fits
 * the transport envelope gets one direct review instead; with `receiptId` that
 * request is framed by the scope's receipt instructions and judged under `label`
 * and that id, and the framed size, not the raw packet's, decides whether it fits.
 */
async function boundedIntegrationReview(
  input: BoundedIntegrationReviewInput,
  judge: ReviewContext["judge"],
): Promise<IntegrationReviewVerdict | null> {
  input.signal?.throwIfAborted()
  const concurrency = Math.max(1, Math.floor(input.concurrency ?? 1))
  const direct = directReviewPacket(input.packet, input.receiptId)
  if (direct !== undefined) {
    return await directReview(input, direct, judge)
  }
  await mkdir(input.evidenceRoot, { recursive: true, mode: PRIVATE_DIRECTORY_MODE })
  const directory = await mkdtemp(join(input.evidenceRoot, "review-"))
  const context: ReviewContext = {
    ...input,
    directory,
    manifest: join(directory, "manifest.json"),
    files: [],
    judge,
    ledgerWrites: createSerializer(),
  }
  const original = await store(context, "original-packet.txt", input.packet)
  let offset = 0
  const nodes = await mapSequentially(
    partitionIntegrationMaterial(input.packet),
    async (material, index): Promise<ReviewNode> => {
      const start = offset
      offset += Buffer.byteLength(material)
      const id = sha256Hex(
        JSON.stringify([directory, input.base, input.head, original.sha256, start, offset]),
      )
      const evidence = await store(context, `chunk-${index}.txt`, material)
      return { id, start, end: offset, evidence, material }
    },
  )
  assertCoverage(nodes, 0, original.bytes)
  await store(
    context,
    "manifest.json",
    JSON.stringify(
      {
        base: input.base,
        head: input.head,
        original,
        chunks: nodes.map(({ material: _material, ...node }) => node),
      },
      null,
      2,
    ),
  )
  input.log?.(
    `Integration review evidence: ${context.manifest}; ${original.bytes} original UTF-8 bytes; ${nodes.length} exhaustive batches; pinned ${input.base}..${input.head}`,
  )
  const leaves = await reviewLevel(context, nodes, BATCH_REVIEW_LABEL, concurrency)
  if (!Array.isArray(leaves)) {
    return leaves
  }
  return finishReview({ context, accepted: leaves, total: original.bytes, concurrency })
}

export type { BoundedIntegrationReviewInput }
export { boundedIntegrationReview }
