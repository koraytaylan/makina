import { expect, test } from "bun:test"
import { advanceLedger, rejectionChecklist } from "../src/taskReviewLedger.ts"
import type { Finding } from "../src/types.ts"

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

test("the fixer's checklist names every class still open", () => {
  const checklist = rejectionChecklist([defect("A"), defect("B")])
  expect(checklist).toContain("fix every site of each defect class")
  expect(checklist).toContain("A")
  expect(checklist).toContain("B")
  expect(checklist).toContain("what would close A")
})

test("the checklist asks for the smallest change at a site, not a rewrite", () => {
  const checklist = rejectionChecklist([defect("A")])
  expect(checklist).toContain("smallest change that makes the claim true")
  expect(checklist).toContain("keep the wording of a sentence the finding does not name")
})
