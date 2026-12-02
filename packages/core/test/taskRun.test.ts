import { expect, test } from "bun:test"
import { SessionLostError } from "../src/sessionLostError.ts"
import { SessionTurnError } from "../src/sessionTurnError.ts"
import { failureSummary } from "../src/taskFailure.ts"
import { classifyWorkerError, classifyWorkerReply } from "../src/taskWorker.ts"
import { completeReport, failedReport, planBlockerReport } from "./developerReport.ts"

const MISSING = "Worker did not return a valid report."

test("a failure summary keeps the cause behind a header line on one bounded line", () => {
  const detail =
    "Architect takeover failed at review:\nFiles to commit (fix these findings):\n- crates/a.rs: raw float boundary"
  const summary = failureSummary(detail)
  expect(summary).toContain("raw float boundary")
  expect(summary).not.toContain("\n")
  const limit = 400
  const overlong = 2000
  const long = failureSummary(`cause ${"x".repeat(overlong)} tail`)
  expect(long.length).toBeLessThanOrEqual(limit)
  expect(long.startsWith("cause ")).toBe(true)
  expect(long.endsWith(" tail")).toBe(true)
})

test("a complete worker report needs no reroute", () => {
  expect(classifyWorkerReply(completeReport("proof passed: 1 passed"), MISSING)).toBeUndefined()
})

test("a reply without a valid report retries with the caller's own missing-report evidence", () => {
  expect(classifyWorkerReply("done, trust me", MISSING)).toEqual({
    route: "retry",
    evidence: MISSING,
  })
  expect(classifyWorkerReply("", "Conflict worker did not return a valid report.")).toEqual({
    route: "retry",
    evidence: "Conflict worker did not return a valid report.",
  })
})

test("an ordinary failed report escalates with its reason and every failed check, and names no plan blocker", () => {
  const reply = failedReport("API rejects nulls", ["Used the API"], ["proof: exit 1", "lint: 2"])
  expect(classifyWorkerReply(reply, MISSING)).toEqual({
    route: "escalate",
    evidence: "API rejects nulls\nproof: exit 1\nlint: 2",
    reported: true,
  })
})

test("a reported plan blocker escalates with its reason and every failed check", () => {
  const reply = planBlockerReport("Criteria contradict", ["Read the plan"], ["gate A vs gate B"])
  expect(classifyWorkerReply(reply, MISSING)).toEqual({
    route: "escalate",
    evidence: "Plan contract blocker: Criteria contradict\ngate A vs gate B",
    planBlocker: true,
  })
})

test("a terminal provider turn failure escalates and any other failure retries, under the caller's prefix", () => {
  expect(
    classifyWorkerError(new SessionTurnError("quota exhausted"), "Conflict worker failed"),
  ).toEqual({ route: "escalate", evidence: "Conflict worker failed: quota exhausted" })
  expect(classifyWorkerError(new Error("socket closed"), "Implementation session failed")).toEqual({
    route: "retry",
    evidence: "Implementation session failed: socket closed",
  })
  // Recoverable sessions are the callers' to rethrow; reaching here they only retry, never escalate.
  expect(classifyWorkerError(new SessionLostError("gone"), "X").route).toBe("retry")
})
