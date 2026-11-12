/** Parsing and judgement of repair worker replies, and the evidence a format correction must preserve. */
import { isDeepStrictEqual } from "node:util"
import { parseDeveloperReport } from "./developerReport.ts"
import { parseJsonText } from "./jsonSpans.ts"
import { planDirectoryPattern } from "./patterns.ts"
import { isOptionalString, isPlainRecord } from "./record.ts"
import type { RepairRole } from "./repairRoles.ts"
import { structuredReply } from "./structuredReply.ts"
import type { Finding, Verdict } from "./types.ts"
import { parseVerdict } from "./verdict.ts"

const INVALID_REPAIR_REPORT =
  "Invalid repair report: return one JSON object with status, summary, attempted, reason, and failed; preserve all diagnostics, with none missing or contradictory."

function reportFormatIssue(
  role: Exclude<RepairRole, "orchestrator">,
  reply: string,
): string | undefined {
  if (role === "architect") {
    if (parseDeveloperReport(reply)) {
      return undefined
    }
    return INVALID_REPAIR_REPORT
  }
  const parsed = parseReview(reply)
  if (!parsed) {
    return "Invalid review JSON: return one unambiguous verdict object."
  }
  if (parsed.verdict.verdict === "REJECT") {
    return undefined
  }
  return reviewProofIssue(parsed.review)
}

/** The reviewer's structured reply and its verdict, parsed together so one implies the other. */
function parseReview(
  reply: string,
): { review: Record<string, unknown>; verdict: Verdict } | undefined {
  const review = structuredReply(reply)
  let choice: Verdict | null
  if (review) {
    choice = parseVerdict(JSON.stringify(review))
  } else {
    choice = null
  }
  const verdict = choice
  if (review && verdict) {
    return { review, verdict }
  }
  return undefined
}

function reviewProofIssue(review: Record<string, unknown>): string | undefined {
  if (reviewProofs(review)) {
    return undefined
  }
  if (Array.isArray(review.checks)) {
    const index = review.checks.findIndex(
      // Only an observed integer exit code can disagree with its expectation; a missing
      // or malformed one falls through to the schema message naming `integer exitCode`.
      (check) =>
        isPlainRecord(check) &&
        Number.isInteger(check.exitCode) &&
        check.exitCode !== (check.expectedExitCode ?? 0),
    )
    if (index >= 0) {
      return `checks[${index}] has exitCode different from expectedExitCode (default 0); declare intentional negative-test expectedExitCode as a JSON field, not inside output`
    }
  }
  return "targets must be nonempty plan slugs and checks must contain command, integer exitCode, optional matching expectedExitCode, and output"
}

/** A formatting retry cannot rewrite the verdict, targets, findings, or observed command results. */
function sameReviewEvidence(original: string, corrected: string): boolean {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!(before && after)) {
    return false
  }
  return isDeepStrictEqual(before, after) || sameAnnotatedProofs(before, after)
}

/** A reviewer-authored expectation inside a check's `note`, never inside the command's output. */
const EXPECTED_EXIT_ANNOTATION = /\bexpectedExitCode\s*[:=]\s*(-?\d+)\b/u

/** The only fields a format correction may add to an architect report: empty, evidence-free defaults. */
const FORMAT_ONLY_ARCHITECT_DEFAULTS: Readonly<Record<string, unknown>> = { reason: "", failed: [] }

/**
 * A formatting retry keeps the worker's own decision and evidence: the original must already
 * carry a status, which may only be spelled as {@link correctedStatus} gives it, every other
 * original field survives (attempted objects may only be serialized),
 * and nothing new is added except the empty `reason`/`failed` defaults, so a correction can never
 * fabricate a status, a blocker, or new failure evidence.
 */
function sameArchitectEvidence(original: string, corrected: string): boolean {
  const before = structuredReply(original)
  const after = structuredReply(corrected)
  if (!(before && after)) {
    return false
  }
  const status = correctedStatus(before.status)
  if (status === undefined || after.status !== status) {
    return false
  }
  const preserved = Object.entries(before).every(([key, value]) => {
    if (key === "status") {
      return true
    }
    if (key === "attempted") {
      return sameAttemptedEvidence(value, after[key])
    }
    return isDeepStrictEqual(value, after[key])
  })
  return (
    preserved &&
    Object.keys(after)
      .filter((key) => !Object.hasOwn(before, key))
      .every(
        (key) =>
          Object.hasOwn(FORMAT_ONLY_ARCHITECT_DEFAULTS, key) &&
          isDeepStrictEqual(after[key], FORMAT_ONLY_ARCHITECT_DEFAULTS[key]),
      )
  )
}

