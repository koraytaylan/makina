/**
 * Scripted implementation reports use the same explicit completion/failure contract as real workers.
 * `update` is the worker's optional note for the people who follow the work.
 */
export function completeReport(summary: string, update?: string): string {
  return JSON.stringify({
    status: "COMPLETE",
    summary,
    attempted: [summary],
    reason: "",
    failed: [],
    update,
  })
}

export function failedReport(reason: string, attempted: string[], failed: string[]): string {
  return JSON.stringify({ status: "FAILED", summary: reason, attempted, reason, failed })
}

/** A reply no report parser accepts; the fake host wraps plain text as COMPLETE, so this is JSON. */
export const INVALID_REPORT = JSON.stringify({ status: "done" })

/** A report with a failed report's diagnostics and no valid status: the kind that spends a retry, where FAILED escalates. */
export function offSchemaReport(reason: string, attempted: string[], failed: string[]): string {
  return JSON.stringify({
    ...JSON.parse(failedReport(reason, attempted, failed)),
    status: "UNFINISHED",
  })
}

/** A failed report that names the approved plan contract as its blocker. */
export function planBlockerReport(reason: string, attempted: string[], failed: string[]): string {
  return JSON.stringify({ ...JSON.parse(failedReport(reason, attempted, failed)), blocker: "plan" })
}
