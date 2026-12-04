import { type JsonSpan, jsonSpans, parseJsonSpan, someNestedRecord } from "./jsonSpans.ts"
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
  return someNestedRecord(raw, (record) => Object.entries(record).some(reportEntry))
}

/** Whether one object entry is report-like: a decision key, or a non-numeric `failed`. */
function reportEntry([key, value]: [string, unknown]): boolean {
  if (DECISION_KEYS.has(key)) {
    return true
  }
  return key === "failed" && !(typeof value === "number" && Number.isFinite(value))
}

const WHITESPACE_ONLY = /^\s*$/u

/** Balanced, parseable spans that are diagnostic data rather than competing decisions. */
function diagnosticSpans(text: string): JsonSpan[] {
  return jsonSpans(text).filter((span) => {
    const raw = parseJsonSpan(text, span)
    // Malformed payloads always stay in place, so a broken competing
    // decision still fails closed in structuredReply.
    return raw !== undefined && !competesAsReport(raw)
  })
}

/**
 * The ranges to remove for the diagnostic spans: a whole fence when its content
 * is only those spans and whitespace, else each span itself. A fence that was
 * empty to begin with, or that holds any other content, stays, so competing or
 * ambiguous fences still fail closed.
 */
function removalBounds(text: string, spans: JsonSpan[]): JsonSpan[] {
  const claimed = new Set<JsonSpan>()
  const removals: JsonSpan[] = []
  // structuredReply's own fences, so a fence emptied here is exactly one it would see.
  for (const fence of jsonFences(text)) {
    const inside = spans.filter(
      ([start, end]) => start >= fence.contentStart && end <= fence.contentEnd,
    )
    if (inside.length > 0) {
      for (const span of inside) {
        claimed.add(span)
      }
      let cursor = fence.contentStart
      let emptied = true
      for (const [start, end] of inside) {
        emptied &&= WHITESPACE_ONLY.test(text.slice(cursor, start))
        cursor = end
      }
      emptied &&= WHITESPACE_ONLY.test(text.slice(cursor, fence.contentEnd))
      if (emptied) {
        removals.push([fence.start, fence.end])
      } else {
        removals.push(...inside)
      }
    }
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
interface DeveloperReport {
  status: "COMPLETE" | "FAILED"
  summary: string
  attempted: string[]
  reason: string
  failed: string[]
  /** An acceptance contradiction requires plan repair, not another implementation attempt. */
  blocker?: "plan"
  /**
   * What the work now provides, in plain words for the people who asked for it. The worker is never
   * told where they follow the work; the host decides whether and where the update is shown.
   */
  update?: string
}

function stringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() !== "")
  )
}

/** A reply's report when every field has its required shape, whatever its status claims of the others. */
function shapedReport(text: string): DeveloperReport | null {
  const raw = reportReply(text)
  if (!raw) {
    return null
  }
  const report = raw as unknown as DeveloperReport
  if (
    (report.status !== "COMPLETE" && report.status !== "FAILED") ||
    typeof report.summary !== "string" ||
    report.summary.trim() === "" ||
    !stringList(report.attempted) ||
    report.attempted.length === 0 ||
    typeof report.reason !== "string" ||
    !absentOrPlanBlocker(report) ||
    !absentOrText(report.update) ||
    !stringList(report.failed)
  ) {
    return null
  }
  return report
}

/** Whether a report of valid shape names a failure: a reason, or anything still failing. */
function namesFailure(report: DeveloperReport): boolean {
  return report.reason.trim() !== "" || report.failed.length > 0
}

/** Parse only a complete report, refusing missing diagnostics and contradictory success claims. */
function parseDeveloperReport(text: string): DeveloperReport | null {
  const report = shapedReport(text)
  if (!report) {
    return null
  }
  if (report.status === "FAILED") {
    if (report.reason.trim() !== "" && report.failed.length > 0) {
      return withoutAbsentFields(report)
    }
    return null
  }
  if (!namesFailure(report)) {
    return withoutAbsentFields(report)
  }
  return null
}

/**
 * A report complete in every field that claims COMPLETE while naming a failure, read as the failed
 * attempt its own evidence describes: the status alone contradicts it, and a claim of completion
 * the worker itself disproves can only ever be refused, so no format correction is needed to judge
 * it. Any other reply, a valid report included, is null.
 */
function disprovedCompletion(text: string): DeveloperReport | null {
  const report = shapedReport(text)
  if (report?.status !== "COMPLETE" || !namesFailure(report)) {
    return null
  }
  return { ...withoutAbsentFields(report), status: "FAILED" }
}

/** JSON null spells an absent optional blocker; only a FAILED report may claim a plan blocker. */
function absentOrPlanBlocker(report: DeveloperReport): boolean {
  const blocker: unknown = report.blocker
  if (blocker === undefined || blocker === null) {
    return true
  }
  return blocker === "plan" && report.status === "FAILED"
}

/** JSON null spells an absent optional update; a present one is text, whatever it says. */
function absentOrText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string"
}

/**
 * Drop an explicit null blocker and a null or blank update, so the returned report carries
 * `"plan"` or no blocker key, and an update only when the worker wrote one.
 */
function withoutAbsentFields(report: DeveloperReport): DeveloperReport {
  const { blocker, update, ...fields } = report
  const kept: DeveloperReport = { ...fields }
  if (blocker === "plan") {
    kept.blocker = blocker
  }
  if (typeof update === "string" && update.trim() !== "") {
    kept.update = update
  }
  return kept
}

export type { DeveloperReport }
export { disprovedCompletion, parseDeveloperReport }
