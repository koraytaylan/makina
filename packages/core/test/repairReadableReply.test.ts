import { expect, test } from "bun:test"
import { readableRepairReply, readableReviewReply } from "../src/repairReadable.ts"

test("a repair report reads as its status, summary and lists, never as raw JSON", () => {
  const reply = JSON.stringify({
    status: "FAILED",
    summary: "Plans 0021 and 0023 still fail validation",
    attempted: ["Ran validate_plan on every plan"],
    reason: "Packets are missing",
    failed: ["0021 lists a packet that does not exist"],
  })
  expect(readableRepairReply(reply)).toBe(
    [
      "Architect reports not complete: Plans 0021 and 0023 still fail validation",
      "Tried:",
      "- Ran validate_plan on every plan",
      "Reason: Packets are missing",
      "Still failing:",
      "- 0021 lists a packet that does not exist",
    ].join("\n"),
  )
})

test("a reply that is not a report is returned as written, trimmed", () => {
  expect(readableRepairReply("  plain prose reply \n")).toBe("plain prose reply")
  expect(readableReviewReply("  not a verdict  ")).toBe("not a verdict")
})

test("a reviewer's rejection reads as its verdict and each finding", () => {
  const reply = JSON.stringify({
    verdict: "REJECT",
    findings: [{ title: "0021 names a missing packet", file: "PLAN.md", fix: "Write task 0109" }],
    targets: ["0021-global-store-oauth-directory"],
    checks: [{ command: "validate_plan 0021", exitCode: 1, output: "missing packet" }],
  })
  expect(readableReviewReply(reply)).toBe(
    [
      "Verdict: REJECT",
      "Targets: 0021-global-store-oauth-directory",
      "Findings:",
      "- 0021 names a missing packet (PLAN.md). Fix: Write task 0109",
    ].join("\n"),
  )
})
