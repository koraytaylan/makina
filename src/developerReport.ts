import { jsonSpans } from "./jsonSpans.ts"
import { structuredReply } from "./structuredReply.ts"

const REPORT_FIELD = /"(?:status|summary|attempted|reason|failed|blocker|verdict|findings)"\s*:/u

/** Ignore balanced diagnostic data, never competing reports or incomplete decision objects. */
function reportReply(text: string): Record<string, unknown> | null {
  let cleaned = text
  for (const [start, end] of jsonSpans(text).reverse()) {
    const candidate = text.slice(start, end)
    if (REPORT_FIELD.test(candidate)) continue
    try {
      JSON.parse(candidate)
      cleaned = cleaned.slice(0, start) + cleaned.slice(end)
    } catch {
      // Malformed competing payloads still fail closed in structuredReply.
    }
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
    (report.blocker !== undefined && (report.blocker !== "plan" || report.status !== "FAILED")) ||
    !stringList(report.failed)
  )
    return null
  if (report.status === "FAILED") {
    return report.reason.trim() !== "" && report.failed.length > 0 ? report : null
  }
  return report.reason.trim() === "" && report.failed.length === 0 ? report : null
}
