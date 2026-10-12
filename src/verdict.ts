import type { Finding, Verdict } from "./types.ts"

interface JsonScanState {
  depth: number
  start: number
  inString: boolean
  escaped: boolean
}

function scanStringCharacter(state: JsonScanState, character: string): void {
  if (state.escaped) {
    state.escaped = false
  } else if (character === "\\") {
    state.escaped = true
  } else if (character === '"') {
    state.inString = false
  }
}

function scanBraceCharacter(
  state: JsonScanState,
  character: string,
  index: number,
  spans: [number, number][],
): void {
  if (character === "{") {
    if (state.depth === 0) {
      state.start = index
    }
    state.depth += 1
  } else if (character === "}") {
    state.depth -= 1
    if (state.depth === 0 && state.start >= 0) {
      spans.push([state.start, index + 1])
      state.start = -1
    }
  }
}

/** Every balanced top-level `{...}` span in `text`, in order. */
function jsonSpans(text: string): [number, number][] {
  const spans: [number, number][] = []
  const state: JsonScanState = { depth: 0, start: -1, inString: false, escaped: false }
  for (let i = 0; i < text.length; i++) {
    const character = text[i]
    if (state.inString) {
      scanStringCharacter(state, character)
      continue
    }
    if (character === '"') {
      state.inString = true
    } else {
      scanBraceCharacter(state, character, i, spans)
    }
  }
  return spans
}

function parseFinding(item: unknown): Finding {
  const value = typeof item === "object" && item !== null ? item : {}
  const finding = value as Record<string, unknown>
  let severity: Verdict["findings"][number]["severity"]
  if (
    finding.severity === "blocker" ||
    finding.severity === "major" ||
    finding.severity === "minor"
  ) {
    severity = finding.severity
  }
  return {
    title: String(finding.title ?? "untitled finding"),
    severity,
    file: typeof finding.file === "string" ? finding.file : undefined,
    note: typeof finding.note === "string" ? finding.note : undefined,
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
  let findings: Finding[] = []
  if (Array.isArray(findingsRaw)) {
    findings = findingsRaw.map(parseFinding)
  }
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
      if (verdict) {
        return verdict
      }
    } catch {
      // not valid JSON — keep looking at earlier spans
    }
  }
  return null
}
