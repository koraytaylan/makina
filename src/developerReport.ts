import { jsonSpans } from "./jsonSpans.ts"
import { structuredReply } from "./structuredReply.ts"

/** Keys that mark a decision object wherever they appear, whatever their value. */
const DECISION_KEYS: ReadonlySet<string> = new Set([
  "status",
  "summary",
  "attempted",
  "reason",
  "blocker",
  "verdict",
  "findings",
])

/**
 * Whether a parsed span holds, at any depth, an object that could be a report
 * or decision. A `failed` key counts unless its value is a finite number, so a
 * test-runner count such as `{"passed":3,"failed":0}` stays diagnostic data
 * while a report-shaped `failed` list still competes.
 */
function competesAsReport(raw: unknown): boolean {
  const pending: unknown[] = [raw]
  while (pending.length > 0) {
    const node = pending.pop()
    if (typeof node !== "object" || node === null) continue
    if (!Array.isArray(node) && Object.entries(node).some(reportEntry)) return true
    for (const child of Object.values(node)) pending.push(child)
  }
  return false
}

/** Whether one object entry is report-like: a decision key, or a non-numeric `failed`. */
function reportEntry([key, value]: [string, unknown]): boolean {
  if (DECISION_KEYS.has(key)) return true
  return key === "failed" && !(typeof value === "number" && Number.isFinite(value))
}

/**
 * The fences structuredReply counts, with content indices. It mirrors that
 * module's pattern so a fence emptied here is exactly one it would see.
 */
const JSON_FENCE = /^```(?:json)?[^\S\n]*\r?\n([\s\S]*?)^```[^\S\n]*$/dgmu
const WHITESPACE_ONLY = /^\s*$/u

/**
 * The bounds to remove for a diagnostic span: the whole enclosing fence when
 * that fence holds nothing but the span and whitespace, else the span itself.
 * A fence with any other content stays, so competing decisions still fail closed.
 */
function diagnosticBounds(text: string, start: number, end: number): [number, number] {
  for (const fence of text.matchAll(JSON_FENCE)) {
    const content = fence.indices?.[1]
    if (!content || start < content[0] || end > content[1]) continue
    const emptied =
      WHITESPACE_ONLY.test(text.slice(content[0], start)) &&
      WHITESPACE_ONLY.test(text.slice(end, content[1]))
    return emptied ? [fence.index, fence.index + fence[0].length] : [start, end]
  }
  return [start, end]
}

/** Ignore balanced diagnostic data, never competing reports or incomplete decision objects. */
function reportReply(text: string): Record<string, unknown> | null {
  let cleaned = text
  for (const [spanStart, spanEnd] of jsonSpans(text).reverse()) {
    const candidate = text.slice(spanStart, spanEnd)
    let raw: unknown
    try {
      raw = JSON.parse(candidate)
    } catch {
      // Malformed payloads always stay in place, so a broken competing
      // decision still fails closed in structuredReply.
      continue
    }
    if (competesAsReport(raw)) continue
    const [start, end] = diagnosticBounds(text, spanStart, spanEnd)
    cleaned = cleaned.slice(0, start) + cleaned.slice(end)
  }
  return structuredReply(cleaned)
}

/** A worker's own account of its attempt; COMPLETE still requires host gates and independent review. */
export interface DeveloperReport {
  status: "COMPLETE" | "FAILED"
  summary: string
  attempted: string[]
  reason: string
  failed: string[]
  /** An acceptance contradiction requires plan repair, not another implementation attempt. */
  blocker?: "plan"
}

function stringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() !== "")
  )
}

/** Parse only a complete report, refusing missing diagnostics and contradictory success claims. */
export function parseDeveloperReport(text: string): DeveloperReport | null {
  const raw = reportReply(text)
  if (!raw) return null
  const report = raw as unknown as DeveloperReport
  if (
    (report.status !== "COMPLETE" && report.status !== "FAILED") ||
    typeof report.summary !== "string" ||
    report.summary.trim() === "" ||
    !stringList(report.attempted) ||
    report.attempted.length === 0 ||
    typeof report.reason !== "string" ||
    !absentOrPlanBlocker(report) ||
    !stringList(report.failed)
  )
    return null
  if (report.status === "FAILED") {
    return report.reason.trim() !== "" && report.failed.length > 0
      ? withoutNullBlocker(report)
      : null
  }
  return report.reason.trim() === "" && report.failed.length === 0
    ? withoutNullBlocker(report)
    : null
}

/** JSON null spells an absent optional blocker; only a FAILED report may claim a plan blocker. */
function absentOrPlanBlocker(report: DeveloperReport): boolean {
  const blocker: unknown = report.blocker
  if (blocker === undefined || blocker === null) return true
  return blocker === "plan" && report.status === "FAILED"
}

/** Drop an explicit null blocker so the returned report carries only `"plan"` or no key. */
function withoutNullBlocker(report: DeveloperReport): DeveloperReport {
  const { blocker, ...fields } = report
  return blocker === "plan" ? { ...fields, blocker } : fields
}
