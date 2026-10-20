import { jsonSpans } from "./jsonSpans.ts"
import { jsonFences, structuredReply } from "./structuredReply.ts"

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

const WHITESPACE_ONLY = /^\s*$/u

/** A half-open `[start, end)` range of reply text. */
type Bounds = readonly [number, number]

/** Balanced, parseable spans that are diagnostic data rather than competing decisions. */
function diagnosticSpans(text: string): Bounds[] {
  return jsonSpans(text).filter(([spanStart, spanEnd]) => {
    try {
      return !competesAsReport(JSON.parse(text.slice(spanStart, spanEnd)))
    } catch {
      // Malformed payloads always stay in place, so a broken competing
      // decision still fails closed in structuredReply.
      return false
    }
  })
}

/**
 * The ranges to remove for the diagnostic spans: a whole fence when its content
 * is only those spans and whitespace, else each span itself. A fence that was
 * empty to begin with, or that holds any other content, stays, so competing or
 * ambiguous fences still fail closed.
 */
function removalBounds(text: string, spans: Bounds[]): Bounds[] {
  const claimed = new Set<Bounds>()
  const removals: Bounds[] = []
  // structuredReply's own fences, so a fence emptied here is exactly one it would see.
  for (const fence of jsonFences(text)) {
    const inside = spans.filter(
      ([start, end]) => start >= fence.contentStart && end <= fence.contentEnd,
    )
    if (inside.length === 0) continue
    for (const span of inside) claimed.add(span)
    let cursor = fence.contentStart
    let emptied = true
    for (const [start, end] of inside) {
      emptied &&= WHITESPACE_ONLY.test(text.slice(cursor, start))
      cursor = end
    }
    emptied &&= WHITESPACE_ONLY.test(text.slice(cursor, fence.contentEnd))
    if (emptied) removals.push([fence.start, fence.end])
    else removals.push(...inside)
  }
  removals.push(...spans.filter((span) => !claimed.has(span)))
  return removals.sort(([left], [right]) => left - right)
}

/** Ignore balanced diagnostic data, never competing reports or incomplete decision objects. */
function reportReply(text: string): Record<string, unknown> | null {
  let cleaned = text
  // Remove from the end backward so earlier offsets stay valid.
  for (const [start, end] of removalBounds(text, diagnosticSpans(text)).reverse()) {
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
