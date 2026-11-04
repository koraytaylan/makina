/** Format correction of a planning review: the host evidence that a correction only reformats the original decision and findings. */
import { isDeepStrictEqual } from "node:util"
import { errorMessage } from "./errorMessage.ts"
import { jsonSpans } from "./jsonSpans.ts"
import {
  ACCEPT_DECISION,
  isBlockingSeverity,
  nonAcceptanceSignal,
  planningFindings,
  rejectsOutsideFindings,
  validPlanningFinding,
} from "./planningFindings.ts"
import type { PlanBrief } from "./planningTypes.ts"
import { isPlainRecord } from "./record.ts"
import { structuredReply } from "./structuredReply.ts"

// Fields a format correction may repair on an otherwise preserved invalid finding.
const CORRECTABLE_FINDING_KEYS = new Set(["severity", "plan"])

function reviewFormatIssue(reply: string, plans: PlanBrief[]): string | undefined {
  try {
    planningFindings(reply, plans)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

const DISCARDED_REJECTION = "planning review format correction discarded a rejection"
const CHANGED_REVIEW = "planning review format correction changed existing decision or findings"

/**
 * Whether unrecorded review text may be corrected to zero findings: it must state an
 * explicit ACCEPT that is not negated, and no rejection or severity-labeled finding.
 */
function explicitAcceptance(text: string): boolean {
  return ACCEPT_DECISION.test(text) && !nonAcceptanceSignal(text)
}

/**
 * Whether a parsed review value is present and non-empty: a non-blank string, a
 * non-empty array or object, `true`, or any number.
 */
function hasContent(value: unknown): boolean {
  if (value === undefined || value === null || value === false) {
    return false
  }
  if (typeof value === "string") {
    return value.trim() !== ""
  }
  if (Array.isArray(value)) {
    return value.length > 0
  }
  if (typeof value === "object") {
    return Object.keys(value).length > 0
  }
  return true
}

/**
 * Whether a parsed original review, outside its findings array, explicitly accepts:
 * an ACCEPT decision with no REJECT or severity-labeled finding, no non-empty array
 * (such as off-schema `issues`), and no present non-array `findings` value.
 */
function parsedAcceptance(before: Record<string, unknown>): boolean {
  const { findings, ...rest } = before
  return (
    ACCEPT_DECISION.test(JSON.stringify(rest)) &&
    !rejectsOutsideFindings(rest) &&
    (Array.isArray(findings) || !hasContent(findings))
  )
}

/**
 * Whether a corrected finding faithfully repairs an invalid original: same message and
 * every other field, a blocking severity (unchanged when the original was already
 * blocking) and an assigned plan. A bare string finding becomes the message.
 */
function faithfulRepair(raw: unknown, corrected: unknown, plans: PlanBrief[]): boolean {
  if (!isPlainRecord(corrected)) {
    return false
  }
  const after = corrected
  let before: Record<string, unknown>
  if (typeof raw === "string") {
    before = { message: raw }
  } else if (isPlainRecord(raw)) {
    before = raw
  } else {
    return false
  }
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const preserved = [...keys].every(
    (key) => CORRECTABLE_FINDING_KEYS.has(key) || isDeepStrictEqual(before[key], after[key]),
  )
  let keepsSeverity: boolean
  if (isBlockingSeverity(before.severity)) {
    keepsSeverity = after.severity === before.severity
  } else {
    keepsSeverity = isBlockingSeverity(after.severity)
  }
  return preserved && keepsSeverity && plans.some((plan) => plan.slug === after.plan)
}

/**
 * Require a corrected findings array to keep every original entry in order: valid
 * entries unchanged and invalid entries repaired only in severity and plan.
 */
function assertPreservedFindings(
  original: unknown[],
  corrected: unknown,
  plans: PlanBrief[],
): void {
  if (!Array.isArray(corrected) || corrected.length !== original.length) {
    throw new Error(CHANGED_REVIEW)
  }
  original.forEach((raw, index) => {
    let repaired: boolean
    if (validPlanningFinding(raw, plans)) {
      repaired = isDeepStrictEqual(raw, corrected[index])
    } else {
      repaired = faithfulRepair(raw, corrected[index], plans)
    }
    if (!repaired) {
      throw new Error(CHANGED_REVIEW)
    }
  })
}

/** Count corrected findings that block acceptance. */
function blockingCount(findings: unknown): number {
  if (!Array.isArray(findings)) {
    return 0
  }
  return findings.filter((raw) => isPlainRecord(raw) && isBlockingSeverity(raw.severity)).length
}

/**
 * Host-enforced evidence that a format correction only reformatted the original
 * review: no decision, field or finding may change except repairs of invalid finding
 * severity labels or plan slugs, and a correction to zero blocking findings requires
 * an original that explicitly accepted. Ambiguous originals fail closed.
 */
function assertReviewEvidence(original: string, corrected: string, plans: PlanBrief[]): void {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!before) {
    const candidates = jsonSpans(original).some(([start, end]) =>
      structuredReply(original.slice(start, end)),
    )
    if (candidates) {
      throw new Error("ambiguous planning review cannot select a convenient payload")
    }
    if (blockingCount(after?.findings) === 0 && !explicitAcceptance(original)) {
      throw new Error(DISCARDED_REJECTION)
    }
    return
  }
  if (!after) {
    throw new Error(CHANGED_REVIEW)
  }
  const fieldsPreserved = Object.entries(before).every(
    ([key, value]) => key === "findings" || isDeepStrictEqual(value, after[key]),
  )
  if (!fieldsPreserved) {
    throw new Error(CHANGED_REVIEW)
  }
  if (Array.isArray(before.findings)) {
    assertPreservedFindings(before.findings, after.findings, plans)
  }
  // Preserved original findings already carry any blocking entries forward; only a
  // review without them must have explicitly accepted to end with none.
  if (blockingCount(after.findings) === 0 && !parsedAcceptance(before)) {
    throw new Error(DISCARDED_REJECTION)
  }
}

export { assertReviewEvidence, reviewFormatIssue }
