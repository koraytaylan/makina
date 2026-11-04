/** Planning review findings: the blocking-severity grammar, the non-acceptance signals and the parse of a review's findings. */
import type { PlanBrief } from "./planningTypes.ts"
import { isPlainRecord } from "./record.ts"
import { structuredReply } from "./structuredReply.ts"

// Case-insensitive prefix: reject, rejects, rejected and rejection all record a rejection.
const REJECT_DECISION = /\breject/iu
const ACCEPT_DECISION = /\bACCEPT\b/u
// A negation within two words before an accept ("would not ACCEPT", "can't really accept")
// withholds acceptance; "acceptance" is excluded so "nothing blocks acceptance" stays neutral.
const NEGATED_ACCEPT =
  /\b(?:not|never|no|cannot|cant|wont|dont|\w+n['\u2019]t|unable\s+to)\s+(?:\w+\s+){0,2}accept(?!ance)/iu
/** Finding severities that block planning acceptance. */
const BLOCKING_SEVERITY_VALUES = ["medium", "high", "critical"] as const
type BlockingSeverity = (typeof BLOCKING_SEVERITY_VALUES)[number]
const isBlockingSeverity = (value: unknown): value is BlockingSeverity =>
  (BLOCKING_SEVERITY_VALUES as readonly unknown[]).includes(value)
const SEVERITY_ALTERNATION = `(?:${BLOCKING_SEVERITY_VALUES.join("|")})`
// A severity used as a finding label ("(high)", "critical:", "severity: medium") records a
// finding; bare mentions such as "no medium-or-higher findings" do not.
const LABELED_SEVERITY = new RegExp(
  `[([]\\s*${SEVERITY_ALTERNATION}\\s*[)\\]]|\\b${SEVERITY_ALTERNATION}\\s*:|\\bseverity\\W{0,3}${SEVERITY_ALTERNATION}\\b`,
  "iu",
)

interface PlanningFinding {
  severity: BlockingSeverity
  plan: string
  message: string
}

/** Whether review text states a rejection, a negated accept, or a severity-labeled finding. */
function nonAcceptanceSignal(text: string): boolean {
  return REJECT_DECISION.test(text) || NEGATED_ACCEPT.test(text) || LABELED_SEVERITY.test(text)
}

/**
 * Whether review fields outside `findings` signal non-acceptance: a rejection, a
 * negated accept, a severity-labeled finding, or any non-empty array (such as
 * off-schema `issues`). Absent fields, as in the canonical `{"findings":[]}`, do not.
 */
function rejectsOutsideFindings(rest: Record<string, unknown>): boolean {
  return nonAcceptanceSignal(JSON.stringify(rest)) || hasNonEmptyArray(rest)
}

/** Whether any review field outside findings is a non-empty array (such as off-schema issues). */
function hasNonEmptyArray(rest: Record<string, unknown>): boolean {
  return Object.values(rest).some((value) => Array.isArray(value) && value.length > 0)
}

/** Whether one raw finding already passes {@link planningFindings} validation. */
function validPlanningFinding(finding: unknown, plans: PlanBrief[]): boolean {
  if (!isPlainRecord(finding)) {
    return false
  }
  if (finding.severity === "low") {
    return true
  }
  return (
    isBlockingSeverity(finding.severity) &&
    plans.some((plan) => plan.slug === finding.plan) &&
    typeof finding.message === "string" &&
    finding.message.trim() !== ""
  )
}

/**
 * Fail closed on malformed review output; low-severity observations never enter the fix
 * loop. A review with no blocking finding is acceptance only when its other fields carry
 * no non-acceptance signal, so a valid `{"decision":"REJECT","findings":[]}` goes to
 * format correction, whose evidence rules keep the rejection or fail closed.
 */
function planningFindings(text: string, plans: PlanBrief[]): PlanningFinding[] {
  const parsed = structuredReply(text)
  if (!(parsed && Array.isArray(parsed.findings))) {
    throw new Error("review must return a findings array")
  }
  const { findings, ...rest } = parsed
  const blocking = (findings as unknown[]).flatMap((raw: unknown) => {
    if (!validPlanningFinding(raw, plans)) {
      throw new Error("invalid planning finding severity, plan or evidence")
    }
    if ((raw as Record<string, unknown>).severity === "low") {
      return []
    }
    return [raw as PlanningFinding]
  })
  if (blocking.length === 0 && rejectsOutsideFindings(rest)) {
    throw new Error("planning review rejected without a findings entry")
  }
  return blocking
}

export {
  ACCEPT_DECISION,
  isBlockingSeverity,
  nonAcceptanceSignal,
  type PlanningFinding,
  planningFindings,
  rejectsOutsideFindings,
  validPlanningFinding,
}
