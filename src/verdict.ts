import { jsonSpans as scanJsonSpans } from "./jsonSpans.ts"
import type { Finding, Verdict } from "./types.ts"

/** Every balanced top-level `{...}` span in `text`, in order. */
export function jsonSpans(text: string): [number, number][] {
  return scanJsonSpans(text)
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
  let severity: Verdict["findings"][number]["severity"]
  if (
    finding.severity === "blocker" ||
    finding.severity === "major" ||
    finding.severity === "minor"
  ) {
    severity = finding.severity
  }
  return {
    title: finding.title,
    severity,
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

/**
 * Parse a review verdict out of a session reply. The last JSON block that has
 * a verdict key is authoritative, so an earlier quoted example cannot override
 * a malformed final decision; unrelated JSON objects are skipped.
 * Validated findings force REJECT even when the reviewer labels them ACCEPT.
 * Returns null for an invalid authoritative verdict or when no valid verdict is present.
 */
export function parseVerdict(text: string): Verdict | null {
  const spans = jsonSpans(text)
  for (let i = spans.length - 1; i >= 0; i--) {
    const slice = text.slice(spans[i][0], spans[i][1])
    try {
      const raw: unknown = JSON.parse(slice)
      const verdict = coerce(raw)
      if (verdict) {
        return verdict
      }
      if (typeof raw === "object" && raw !== null && "verdict" in raw) return null
    } catch {
      // not valid JSON — keep looking at earlier spans
    }
  }
  return null
}
