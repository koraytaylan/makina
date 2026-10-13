/** A worker's own account of its attempt; COMPLETE still requires host gates and independent review. */
export interface DeveloperReport {
  status: "COMPLETE" | "FAILED"
  summary: string
  attempted: string[]
  reason: string
  failed: string[]
}

const FENCED_REPORT = /^```(?:json)?\s*\n([\s\S]*?)\n```$/u

function stringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() !== "")
  )
}

/** Parse only a complete report, refusing missing diagnostics and contradictory success claims. */
export function parseDeveloperReport(text: string): DeveloperReport | null {
  const trimmed = text.trim()
  try {
    const raw: unknown = JSON.parse(FENCED_REPORT.exec(trimmed)?.[1] ?? trimmed)
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
    const report = raw as DeveloperReport
    if (
      (report.status !== "COMPLETE" && report.status !== "FAILED") ||
      typeof report.summary !== "string" ||
      report.summary.trim() === "" ||
      !stringList(report.attempted) ||
      report.attempted.length === 0 ||
      typeof report.reason !== "string" ||
      !stringList(report.failed)
    )
      return null
    if (report.status === "FAILED") {
      return report.reason.trim() !== "" && report.failed.length > 0 ? report : null
    }
    return report.reason.trim() === "" && report.failed.length === 0 ? report : null
  } catch {
    return null
  }
}
