/** Scripted implementation reports use the same explicit completion/failure contract as real workers. */
export function completeReport(summary: string): string {
  return JSON.stringify({
    status: "COMPLETE",
    summary,
    attempted: [summary],
    reason: "",
    failed: [],
  })
}

export function failedReport(reason: string, attempted: string[], failed: string[]): string {
  return JSON.stringify({ status: "FAILED", summary: reason, attempted, reason, failed })
}