/**
 * The status a format correction must give a report whose original status is `status`:
 * that status when valid, `COMPLETE` for another spelling of it, and `FAILED` for any other
 * word such as `blocked`, since only a completion claim may ever be accepted; undefined when
 * the original states no status, which a correction may not invent.
 */
function correctedStatus(status: unknown): "COMPLETE" | "FAILED" | undefined {
  if (typeof status !== "string" || status.trim() === "") {
    return undefined
  }
  if (status.trim().toUpperCase() === "COMPLETE") {
    return "COMPLETE"
  }
  return "FAILED"
}

function sameAttemptedEvidence(before: unknown, after: unknown): boolean {
  if (!(Array.isArray(before) && Array.isArray(after)) || before.length !== after.length) {
    return false
  }
  return before.every((entry: unknown, index) => {
    if (isDeepStrictEqual(entry, after[index])) {
      return true
    }
    if (!isPlainRecord(entry) || typeof after[index] !== "string") {
      return false
    }
    return isDeepStrictEqual(entry, parseJsonText(after[index]))
  })
}

function sameAnnotatedProofs(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): boolean {
  if (!(Array.isArray(before.checks) && Array.isArray(after.checks))) {
    return false
  }
  const normalized = before.checks.map((proof: unknown) => {
    if (!isPlainRecord(proof)) {
      return proof
    }
    if (proof.expectedExitCode !== undefined || typeof proof.note !== "string") {
      return proof
    }
    const expected = EXPECTED_EXIT_ANNOTATION.exec(proof.note)?.[1]
    if (expected === undefined) {
      return proof
    }
    return { ...proof, expectedExitCode: Number(expected) }
  })
  return isDeepStrictEqual({ ...before, checks: normalized }, after)
}

function reviewProofs(value: Record<string, unknown>): boolean {
  return (
    Array.isArray(value.targets) &&
    value.targets.length > 0 &&
    value.targets.every(
      (target) => typeof target === "string" && planDirectoryPattern.test(target),
    ) &&
    Array.isArray(value.checks) &&
    value.checks.length > 0 &&
    value.checks.every((proof: unknown) => {
      if (!isPlainRecord(proof)) {
        return false
      }
      return (
        typeof proof.command === "string" &&
        proof.command.trim() !== "" &&
        Number.isInteger(proof.exitCode) &&
        proof.exitCode === (proof.expectedExitCode ?? 0) &&
        typeof proof.output === "string" &&
        isOptionalString(proof.note)
      )
    })
  )
}

/** An independent review's judgement: repeat the review, reject the repair, or accept the claimed targets. */
type ReviewJudgement =
  | { kind: "again"; evidence: string }
  | { kind: "reject"; evidence: string; findings: string[] }
  | { kind: "accept"; claimed: string[] }

/** One reviewer finding as the question the user answers when the repair cannot close: its fix, if any, is proposed. */
function findingQuestion(finding: Finding): string {
  let where = ""
  if (finding.file) {
    where = ` in ${finding.file}`
  }
  let fix = ""
  if (finding.fix) {
    fix = ` Proposed fix: ${finding.fix}`
  }
  return `${finding.title}${where}.${fix} Apply it, or answer differently?`
}

/**
 * Judge an independent review reply against the host-required targets: a format failure
 * repeats the review (`again`), a non-ACCEPT verdict rejects the repair with its findings as
 * questions, and an ACCEPT with valid proofs naming every required target yields the targets it claims.
 */
function judgeReview(reply: string, required: readonly string[]): ReviewJudgement {
  const parsed = parseReview(reply)
  // A reviewer's format error leaves the repair untouched, so only the review is repeated.
  if (!parsed) {
    return { kind: "again", evidence: `Invalid independent review report.\n${reply}` }
  }
  const { review, verdict } = parsed
  if (verdict.verdict !== "ACCEPT") {
    return {
      kind: "reject",
      evidence: `Independent review did not accept:\n${reply}`,
      findings: verdict.findings.map(findingQuestion),
    }
  }
  if (!reviewProofs(review)) {
    return {
      kind: "again",
      evidence: `Reviewer acceptance has no valid targeted-plan proof record: ${reviewProofIssue(review)}.\n${reply}`,
    }
  }
  const claimed = [...new Set(review.targets as string[])]
  const omitted = required.filter((target) => !claimed.includes(target))
  if (omitted.length > 0) {
    return {
      kind: "again",
      evidence: `Independent review omitted host-required targets ${omitted.join(", ")}; every plan the repair was admitted for must be independently reviewed and is verified by the host regardless of the reviewer's targets.\n${reply}`,
    }
  }
  return { kind: "accept", claimed }
}

export {
  INVALID_REPAIR_REPORT,
  judgeReview,
  reportFormatIssue,
  sameArchitectEvidence,
  sameReviewEvidence,
}
