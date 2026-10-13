import { expect, test } from "bun:test"
import { parseDeveloperReport } from "../src/developerReport.ts"
import { completeReport, failedReport } from "./developerReport.ts"

test("complete reports preserve the attempted approaches and actual proof summary", () => {
  const summary = "Changed src/result.ts; bun test proof.test.ts -> exit 0, all assertions passed."
  expect(parseDeveloperReport(completeReport(summary))).toEqual({
    status: "COMPLETE",
    summary,
    attempted: [summary],
    reason: "",
    failed: [],
  })
})

test("failed reports preserve the cause, everything tried, and specific failed checks", () => {
  const report = failedReport(
    "The API rejects missing values",
    ["Used the existing API", "Tested missing values"],
    ["proof: exit 1, missing value rejected"],
  )
  expect(parseDeveloperReport(`\`\`\`json\n${report}\n\`\`\``)).toEqual(JSON.parse(report))
})

test.each([
  "not JSON",
  "null",
  "[]",
  "{}",
  '{"status":"COMPLETE"}',
  JSON.stringify({
    status: "FAILED",
    summary: "Blocked",
    attempted: ["Ran proof"],
    reason: "",
    failed: ["exit 1"],
  }),
  JSON.stringify({
    status: "FAILED",
    summary: "Blocked",
    attempted: ["Ran proof"],
    reason: "Cannot proceed",
    failed: [],
  }),
  JSON.stringify({
    status: "COMPLETE",
    summary: "Done",
    attempted: ["Ran proof"],
    reason: "",
    failed: ["exit 1"],
  }),
  JSON.stringify({ status: "COMPLETE", summary: "Done", attempted: [], reason: "", failed: [] }),
  JSON.stringify({ status: "COMPLETE", summary: "Done", attempted: [1], reason: "", failed: [] }),
  JSON.stringify({
    status: "COMPLETE",
    summary: " ",
    attempted: ["Ran proof"],
    reason: "",
    failed: [],
  }),
  JSON.stringify({
    status: "COMPLETE",
    summary: "Done",
    attempted: ["Ran proof"],
    reason: "Still blocked",
    failed: [],
  }),
])("incomplete or contradictory reports fail closed: %s", (text) => {
  expect(parseDeveloperReport(text)).toBeNull()
})
