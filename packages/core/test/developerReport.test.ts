import { expect, test } from "bun:test"
import { disprovedCompletion, parseDeveloperReport } from "../src/developerReport.ts"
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

test.each(["COMPLETE", "FAILED"] as const)(
  "prose around a fenced %s report preserves the validated diagnostics",
  (status) => {
    let report: string
    if (status === "COMPLETE") {
      report = completeReport("The named proof passed: 1 passed, 0 failed")
    } else {
      report = failedReport("Run is not resumable", ["Checked baseline"], ["Baseline differs"])
    }
    expect(
      parseDeveloperReport(
        `All verification finished.\n\n\`\`\`json\n${report}\n\`\`\`\n\nFinal report above.`,
      ),
    ).toEqual(JSON.parse(report))
  },
)

test("multiple fenced decisions cannot select a convenient success or hide malformed diagnostics", () => {
  const complete = completeReport("Proof passed")
  for (const final of [
    failedReport("Blocked", ["Checked baseline"], ["Baseline differs"]),
    '{"status":"COMPLETE"}',
    "not JSON",
  ]) {
    expect(
      parseDeveloperReport(`\`\`\`json\n${complete}\n\`\`\`\n\`\`\`json\n${final}\n\`\`\``),
    ).toBeNull()
  }
  const failed = failedReport("Blocked", ["Checked baseline"], ["Baseline differs"])
  expect(parseDeveloperReport(`${failed}\n\`\`\`json\n${complete}\n\`\`\``)).toBeNull()
  expect(parseDeveloperReport(`\`\`\`json\n${complete}\n\`\`\`\n${failed}`)).toBeNull()
})

test("architect diagnostic gate catalogs do not invalidate the one implementation report", () => {
  const report = completeReport("18 focused and 627 full tests passed in the task checkout")
  const reply = `Evidence binding: HEAD cc09d18, clean tree; configured catalog is [{"name":"true","command":"true"}], not a configured proof.\n\n\`\`\`json\n${report}\n\`\`\``
  expect(parseDeveloperReport(reply)).toEqual(JSON.parse(report))
})

test("numeric test-runner failure counts remain diagnostic data", () => {
  const report = completeReport("Proof passed")
  const reply = `Proof output: {"passed":3,"failed":0}\n\`\`\`json\n${report}\n\`\`\``
  expect(parseDeveloperReport(reply)).toEqual(JSON.parse(report))
  expect(parseDeveloperReport(`{"suite":{"failed":2}}\n${report}`)).toEqual(JSON.parse(report))
  expect(parseDeveloperReport(`{"failed":["proof"]}\n${report}`)).toBeNull()
  expect(parseDeveloperReport(`{"failed":"0"}\n${report}`)).toBeNull()
  expect(parseDeveloperReport(`{"failed":0,"status":"PASS"}\n${report}`)).toBeNull()
})

test("diagnostic context cannot hide competing or incomplete decisions", () => {
  const report = completeReport("Proof passed")
  expect(parseDeveloperReport(`${report}\n{"verdict":"REJECT","findings":[]}`)).toBeNull()
  expect(parseDeveloperReport(`${report}\n{"data":{"status":"FAILED"}}`)).toBeNull()
  expect(parseDeveloperReport(`${report}\n{"name":"unfinished"`)).toBeNull()
})

test("explicit plan blockers remain failures and cannot accompany a completion claim", () => {
  const report = {
    ...JSON.parse(
      failedReport(
        "Incompatible width constraints",
        ["Derived available viewport"],
        ["24 < 28 + 3"],
      ),
    ),
    blocker: "plan",
  }
  expect(parseDeveloperReport(JSON.stringify(report))?.blocker).toBe("plan")
  expect(parseDeveloperReport(JSON.stringify({ ...report, blocker: "other" }))).toBeNull()
  expect(
    parseDeveloperReport(
      JSON.stringify({ ...JSON.parse(completeReport("Done")), blocker: "plan" }),
    ),
  ).toBeNull()
})

test.each([
  (report: string) => `All proofs are re-run. Emitting one parseable JSON object: ${report}`,
  (report: string) => `Report follows.\n${report}\nAll evidence is recorded above.`,
])("unfenced prose-wrapped reports from repair workers retain their diagnostics", (wrap) => {
  const report = completeReport('Command output includes { braces }, escaped "quotes" and \\ paths')
  expect(parseDeveloperReport(wrap(report))).toEqual(JSON.parse(report))
})

