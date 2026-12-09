import { posix } from "node:path"
import { type JsonSpan, jsonSpans, parseJsonSpan, someNestedRecord } from "./jsonSpans.ts"
import { isPlainRecord } from "./record.ts"
import { LEADING_CURRENT_DIRECTORY_PATTERN } from "./touchClaims.ts"
import type { Finding, Severity, Verdict } from "./types.ts"
import { statesAnotherVerdict } from "./verdictStated.ts"

/** A finding's trailing `:12`, `:12:4` or `:12-20` locator, so findings group by file. */
const FINDING_LOCATOR_PATTERN = /:\d+(?:[-:]\d+)*$/u

/** A finding's trailing locator read as its line: `:12`, `:12:4` (line and column) or `:12-20` (a range). */
const FINDING_LINE_PATTERN = /:(?<line>\d+)(?:-(?<end>\d+))?(?::\d+)?$/u

/** What `posix.normalize` returns for an empty path, which names no file. */
const EMPTY_NORMALIZED_PATH = "."

/**
 * Off-contract reviewer severities that unambiguously escalate. "low" and any
 * other unknown value stay unset, which renders and blocks as a major finding:
 * an off-contract label must never demote a finding out of the fix loop.
 */
const SEVERITY_SYNONYMS: Readonly<Record<string, Severity>> = {
  blocker: "blocker",
  critical: "blocker",
  high: "blocker",
  major: "major",
  medium: "major",
  minor: "minor",
}

/** Normalize a reviewer severity case-insensitively; unknown values stay unset (blocking). */
function parseSeverity(value: unknown): Severity | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  const key = value.trim().toLowerCase()
  if (Object.hasOwn(SEVERITY_SYNONYMS, key)) {
    return SEVERITY_SYNONYMS[key]
  }
  return undefined
}

/** The first string value among `keys`, so a documented alias still reaches the finding. */
function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string") {
      return value
    }
  }
  return undefined
}

/** The string values among `keys`, one per line in key order, or undefined when there is none. */
function joinedStrings(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  const values = keys
    .map((key) => record[key])
    .filter((value): value is string => typeof value === "string")
  if (values.length === 0) {
    return undefined
  }
  return values.join("\n")
}

function parseFinding(item: unknown): Finding | null {
  let finding: Record<string, unknown>
  if (isPlainRecord(item)) {
    finding = item
  } else {
    finding = {}
  }
  // A finding named by `summary` is still a defect; refusing it would discard the verdict.
  const title = firstString(finding, ["title", "summary"])
  if (title === undefined || title.trim() === "") {
    return null
  }
  let file: string | undefined
  if (typeof finding.file === "string") {
    ;({ file } = finding)
  }
  let fix: string | undefined
  if (typeof finding.fix === "string") {
    ;({ fix } = finding)
  }
  let restates: string | undefined
  if (typeof finding.restates === "string" && finding.restates.trim() !== "") {
    restates = finding.restates.trim()
  }
  return {
    title,
    severity: parseSeverity(finding.severity),
    file,
    // Reviewers following prose sometimes name the evidence key "evidence" or "detail", or give
    // both; keep every one rather than silently dropping what the fixer must act on.
    note: joinedStrings(finding, ["note", "evidence", "detail"]),
    fix,
    // Only an explicit true routes to a plan amendment; any other value is an ordinary finding.
    ...(finding.planRecord === true && { planRecord: true }),
    ...(restates !== undefined && { restates }),
  }
}

/**
 * The ledger entries a verdict retires, named by id. An off-schema list is refused rather than
 * coerced, so a class the reviewer meant to close is never retired by accident.
 * @returns The ids, or undefined when the verdict names none.
 */
function parseResolved(raw: Record<string, unknown>): string[] | undefined | null {
  const { resolved } = raw
  if (resolved === undefined) {
    return undefined
  }
  if (!Array.isArray(resolved)) {
    return null
  }
  if (!resolved.every((id) => typeof id === "string" && id.trim() !== "")) {
    return null
  }
  return resolved as string[]
}

