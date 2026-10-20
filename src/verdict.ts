import { posix } from "node:path"
import { jsonSpans } from "./jsonSpans.ts"
import type { Finding, Severity, Verdict } from "./types.ts"

/** A finding's trailing `:12`, `:12:4` or `:12-20` locator, so findings group by file. */
const FINDING_LOCATOR_PATTERN = /:\d+(?:[-:]\d+)*$/u

/** Any run of leading `./` segments, which name the same repository-relative path. */
const LEADING_CURRENT_DIRECTORY_PATTERN = /^(?:\.\/)+/u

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
  if (typeof value !== "string") return undefined
  const key = value.trim().toLowerCase()
  return Object.hasOwn(SEVERITY_SYNONYMS, key) ? SEVERITY_SYNONYMS[key] : undefined
}

/** The first string value among `keys`, so a documented alias still reaches the finding. */
function firstString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string") return value
  }
  return undefined
}

function parseFinding(item: unknown): Finding | null {
  const value = typeof item === "object" && item !== null ? item : {}
  const finding = value as Record<string, unknown>
  if (typeof finding.title !== "string" || finding.title.trim() === "") return null
  return {
    title: finding.title,
    severity: parseSeverity(finding.severity),
    file: typeof finding.file === "string" ? finding.file : undefined,
    // Reviewers following prose sometimes name the evidence key "evidence";
    // keep it rather than silently dropping what the fixer must act on.
    note: firstString(finding, ["note", "evidence"]),
    fix: typeof finding.fix === "string" ? finding.fix : undefined,
  }
}

function coerce(raw: unknown): Verdict | null {
  if (typeof raw !== "object" || raw === null) {
    return null
  }
  const record = raw as Record<string, unknown>
  const verdict = record.verdict
  if (verdict !== "ACCEPT" && verdict !== "REJECT") {
    return null
  }
  const findingsRaw = record.findings
  if (findingsRaw !== undefined && !Array.isArray(findingsRaw)) return null
  let findings: Finding[] = []
  if (Array.isArray(findingsRaw)) {
    const parsed = findingsRaw.map(parseFinding)
    if (parsed.some((finding) => finding === null)) return null
    findings = parsed as Finding[]
  }
  // Findings are authoritative: a contradictory ACCEPT must never land or
  // lose the defects that the next fix pass needs.
  return { verdict: findings.length > 0 ? "REJECT" : verdict, findings }
}

/** Textual verdict key, used to recognize a malformed (unparseable) verdict block. */
const VERDICT_KEY_PATTERN = /"verdict"\s*:/u

