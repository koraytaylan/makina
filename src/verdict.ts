import { jsonSpans as scanJsonSpans } from "./jsonSpans.ts"
import type { Finding, Verdict } from "./types.ts"

/**
 * Compatibility alias for callers that still import the span scanner from
 * here; new code imports `jsonSpans` from `./jsonSpans.ts` directly.
 * @deprecated Import from `./jsonSpans.ts`.
 */
export const jsonSpans = scanJsonSpans

type Severity = Finding["severity"]

/**
 * Off-contract reviewer severities that unambiguously escalate. "low" and any
 * other unknown value stay unset, which renders and blocks as a major finding:
 * an off-contract label must never demote a finding out of the fix loop.
 */
const SEVERITY_SYNONYMS: Readonly<Record<string, NonNullable<Severity>>> = {
  blocker: "blocker",
  critical: "blocker",
  high: "blocker",
  major: "major",
  medium: "major",
  minor: "minor",
}

/** Normalize a reviewer severity case-insensitively; unknown values stay unset (blocking). */
function parseSeverity(value: unknown): Severity {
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

/**
 * Parse a review verdict out of a session reply. The last JSON block that has
 * a verdict key is authoritative, so an earlier quoted example cannot override
 * a malformed final decision, whether it is unparseable JSON or an invalid
 * verdict shape; unrelated JSON objects are skipped.
 * Validated findings force REJECT even when the reviewer labels them ACCEPT.
 * Returns null for an invalid authoritative verdict or when no valid verdict is present.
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
  const spans = scanJsonSpans(text)
  for (let i = spans.length - 1; i >= 0; i--) {
    const slice = text.slice(spans[i][0], spans[i][1])
    let raw: unknown
    try {
      raw = JSON.parse(slice)
    } catch {
      // A balanced but unparseable span that names a verdict is a malformed
      // final decision: fail closed rather than fall back to an earlier quoted
      // verdict. Unrelated broken JSON is skipped.
      if (VERDICT_KEY_PATTERN.test(slice)) return null
      continue
    }
    const verdict = coerce(raw)
    if (verdict) return { verdict, raw: raw as Record<string, unknown> }
    if (typeof raw === "object" && raw !== null && "verdict" in raw) return null
  }
  return null
}
