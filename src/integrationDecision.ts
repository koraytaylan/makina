import { excerpt } from "./excerpt.ts"
import { REVIEW_ID_KEY } from "./externalKeys.ts"
import { RECEIPT_SUMMARY_BYTES } from "./integrationPacket.ts"
import type { IntegrationDecision } from "./integrationReviewTypes.ts"
import { parseVerdictRecord } from "./verdict.ts"

/** Share of the code-unit limit kept on each shortening pass of an over-bound summary. */
const SUMMARY_SHRINK_NUMERATOR = 9

const SUMMARY_SHRINK_DENOMINATOR = 10

/**
 * The single scope-receipt rule, re-checked at every layer: after parsing, after the
 * injectable judge returns, and before a receipt is stored. A receipt has zero
 * findings, names exactly the host scope, and carries a nonempty summary within
 * {@link RECEIPT_SUMMARY_BYTES} as a JSON string.
 */
function validReceipt(
  decision: { findings?: unknown; [REVIEW_ID_KEY]?: unknown; summary?: unknown },
  id: string,
): boolean {
  return (
    Array.isArray(decision.findings) &&
    decision.findings.length === 0 &&
    decision.review_id === id &&
    typeof decision.summary === "string" &&
    decision.summary.trim() !== "" &&
    Buffer.byteLength(JSON.stringify(decision.summary)) <= RECEIPT_SUMMARY_BYTES
  )
}

function assertAcceptedReceipt(decision: IntegrationDecision | null, id: string): void {
  if (decision?.verdict === "ACCEPT" && !validReceipt(decision, id)) {
    throw new Error("Integration review acceptance has no valid bounded scope receipt")
  }
}

/** Preserve the ordinary verdict parser, but fail closed on missing, stale or oversized batch receipts. */
function parseIntegrationDecision(text: string, id?: string): IntegrationDecision | null {
  const record = parseVerdictRecord(text)
  if (!record) {
    return null
  }
  const { verdict, raw } = record
  if (verdict.verdict === "REJECT") {
    return { ...verdict, report: text }
  }
  if (!id) {
    return verdict
  }
  const scoped = { ...raw, summary: boundedReceiptSummary(raw.summary) }
  if (!validReceipt(scoped, id)) {
    return null
  }
  return { ...verdict, [REVIEW_ID_KEY]: id, summary: scoped.summary as string }
}

/**
 * A receipt summary within {@link RECEIPT_SUMMARY_BYTES} as a JSON string: an oversized
 * one is shortened by the host with a marked omission, so a reviewer never
 * spends turns measuring its own prose. Anything but a string is returned
 * unchanged for {@link validReceipt} to refuse.
 */
function boundedReceiptSummary(summary: unknown): unknown {
  if (typeof summary !== "string") {
    return summary
  }
  // A UTF-8 JSON string is never shorter in bytes than its text in code units.
  let limit = Math.min(summary.length, RECEIPT_SUMMARY_BYTES)
  let bounded = summary
  while (Buffer.byteLength(JSON.stringify(bounded)) > RECEIPT_SUMMARY_BYTES) {
    limit = Math.floor((limit * SUMMARY_SHRINK_NUMERATOR) / SUMMARY_SHRINK_DENOMINATOR)
    bounded = excerpt(summary, limit)
  }
  return bounded
}

export { assertAcceptedReceipt, parseIntegrationDecision, validReceipt }