test("a nested report in an array or an unfinished competing decision cannot be extracted as success", () => {
  const complete = completeReport("Proof passed")
  expect(parseDeveloperReport(`[${complete}]`)).toBeNull()
  expect(parseDeveloperReport(`${complete}\nFinal decision: {"status":"FAILED"`)).toBeNull()
  expect(parseDeveloperReport(`${complete}\n{"status":"FAILED"}`)).toBeNull()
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

test("a fenced numeric diagnostic does not leave an empty fence that hides the report", () => {
  const report = completeReport("Proof passed")
  const counts = JSON.stringify({ passed: 3, failed: 0 })
  const diagnostic = `\`\`\`json\n${counts}\n\`\`\``
  expect(
    parseDeveloperReport(`Test output:\n${diagnostic}\nReport:\n\`\`\`json\n${report}\n\`\`\``),
  ).toEqual(JSON.parse(report))
  expect(parseDeveloperReport(`Test output:\n${diagnostic}\nReport: ${report}`)).toEqual(
    JSON.parse(report),
  )
  expect(parseDeveloperReport(`\`\`\`\n  {"passed":3,"failed":0}  \n\`\`\`\n${report}`)).toEqual(
    JSON.parse(report),
  )
})

test("a fence holding only several numeric diagnostics is removed whole", () => {
  const report = completeReport("Proof passed")
  const fencedReport = `\`\`\`json\n${report}\n\`\`\``
  const counts = `\`\`\`json\n{"passed":3,"failed":0}\n{"passed":1,"failed":0}\n\`\`\``
  expect(parseDeveloperReport(`Runs:\n${counts}\nReport:\n${fencedReport}`)).toEqual(
    JSON.parse(report),
  )
  expect(parseDeveloperReport(`${fencedReport}\nRuns:\n${counts}`)).toEqual(JSON.parse(report))
})

test("an originally empty fence or a fence mixing diagnostics with prose still fails closed", () => {
  const report = completeReport("Proof passed")
  const fencedReport = `\`\`\`json\n${report}\n\`\`\``
  expect(parseDeveloperReport(`\`\`\`json\n\n\`\`\`\n${fencedReport}`)).toBeNull()
  expect(
    parseDeveloperReport(
      `\`\`\`json\n{"passed":3,"failed":0}\nran twice\n{"passed":1,"failed":0}\n\`\`\`\n${fencedReport}`,
    ),
  ).toBeNull()
})

test("a fence that still holds content or a competing decision stays and fails closed", () => {
  const report = completeReport("Proof passed")
  const fencedReport = `\`\`\`json\n${report}\n\`\`\``
  const failed = failedReport("Blocked", ["Checked baseline"], ["Baseline differs"])
  expect(parseDeveloperReport(`\`\`\`json\n${failed}\n\`\`\`\n${fencedReport}`)).toBeNull()
  expect(
    parseDeveloperReport(`\`\`\`json\n{"status":"FAILED","failed":0}\n\`\`\`\n${fencedReport}`),
  ).toBeNull()
  expect(
    parseDeveloperReport(`\`\`\`\nran: {"passed":3,"failed":0}\n\`\`\`\n${fencedReport}`),
  ).toBeNull()
})

test.each([
  JSON.parse(completeReport("Done")),
  JSON.parse(failedReport("Blocked", ["Checked baseline"], ["Baseline differs"])),
])("an explicit null blocker is an absent blocker", (base) => {
  const parsed = parseDeveloperReport(JSON.stringify({ ...base, blocker: null }))
  expect(parsed).toEqual(base)
  expect(parsed && "blocker" in parsed).toBe(false)
})

test("an update is kept only as text the worker wrote: null and blank spell none, and anything else is no report", () => {
  const base = JSON.parse(completeReport("Done"))
  const update = "The command now has a flag."
  expect(parseDeveloperReport(completeReport("Done", update))).toEqual({ ...base, update })
  const failed = JSON.parse(failedReport("Blocked", ["Checked baseline"], ["Baseline differs"]))
  expect(parseDeveloperReport(JSON.stringify({ ...failed, update }))).toEqual({ ...failed, update })
  for (const absent of [null, "", "  \n"]) {
    const parsed = parseDeveloperReport(JSON.stringify({ ...base, update: absent }))
    expect(parsed).toEqual(base)
    expect(parsed && "update" in parsed).toBe(false)
  }
  for (const other of [1, true, ["a note"], { text: "a note" }]) {
    expect(parseDeveloperReport(JSON.stringify({ ...base, update: other }))).toBeNull()
  }
})

test("a null-blocker allowance never admits a plan blocker on completion or an unknown blocker", () => {
  const complete = JSON.parse(completeReport("Done"))
  const failed = JSON.parse(failedReport("Blocked", ["Checked baseline"], ["Baseline differs"]))
  expect(parseDeveloperReport(JSON.stringify({ ...complete, blocker: "plan" }))).toBeNull()
  expect(parseDeveloperReport(JSON.stringify({ ...failed, blocker: "other" }))).toBeNull()
  expect(parseDeveloperReport(JSON.stringify({ ...complete, blocker: "other" }))).toBeNull()
})

test("a completion claim that names a failure is read as the failed attempt it describes", () => {
  const complete = JSON.parse(completeReport("Published the record"))
  const disproved = JSON.stringify({ ...complete, failed: ["recovery was refused"] })
  expect(parseDeveloperReport(disproved)).toBeNull()
  expect(disprovedCompletion(disproved)).toEqual({
    ...complete,
    status: "FAILED",
    failed: ["recovery was refused"],
  })
  expect(disprovedCompletion(JSON.stringify({ ...complete, reason: "blocked" }))?.status).toBe(
    "FAILED",
  )
  // A valid report, a failed one and a report missing a field are not disproved completions.
  expect(disprovedCompletion(completeReport("Published the record"))).toBeNull()
  expect(disprovedCompletion(failedReport("blocked", ["Read"], ["bound"]))).toBeNull()
  expect(disprovedCompletion('{"status":"COMPLETE","failed":["x"]}')).toBeNull()
})