function coerce(raw: unknown): Verdict | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  const { verdict } = raw
  if (verdict !== "ACCEPT" && verdict !== "REJECT") {
    return null
  }
  const findingsRaw = raw.findings
  if (findingsRaw !== undefined && !Array.isArray(findingsRaw)) {
    return null
  }
  let findings: Finding[] = []
  if (Array.isArray(findingsRaw)) {
    const parsed = findingsRaw.map(parseFinding)
    if (parsed.some((finding) => finding === null)) {
      return null
    }
    findings = parsed as Finding[]
  }
  const resolved = parseResolved(raw)
  if (resolved === null) {
    return null
  }
  // Findings are authoritative: a contradictory ACCEPT must never land or
  // lose the defects that the next fix pass needs.
  let choice: "ACCEPT" | "REJECT"
  if (findings.length > 0) {
    choice = "REJECT"
  } else {
    choice = verdict
  }
  return { verdict: choice, findings, ...(resolved && { resolved }) }
}

/** Textual verdict key, used to recognize a malformed (unparseable) verdict block. */
const VERDICT_KEY_PATTERN = /"verdict"\s*:/u

/** Textual rejection signals, used to recognize a malformed (unparseable) rejection block. */
const REJECTION_TEXT_PATTERNS: readonly RegExp[] = [
  /"verdict"\s*:\s*"REJECT"/u,
  /"findings"\s*:\s*\[\s*\{/u,
]

/** A decision a reply may signal: what names it in one parsed object, and in a block that does not parse. */
interface DecisionSignal {
  direct: (record: Record<string, unknown>) => boolean
  patterns: readonly RegExp[]
}

/** Whether one object itself names a REJECT verdict or a non-empty findings list. */
function directRejection(record: Record<string, unknown>): boolean {
  return (
    record.verdict === "REJECT" || (Array.isArray(record.findings) && record.findings.length > 0)
  )
}

/** A rejection: a REJECT verdict or a non-empty findings list. */
const REJECTION: DecisionSignal = { direct: directRejection, patterns: REJECTION_TEXT_PATTERNS }

/**
 * Whether one balanced span carries a decision's signal: a parseable span is walked at any depth,
 * regardless of whether the rest of its shape is valid, so a decision wrapped in another object
 * (`{"review":{"verdict":"REJECT"}}`) still counts; an unparseable one is checked textually, so a
 * malformed block still counts too.
 */
function spanSignals(text: string, span: JsonSpan, signal: DecisionSignal): boolean {
  const raw = parseJsonSpan(text, span)
  if (raw !== undefined) {
    return someNestedRecord(raw, signal.direct)
  }
  const source = text.slice(span[0], span[1])
  return signal.patterns.some((pattern) => pattern.test(source))
}

/**
 * Whether prose outside the balanced spans after `index` names a verdict, which
 * marks a truncated or unbalanced final decision such as a trailing `{"verdict":`.
 */
function trailingVerdictFragment(text: string, spans: JsonSpan[], index: number): boolean {
  for (let next = index + 1; next <= spans.length; next += 1) {
    let choice2: number
    if (next < spans.length) {
      ;[choice2] = spans[next]
    } else {
      choice2 = text.length
    }
    const gap = text.slice(spans[next - 1][1], choice2)
    if (VERDICT_KEY_PATTERN.test(gap)) {
      return true
    }
  }
  return false
}

/**
 * Parse a review verdict out of a session reply. The last JSON block that has
 * a verdict key is authoritative, so an earlier quoted example cannot override
 * a malformed final decision, whether it is unparseable JSON, an invalid
 * verdict shape or an unbalanced trailing verdict fragment; unrelated JSON
 * objects are skipped. An ACCEPT never coexists with a rejection signal (a
 * REJECT verdict or reported findings, at any depth and even in a malformed
 * block) on either side of it or nested inside its own object, nor with another
 * verdict stated as a key and a value in a form this reader does not take: the
 * reply is ambiguous and fails closed, while an earlier ACCEPT may still give
 * way to a later REJECT.
 * Validated findings force REJECT even when the reviewer labels them ACCEPT.
 * A verdict may also name the review ledger entries it resolved, in `resolved`;
 * an off-schema list is refused, never coerced.
 * Returns null for an invalid or ambiguous authoritative verdict or when no
 * valid verdict is present.
 */
function parseVerdict(text: string): Verdict | null {
  return parseVerdictRecord(text)?.verdict ?? null
}

/**
 * Locate the authoritative verdict exactly as {@link parseVerdict} does and
 * also return its already-parsed JSON object, so callers validating extra
 * receipt fields need not rescan or re-parse the reply.
 */
function parseVerdictRecord(
  text: string,
): { verdict: Verdict; raw: Record<string, unknown> } | null {
  const spans = jsonSpans(text)
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const raw = parseJsonSpan(text, spans[i])
    let choice3: Verdict | null
    if (raw === undefined) {
      choice3 = null
    } else {
      choice3 = coerce(raw)
    }
    const verdict = choice3
    if (verdict) {
      if (ambiguous(text, spans, i, verdict)) {
        return null
      }
      return { verdict, raw: raw as Record<string, unknown> }
    }
    // Any span that names a verdict but does not give a valid one (unparseable
    // JSON, an invalid top-level shape, or a nested key such as
    // `{"review":{"verdict":"REJECT"}}`) is an unrecognized final decision:
    // fail closed instead of falling back to an earlier quoted verdict.
    // Unrelated spans are skipped.
    if (VERDICT_KEY_PATTERN.test(text.slice(spans[i][0], spans[i][1]))) {
      return null
    }
  }
  return null
}

/**
 * Whether the last valid verdict at `index` is ambiguous: a verdict fragment
 * follows it, or an ACCEPT is contradicted by a rejection signal in any span or
 * by another verdict the reply states as a key and a value, in a form no reader
 * takes ({@link statesAnotherVerdict}).
 * The ACCEPT's own span is included safely: coerce already guarantees its root
 * names ACCEPT with no findings, so only a nested REJECT or findings list in it
 * can trigger. Later spans that name a verdict never reach here (they return
 * earlier), so only a later verdict-less findings list adds a signal.
 */
function ambiguous(text: string, spans: JsonSpan[], index: number, verdict: Verdict): boolean {
  if (trailingVerdictFragment(text, spans, index)) {
    return true
  }
  if (verdict.verdict !== "ACCEPT") {
    return false
  }
  return (
    spans.some((span) => spanSignals(text, span, REJECTION)) || statesAnotherVerdict(text, "ACCEPT")
  )
}

/**
 * Whether a reply signals a decision: in any JSON block, well formed or not, or in a block cut off
 * before it closed.
 */
function replySignals(text: string, signal: DecisionSignal): boolean {
  return (
    jsonSpans(text).some((span) => spanSignals(text, span, signal)) ||
    signal.patterns.some((pattern) => pattern.test(text))
  )
}

/**
 * The repository-relative file a finding names, without a trailing `:line`,
 * `:line:column` or `:start-end` locator. Surrounding whitespace, Windows
 * separators, repeated separators and inner `.`/`..` segments are normalized
 * and leading `./` segments dropped, so one file always groups, and is judged
 * (including as a protected plan record), under a single spelling. A missing
 * or empty file stays `""`; a trailing separator is preserved.
 */
function findingPath(finding: Finding): string {
  const raw = (finding.file ?? "").trim().replace(FINDING_LOCATOR_PATTERN, "").replaceAll("\\", "/")
  const path = posix.normalize(raw).replace(LEADING_CURRENT_DIRECTORY_PATTERN, "")
  if (path === EMPTY_NORMALIZED_PATH) {
    return ""
  }
  return path
}

/**
 * The lines a finding's locator names, as its first and last, or undefined when it names no line.
 * A range reads as its start and end, and `line:column` as the line.
 */
function findingLines(finding: Finding): [number, number] | undefined {
  const locator = FINDING_LINE_PATTERN.exec((finding.file ?? "").trim())?.groups
  if (locator === undefined) {
    return undefined
  }
  const line = Number(locator.line)
  return [line, Number(locator.end ?? line)]
}

/** The last line a finding's locator names, or undefined when it names no line. */
function findingLastLine(finding: Finding): number | undefined {
  return findingLines(finding)?.[1]
}

export type { DecisionSignal }
export {
  findingLastLine,
  findingLines,
  findingPath,
  parseVerdict,
  parseVerdictRecord,
  replySignals,
  SEVERITY_SYNONYMS,
}
