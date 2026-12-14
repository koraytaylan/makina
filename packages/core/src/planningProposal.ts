/** The structured discovery proposal and the fail-closed parse of a discovery architect's reply. */
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { jsonSpans } from "./jsonSpans.ts"
import { numberPlanBriefs, planBrief, validatePlanningSlug } from "./planningBriefs.ts"
import {
  characterCount,
  MAX_DECISION_HEADER_CHARACTERS,
  MAX_DECISION_OPTION_CHARACTERS,
  MAX_DECISION_OPTIONS,
  MAX_DECISION_QUESTION_CHARACTERS,
  MAX_PLANNING_DECISIONS,
  MIN_DECISION_OPTIONS,
  type PlanningQuestion,
} from "./planningQuestion.ts"
import type { PlanBrief } from "./planningTypes.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"
import { structuredReply } from "./structuredReply.ts"

/** The keys a proposal may carry; any other key is refused. */
const PROPOSAL_KEYS: ReadonlySet<string> = new Set(["rejected", "slug", "plans", "decisions"])
/** The exact keys of one decision. */
const DECISION_KEYS: ReadonlySet<string> = new Set(["question", "header", "options", "recommended"])
/** The exact keys of one proposed plan brief. */
const BRIEF_KEYS: ReadonlySet<string> = new Set(["slug", "objective", "dependsOn"])
/** The most plans one discovery proposal may list. */
const MAX_PROPOSED_PLANS = 20
/** The longest objective of one proposed plan, in characters. */
const MAX_PROPOSED_OBJECTIVE_CHARACTERS = 4000

/** How a discovery replies: prose for the invoking model by default, or the structured JSON contract. */
interface DiscoveryOptions {
  readonly format?: "structured"
  /** When true, discovery format correction rejects non-empty `decisions` arrays as well. */
  readonly forbidDecisions?: boolean
}

/** A parsed discovery reply: a declined goal, or the batch slug, plan briefs and open decisions. */
type DiscoveryProposal =
  | { readonly kind: "rejected"; readonly reason: string }
  | {
      readonly kind: "proposal"
      readonly slug: string
      readonly plans: readonly PlanBrief[]
      readonly decisions: readonly PlanningQuestion[]
    }

/** A bounded, nonempty string field, or a thrown error naming it. */
function boundedText(value: unknown, field: string, limit: number): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a nonempty string`)
  }
  if (characterCount(value) > limit) {
    throw new Error(`${field} must be at most ${limit} characters`)
  }
  return value
}

function refuseUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  owner: string,
): void {
  const unknown = Object.keys(record).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    throw new Error(`${owner} has unknown key(s) ${unknown.join(", ")}`)
  }
}

function decision(raw: unknown, index: number): PlanningQuestion {
  const owner = `decision ${index + 1}`
  if (!isPlainRecord(raw)) {
    throw new Error(`${owner} must be an object`)
  }
  refuseUnknownKeys(raw, DECISION_KEYS, owner)
  const question = boundedText(raw.question, `${owner} question`, MAX_DECISION_QUESTION_CHARACTERS)
  const header = boundedText(raw.header, `${owner} header`, MAX_DECISION_HEADER_CHARACTERS)
  const { options, recommended } = raw
  if (
    !Array.isArray(options) ||
    options.length < MIN_DECISION_OPTIONS ||
    options.length > MAX_DECISION_OPTIONS
  ) {
    throw new Error(
      `${owner} options must list ${MIN_DECISION_OPTIONS} to ${MAX_DECISION_OPTIONS} labels`,
    )
  }
  const labels = options.map((option: unknown, at) =>
    boundedText(option, `${owner} option ${at + 1}`, MAX_DECISION_OPTION_CHARACTERS),
  )
  if (new Set(labels).size !== labels.length) {
    throw new Error(`${owner} options must not repeat a label`)
  }
  if (!isNonNegativeSafeInteger(recommended) || recommended >= labels.length) {
    throw new Error(`${owner} recommended must index one of its options`)
  }
  return { question, header, options: labels, recommended }
}

/** Validated plan briefs; dependencies outside the batch are left for authoring to resolve. */
function proposedPlans(raw: unknown): PlanBrief[] {
  if (!Array.isArray(raw)) {
    throw new Error("plans must be an array of plan briefs")
  }
  if (raw.length > MAX_PROPOSED_PLANS) {
    throw new Error(`plans must list at most ${MAX_PROPOSED_PLANS} entries`)
  }
  const briefs = raw.map((entry: unknown, index) => {
    const brief = planBrief(entry, index)
    refuseUnknownKeys(entry as Record<string, unknown>, BRIEF_KEYS, `plan ${index + 1}`)
    boundedText(brief.objective, `plan ${brief.slug} objective`, MAX_PROPOSED_OBJECTIVE_CHARACTERS)
    return brief
  })
  const proposed = new Set(briefs.map((brief) => brief.slug))
  const external = briefs.flatMap((brief) =>
    brief.dependsOn.filter((dependency) => !proposed.has(dependency)),
  )
  // Uniqueness and cycles are checked now; numbering is authoring's, against the real reservations.
  numberPlanBriefs(briefs, external)
  return briefs
}

function proposalOf(record: Record<string, unknown>): DiscoveryProposal {
  refuseUnknownKeys(record, PROPOSAL_KEYS, "discovery proposal")
  if (record.rejected !== undefined) {
    if (typeof record.rejected !== "string" || record.rejected.trim() === "") {
      throw new Error("rejected must be a nonempty reason")
    }
    return { kind: "rejected", reason: excerpt(record.rejected, MAX_ROLE_SUMMARY_CHARACTERS) }
  }
  if (typeof record.slug !== "string") {
    throw new Error("slug must be a string")
  }
  validatePlanningSlug(record.slug)
  const plans = proposedPlans(record.plans)
  const { decisions } = record
  if (!Array.isArray(decisions)) {
    throw new Error("decisions must be an array")
  }
  if (decisions.length > MAX_PLANNING_DECISIONS) {
    throw new Error(`decisions must list at most ${MAX_PLANNING_DECISIONS} entries`)
  }
  return { kind: "proposal", slug: record.slug, plans, decisions: decisions.map(decision) }
}

/**
 * Parse one discovery reply under the structured contract. Anything but exactly one JSON object
 * of the contract's shape fails closed, so no branch, authoring or question follows it.
 * @throws {Error} Naming the offending field, prefixed with what was being parsed.
 */
function parseDiscoveryProposal(reply: string): DiscoveryProposal {
  const record = structuredReply(reply)
  if (!record) {
    throw new Error("discovery reply is not exactly one JSON object")
  }
  try {
    return proposalOf(record)
  } catch (error) {
    throw new Error(`discovery proposal is invalid: ${errorMessage(error)}`, { cause: error })
  }
}

/** Why a structured discovery reply does not parse, or undefined when it does. */
function proposalFormatIssue(reply: string): string | undefined {
  try {
    parseDiscoveryProposal(reply)
    return undefined
  } catch (error) {
    return errorMessage(error)
  }
}

/** Whether any top-level JSON object of `reply` declines the goal, parseable as a whole or not. */
function declaresRejection(reply: string): boolean {
  return jsonSpans(reply).some(([start, end]) =>
    Boolean(structuredReply(reply.slice(start, end))?.rejected),
  )
}

export type { DiscoveryOptions, DiscoveryProposal }
export {
  declaresRejection,
  MAX_PROPOSED_OBJECTIVE_CHARACTERS,
  MAX_PROPOSED_PLANS,
  parseDiscoveryProposal,
  proposalFormatIssue,
}
