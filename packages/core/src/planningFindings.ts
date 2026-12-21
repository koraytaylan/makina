/** Planning review findings: the blocking-severity grammar, the non-acceptance signals and the parse of a review's findings. */
import { errorMessage } from "./errorMessage.ts"
import {
  ACCEPT_DECISION,
  NEGATION,
  SEVERITY_ALTERNATION,
  statesNonAcceptance,
} from "./planningReviewWords.ts"
import type { PlanBrief } from "./planningTypes.ts"
import { isPlainRecord } from "./record.ts"
import { structuredReply } from "./structuredReply.ts"
import { replySignals } from "./verdict.ts"

// Case-insensitive prefix: reject, rejects, rejected and rejection all record a rejection.
const REJECT_DECISION = /\breject/iu
// A negation within two words before an accept ("would not ACCEPT", "can't really accept")
// withholds acceptance; "acceptance" is excluded so "nothing blocks acceptance" stays neutral.
const NEGATED_ACCEPT = new RegExp(
  `\\b(?:${NEGATION.source})\\s+(?:\\w+\\s+){0,2}accept(?!ance)`,
  "iu",
)
// The words a decision accepts in, and those a review's own status also ends well in.
const ACCEPTING_WORDS = /accept|accepted|approve|approved|ok|pass|passed|lgtm|yes/u.source
const FINISHED_WORDS = /complete|completed|done/u.source
// A negation within two words before one of those words ("not approved", "not yet done").
const NEGATED_ACCEPTING = new RegExp(
  `\\b(?:${NEGATION.source})\\s+(?:\\w+\\s+){0,2}(?:${ACCEPTING_WORDS}|${FINISHED_WORDS})\\b`,
  "iu",
)
/** Finding severities that block planning acceptance. */
const BLOCKING_SEVERITY_VALUES = ["medium", "high", "critical"] as const
type BlockingSeverity = (typeof BLOCKING_SEVERITY_VALUES)[number]
const isBlockingSeverity = (value: unknown): value is BlockingSeverity =>
  (BLOCKING_SEVERITY_VALUES as readonly unknown[]).includes(value)
// A severity used as a finding label ("(high)", "major:", "severity: medium") records a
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

/** A review budget ran out: `plain` says what the last review still found, without its reply's shape. */
class PlanningBudgetError extends Error {
  readonly plain: string

  constructor(message: string, plain: string) {
    super(message)
    this.plain = plain
  }
}

/** What a planning's failure says of itself in plain words. */
function planningCause(error: unknown): string {
  if (error instanceof PlanningBudgetError) {
    return error.plain
  }
  return errorMessage(error)
}

/** The messages of `findings`, one after another. */
function findingMessages(findings: readonly PlanningFinding[]): string {
  return findings.map((finding) => finding.message).join(" ")
}

/** Whether review text states a rejection, a negated accept, or a severity-labeled finding. */
function nonAcceptanceSignal(text: string): boolean {
  return REJECT_DECISION.test(text) || NEGATED_ACCEPT.test(text) || LABELED_SEVERITY.test(text)
}

/**
 * Whether text states an explicit ACCEPT that is not negated, and no rejection or
 * severity-labeled finding.
 */
function explicitAcceptance(text: string): boolean {
  return ACCEPT_DECISION.test(text) && !nonAcceptanceSignal(text)
}

/** The fields a review states its decision in, wherever they stand in a reply. */
const DECISION_KEYS = ["decision", "verdict", "approved", "accepted"] as const

/** Text that opens with one of `words`, after its markers and an optional "to" or "I". */
function openingWith(words: string): RegExp {
  return new RegExp(`^\\W*(?:(?:to|I)\\s+)?(?:${words})\\b`, "iu")
}
const ACCEPTING_VALUE = openingWith(ACCEPTING_WORDS)
const FINISHED_VALUE = openingWith(`${ACCEPTING_WORDS}|${FINISHED_WORDS}`)

/**
 * Whether a decision's value accepts: `true`, or text that holds the `ACCEPT` token or opens with
 * an accepting word ("Approved", "ok", "to accept the plan") and holds no rejection, negated
 * acceptance or severity label. Any other value withholds acceptance.
 */
function acceptingDecision(value: unknown, opening = ACCEPTING_VALUE): boolean {
  if (typeof value !== "string") {
    return value === true
  }
  return (
    (ACCEPT_DECISION.test(value) || opening.test(value)) &&
    !nonAcceptanceSignal(value) &&
    !NEGATED_ACCEPTING.test(value)
  )
}

/** Pattern text that matches lower-case pattern text in any case, where a flag would reach too far. */
function anyCase(pattern: string): string {
  return pattern.replaceAll(/[a-z]/gu, (letter) => `[${letter}${letter.toUpperCase()}]`)
}

/** A decision field that does not accept, in an object of any shape or in a block that does not parse. */
const WITHHELD_DECISION = {
  direct: (record: Record<string, unknown>) =>
    DECISION_KEYS.some((key) => Object.hasOwn(record, key) && !acceptingDecision(record[key])),
  patterns: [
    new RegExp(
      `"(?:${DECISION_KEYS.join("|")})"\\s*:(?!\\s*(?:true\\b|"[^"]*${ACCEPT_DECISION.source}|"[^\\w"]*(?:${anyCase("(?:to|i)")}\\s+)?(?:${anyCase(ACCEPTING_WORDS)})\\b))`,
      "u",
    ),
  ],
}

/**
 * Whether a review reply withholds acceptance anywhere but in its payload's own text: a decision
 * field that does not accept, in any JSON block and at any depth, or a rejecting decision in the
 * reviewer's words around the blocks.
 */
function withholdsAcceptance(reply: string): boolean {
  return replySignals(reply, WITHHELD_DECISION) || statesNonAcceptance(reply)
}

/**
 * Whether review fields outside `findings` signal non-acceptance: a rejection, a
 * negated accept, a severity-labeled finding, a `status` that does not accept, or any
 * non-empty array (such as off-schema `issues`). Absent fields, as in the canonical
 * `{"findings":[]}`, do not. A `status` is a decision only here, as a field of the review
 * itself, where "complete" and "done" accept too; a plan, a task and a finding have their own.
 */
function rejectsOutsideFindings(rest: Record<string, unknown>): boolean {
  return (
    nonAcceptanceSignal(JSON.stringify(rest)) ||
    hasNonEmptyArray(rest) ||
    (Object.hasOwn(rest, "status") && !acceptingDecision(rest.status, FINISHED_VALUE))
  )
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
 * loop. A review with no blocking finding is acceptance only when nothing else in the reply
 * withholds it: no other field's text, no decision field and no rejecting decision in the words
 * around the payload. A low observation's message is never read, since it may quote the plan. So
 * a valid `{"decision":"REJECT","findings":[]}` goes to format correction, whose evidence rules
 * keep the rejection or fail closed.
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
  if (blocking.length === 0 && (rejectsOutsideFindings(rest) || withholdsAcceptance(text))) {
    throw new Error("planning review rejected without a findings entry")
  }
  return blocking
}

export {
  explicitAcceptance,
  findingMessages,
  isBlockingSeverity,
  PlanningBudgetError,
  type PlanningFinding,
  planningCause,
  planningFindings,
  rejectsOutsideFindings,
  validPlanningFinding,
  withholdsAcceptance,
}
