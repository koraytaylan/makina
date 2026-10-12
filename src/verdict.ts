import type { Finding, Verdict } from "./types.ts"

/** Every balanced top-level `{...}` span in `text`, in order. */
function jsonSpans(text: string): [number, number][] {
  const spans: [number, number][] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === "{") {
      if (depth === 0) start = i
      depth++
    } else if (ch === "}") {
      depth--
      if (depth === 0 && start >= 0) {
        spans.push([start, i + 1])
        start = -1
      }
    }
  }
  return spans
}

function coerce(raw: unknown): Verdict | null {
  if (typeof raw !== "object" || raw === null) return null
  const record = raw as Record<string, unknown>
  const verdict = record.verdict
  if (verdict !== "ACCEPT" && verdict !== "REJECT") return null
  const findingsRaw = record.findings
  const findings: Finding[] = Array.isArray(findingsRaw)
    ? findingsRaw.map((item) => {
        const finding = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>
        const severity: Verdict["findings"][number]["severity"] =
          finding.severity === "blocker" || finding.severity === "major" || finding.severity === "minor" ? finding.severity : undefined
        return {
          title: String(finding.title ?? "untitled finding"),
          severity,
          file: typeof finding.file === "string" ? finding.file : undefined,
          note: typeof finding.note === "string" ? finding.note : undefined,
          fix: typeof finding.fix === "string" ? finding.fix : undefined,
        }
      })
    : []
  return { verdict, findings }
}

/**
 * Parse a review verdict out of a session reply. The last JSON block that has
 * the verdict shape wins, so a code fence earlier in the reply (e.g. an
 * example `{...}` the reviewer quoted) does not poison the verdict.
 * Returns null when no valid verdict is present.
 */
export function parseVerdict(text: string): Verdict | null {
  const spans = jsonSpans(text)
  for (let i = spans.length - 1; i >= 0; i--) {
    const slice = text.slice(spans[i][0], spans[i][1])
    try {
      const verdict = coerce(JSON.parse(slice))
      if (verdict) return verdict
    } catch {
      // not valid JSON — keep looking at earlier spans
    }
  }
  return null
}