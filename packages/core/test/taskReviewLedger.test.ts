import { expect, test } from "bun:test"
import { hasUncoveredLedgerEntry, touchedScopes } from "../src/reviewChangedLines.ts"
import {
  advanceLedger,
  CONTRACT_CHANGED_NOTE,
  MAX_REJECTION_CHECKLIST_BYTES,
  rejectionChecklist,
  reviewLedgerSection,
  uncoveredOpenFindings,
} from "../src/taskReviewLedger.ts"
import { classReports } from "../src/taskReviewScopes.ts"
import { DEFAULT_FINDING_SEVERITY, type Finding } from "../src/types.ts"

/** One defect class as a reviewer reported it. */
function defect(title: string): Finding {
  return {
    title,
    severity: "major",
    file: `docs/development/${title}.md:12`,
    note: `the evidence of ${title}`,
    fix: `what would close ${title}`,
  }
}

test("a ledger entry stays open until the verdict retires it", () => {
  const ledger = [defect("A"), defect("B")]
  expect(advanceLedger(ledger, { findings: [] }).map((entry) => entry.title)).toEqual(["A", "B"])
  expect(
    advanceLedger(ledger, { resolved: ["L1"], findings: [] }).map((entry) => entry.title),
  ).toEqual(["B"])
  expect(
    advanceLedger(ledger, { resolved: ["L9"], findings: [] }).map((entry) => entry.title),
  ).toEqual(["A", "B"])
})

test("a class raised again under its title replaces its earlier entry and a new class follows it", () => {
  const ledger = advanceLedger([defect("A"), defect("B")], {
    resolved: ["L1"],
    findings: [defect("A"), defect("C")],
  })
  expect(ledger.map((entry) => entry.title)).toEqual(["B", "A", "C"])
})

test("a finding that restates an open entry replaces it, however it is reworded", () => {
  const reworded = { ...defect("A reworded"), file: "docs/development/A.md:40" }
  const ledger = advanceLedger([defect("A"), defect("B")], {
    findings: [{ ...reworded, restates: "L1" }],
  })
  expect(ledger).toEqual([reworded, defect("B")])
  expect(ledger[0]).not.toHaveProperty("restates")
})

test("a restated entry stays open even when the verdict also retires it", () => {
  const ledger = advanceLedger([defect("A")], {
    resolved: ["L1"],
    findings: [{ ...defect("A again"), restates: "L1" }],
  })
  expect(ledger.map((entry) => entry.title)).toEqual(["A again"])
})

test("a restates id that names no open entry is a new class", () => {
  const ledger = advanceLedger([defect("A")], {
    findings: [{ ...defect("C"), restates: "L9" }],
  })
  expect(ledger.map((entry) => entry.title)).toEqual(["A", "C"])
  expect(ledger[1]).not.toHaveProperty("restates")
})

test("several findings restating one entry leave one entry holding every site", () => {
  const ledger = advanceLedger([defect("A"), defect("B")], {
    findings: [
      { ...defect("A in scope one"), note: "site one", restates: "L1" },
      { ...defect("A in scope two"), note: "site two", restates: "L1" },
    ],
  })
  expect(ledger.map((entry) => entry.title)).toEqual(["A in scope one", "B"])
  expect(classReports(ledger[0]).map(({ note }) => note)).toEqual(["site one", "site two"])
  expect(rejectionChecklist(ledger)).toContain("what would close A in scope two")
})

test("several findings restating one entry leave it with the highest severity any of them gave", () => {
  const restated = (severity?: Finding["severity"]): Finding => ({
    title: "A restated",
    restates: "L1",
    ...(severity !== undefined && { severity }),
  })
  const severityOf = (first?: Finding["severity"], second?: Finding["severity"]) =>
    advanceLedger([defect("A")], { findings: [restated(first), restated(second)] })[0]?.severity ??
    DEFAULT_FINDING_SEVERITY
  expect(severityOf("minor", "blocker")).toBe("blocker")
  expect(severityOf("blocker", "minor")).toBe("blocker")
  // A restatement with no severity blocks as the default, which outranks a minor one.
  expect(severityOf("minor", undefined)).toBe(DEFAULT_FINDING_SEVERITY)
  expect(severityOf(undefined, "minor")).toBe(DEFAULT_FINDING_SEVERITY)
})

test("a finding restating several entries replaces the first and closes the others into it", () => {
  const ledger = advanceLedger([defect("A"), defect("B"), defect("C")], {
    findings: [{ ...defect("A and C as one class"), restates: "L1, L3" }],
  })
  expect(ledger.map((entry) => entry.title)).toEqual(["A and C as one class", "B"])
})

test("same-title reports keep every restatement, site and fix in the ledger and the fix request", () => {
  const first = { ...defect("A"), title: "shared", restates: "L1" }
  const second = { ...defect("B"), title: "shared", restates: "L2", planRecord: true as const }
  const ledger = advanceLedger([defect("A"), defect("B")], { findings: [first, second] })
  expect(ledger.map((entry) => entry.title)).toEqual(["shared"])
  expect(ledger[0]?.additionalReports).toEqual([
    { ...defect("B"), title: "shared", planRecord: true },
  ])
  const checklist = rejectionChecklist(ledger)
  const section = reviewLedgerSection({ entries: ledger }, { kind: "above" })
  for (const rendered of [checklist, section]) {
    for (const title of ["A", "B"]) {
      expect(rendered).toContain(`docs/development/${title}.md:12`)
      expect(rendered).toContain(`what would close ${title}`)
      expect(rendered).toContain(`the evidence of ${title}`)
    }
  }
  const scopes = ["A", "B", "C"].map((name) => ({
    id: name,
    ranges: [{ file: `docs/development/${name}.md`, start: 1, end: 20 }],
    material: [],
  }))
  expect(touchedScopes(scopes, new Map(), ledger).map(({ id }) => id)).toEqual(["A", "B"])
  expect(hasUncoveredLedgerEntry(ledger, scopes.slice(0, 1))).toBe(true)
  expect(uncoveredOpenFindings(ledger, scopes.slice(0, 1)).uncovered).toEqual(ledger)
})