/** Textual rejection signals, used to recognize a malformed (unparseable) rejection block. */
const REJECTION_TEXT_PATTERNS: readonly RegExp[] = [
  /"verdict"\s*:\s*"REJECT"/u,
  /"findings"\s*:\s*\[\s*\{/u,
]

/** Parse one balanced span, or undefined when it is not valid JSON. */
function parseSpan(text: string, [start, end]: [number, number]): unknown {
  try {
    return JSON.parse(text.slice(start, end))
  } catch {
    return undefined
  }
}

/**
 * Whether a parsed span carries a rejection signal at any depth: a REJECT
 * verdict or a non-empty findings list, regardless of whether the rest of its
 * shape is valid. Nested signals count too, so a rejection wrapped in another
 * object (`{"review":{"verdict":"REJECT"}}`) cannot be overridden by a later ACCEPT.
 */
function signalsRejection(raw: unknown): boolean {
  const pending: unknown[] = [raw]
  while (pending.length > 0) {
    const node = pending.pop()
    if (typeof node !== "object" || node === null) continue
    if (!Array.isArray(node) && directRejection(node as Record<string, unknown>)) return true
    for (const child of Object.values(node)) pending.push(child)
  }
  return false
}

/** Whether one object itself names a REJECT verdict or a non-empty findings list. */
function directRejection(record: Record<string, unknown>): boolean {
  return (
    record.verdict === "REJECT" || (Array.isArray(record.findings) && record.findings.length > 0)
  )
}

/**
 * Whether one balanced span carries a rejection signal: a parseable span is
 * walked at any depth, while an unparseable one is checked textually so a
 * malformed REJECT block or findings list still counts as a rejection.
 */
function spanSignalsRejection(text: string, span: [number, number]): boolean {
  const raw = parseSpan(text, span)
  if (raw !== undefined) return signalsRejection(raw)
  const source = text.slice(span[0], span[1])
  return REJECTION_TEXT_PATTERNS.some((pattern) => pattern.test(source))
}

/**
 * Whether prose outside the balanced spans after `index` names a verdict, which
 * marks a truncated or unbalanced final decision such as a trailing `{"verdict":`.
 */
function trailingVerdictFragment(text: string, spans: [number, number][], index: number): boolean {
  for (let next = index + 1; next <= spans.length; next++) {
    const gap = text.slice(spans[next - 1][1], next < spans.length ? spans[next][0] : text.length)
    if (VERDICT_KEY_PATTERN.test(gap)) return true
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
 * block) on either side of it or nested inside its own object: the reply is
 * ambiguous and fails closed, while an earlier ACCEPT may still give way to a
 * later REJECT.
 * Validated findings force REJECT even when the reviewer labels them ACCEPT.
 * Returns null for an invalid or ambiguous authoritative verdict or when no
 * valid verdict is present.
 */
export function parseVerdict(text: string): Verdict | null {
  return parseVerdictRecord(text)?.verdict ?? null
}

/**
 * Locate the authoritative verdict exactly as {@link parseVerdict} does and
 * also return its already-parsed JSON object, so callers validating extra
 * receipt fields need not rescan or re-parse the reply.
 */
export function parseVerdictRecord(
  text: string,
): { verdict: Verdict; raw: Record<string, unknown> } | null {
  const spans = jsonSpans(text)
  for (let i = spans.length - 1; i >= 0; i--) {
    const raw = parseSpan(text, spans[i])
    if (raw === undefined) {
      // A balanced but unparseable span that names a verdict is a malformed
      // final decision: fail closed rather than fall back to an earlier quoted
      // verdict. Unrelated broken JSON is skipped.
      if (VERDICT_KEY_PATTERN.test(text.slice(spans[i][0], spans[i][1]))) return null
      continue
    }
    const verdict = coerce(raw)
    if (verdict) {
      return ambiguous(text, spans, i, verdict)
        ? null
        : { verdict, raw: raw as Record<string, unknown> }
    }
    // A parseable span that names a verdict anywhere (top level with an
    // invalid shape, or nested such as `{"review":{"verdict":"REJECT"}}`) is
    // an unrecognized final decision: fail closed exactly like the
    // unparseable branch instead of falling back to an earlier quoted verdict.
    if (VERDICT_KEY_PATTERN.test(text.slice(spans[i][0], spans[i][1]))) return null
  }
  return null
}

/**
 * Whether the last valid verdict at `index` is ambiguous: a verdict fragment
 * follows it, or an ACCEPT is contradicted by a rejection signal in any span.
 * The ACCEPT's own span is included safely: coerce already guarantees its root
 * names ACCEPT with no findings, so only a nested REJECT or findings list in it
 * can trigger. Later spans that name a verdict never reach here (they return
 * earlier), so only a later verdict-less findings list adds a signal.
 */
function ambiguous(
  text: string,
  spans: [number, number][],
  index: number,
  verdict: Verdict,
): boolean {
  if (trailingVerdictFragment(text, spans, index)) return true
  if (verdict.verdict !== "ACCEPT") return false
  return spans.some((span) => spanSignalsRejection(text, span))
}

/**
 * The repository-relative file a finding names, without a trailing `:line`,
 * `:line:column` or `:start-end` locator. Surrounding whitespace, Windows
 * separators, repeated separators and inner `.`/`..` segments are normalized
 * and leading `./` segments dropped, so one file always groups, and is judged
 * (including as a protected plan record), under a single spelling. A missing
 * or empty file stays `""`; a trailing separator is preserved.
 */
export function findingPath(finding: Finding): string {
  const raw = (finding.file ?? "").trim().replace(FINDING_LOCATOR_PATTERN, "").replaceAll("\\", "/")
  const path = posix.normalize(raw).replace(LEADING_CURRENT_DIRECTORY_PATTERN, "")
  return path === EMPTY_NORMALIZED_PATH ? "" : path
}