test("the fixer's checklist names every class still open", () => {
  const checklist = rejectionChecklist([defect("A"), defect("B")])
  expect(checklist).toContain("fix every site of each defect class")
  expect(checklist).toContain("A")
  expect(checklist).toContain("B")
  expect(checklist).toContain("what would close A")
})

test("a fix request past its byte bound is refused whole, leaving the full ledger intact", () => {
  const note = "ç".repeat(MAX_REJECTION_CHECKLIST_BYTES / 2)
  const ledger = [{ ...defect("A"), note }]
  expect(() => rejectionChecklist(ledger)).toThrow(`exceeds ${MAX_REJECTION_CHECKLIST_BYTES} bytes`)
  expect(ledger).toEqual([{ ...defect("A"), note }])
})

test("the checklist asks for the smallest change at a site, not a rewrite", () => {
  const checklist = rejectionChecklist([defect("A")])
  expect(checklist).toContain("smallest change that makes the claim true")
  expect(checklist).toContain("keep the wording of a sentence the finding does not name")
})

const OPEN = { entries: [defect("A"), defect("B")], rejectedHead: "abc123" }
const HUNK = "+++ b/docs/development/A.md\n@@ -12 +12 @@\n+fixed"

test("a packet's ledger lists every open class under its id, whatever it shows of the changes", () => {
  for (const changes of [
    { kind: "unmeasured" },
    { kind: "above" },
    { kind: "scope", diff: HUNK },
    { kind: "scope", diff: "" },
  ] as const) {
    const section = reviewLedgerSection(OPEN, changes)
    expect(section).toContain("rejected snapshot abc123")
    expect(section).toContain("- L1: [major] A (docs/development/A.md:12)\n  the evidence of A")
    expect(section).toContain("- L2: [major] B (docs/development/B.md:12)\n  the evidence of B")
  }
})

test("a ledger raised under an earlier contract revision says so, and only then", () => {
  const moved = reviewLedgerSection({ ...OPEN, contractChanged: true }, { kind: "unmeasured" })
  expect(moved).toContain(
    `the evidence of B\n  Suggested fix: what would close B${CONTRACT_CHANGED_NOTE}\n\n# Changes since`,
  )
  expect(moved).toContain("whose reading an amendment names as superseded, is retired")
  expect(reviewLedgerSection(OPEN, { kind: "unmeasured" })).not.toContain(
    CONTRACT_CHANGED_NOTE.trim(),
  )
})

test("a range scope's ledger shows the hunks the scope holds and says who judges the rest", () => {
  const section = reviewLedgerSection(OPEN, { kind: "scope", diff: HUNK })
  expect(section).toContain(
    `# Changes since the rejected snapshot\nOnly the hunks your scope holds are shown; each other hunk is judged by the reviewer of the scope that holds it.\n\`\`\`diff\n${HUNK}\n\`\`\``,
  )
})

test("a range scope no change touches is told so, with no empty diff", () => {
  const section = reviewLedgerSection(OPEN, { kind: "scope", diff: "" })
  expect(section).toContain(
    "# Changes since the rejected snapshot\nNone of them touches your scope; each hunk is judged by the reviewer of the scope that holds it.",
  )
  expect(section).not.toContain("```diff")
})

test("a packet whose diff under review is the changes names that diff instead of repeating it", () => {
  const section = reviewLedgerSection(OPEN, { kind: "above" })
  expect(section).toContain(
    "# Changes since the rejected snapshot\nThey are the diff under review above.",
  )
  expect(section).not.toContain("```diff")
})

test("changes that could not be measured send the packet to the whole diff", () => {
  expect(reviewLedgerSection(OPEN, { kind: "unmeasured" })).toContain(
    "(the changes since abc123 could not be measured; judge the whole diff)",
  )
  expect(reviewLedgerSection({ entries: OPEN.entries }, { kind: "unmeasured" })).toContain(
    "(the rejected snapshot is unknown; judge the whole diff)",
  )
})

test("hasUncoveredLedgerEntry and uncoveredOpenFindings retain uncovered or fileless open findings", () => {
  const scopes = [{ id: "S1", ranges: [{ file: "src/a.ts", start: 1, end: 20 }], material: [] }]
  const covered = { ...defect("Covered"), file: "src/a.ts:10" }
  const uncovered = { ...defect("Uncovered"), file: "src/b.ts:5" }
  const fileless: Finding = { title: "Cross-file contract", severity: "major" }
  expect(hasUncoveredLedgerEntry([covered], scopes)).toBe(false)
  expect(hasUncoveredLedgerEntry([covered, fileless], scopes)).toBe(true)
  expect(hasUncoveredLedgerEntry([covered, uncovered], scopes)).toBe(true)
  expect(uncoveredOpenFindings([covered, uncovered], scopes, ["L1"]).uncovered).toEqual([uncovered])
  expect(uncoveredOpenFindings([covered, uncovered], scopes, ["L1", "L2"]).uncovered).toEqual([])
})
