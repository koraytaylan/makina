import { expect, test } from "bun:test"
import { nextLedger, openLedger, rejectionChecklist } from "../src/taskReviewLedger.ts"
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
  expect(openLedger(ledger, []).map((entry) => entry.title)).toEqual(["A", "B"])
  expect(openLedger(ledger, ["L1"]).map((entry) => entry.title)).toEqual(["B"])
  expect(openLedger(ledger, ["L9"]).map((entry) => entry.title)).toEqual(["A", "B"])
})

test("a class raised again replaces its earlier entry and a new class follows it", () => {
  const ledger = nextLedger(openLedger([defect("A"), defect("B")], ["L1"]), [
    defect("A"),
    defect("C"),
  ])
  expect(ledger.map((entry) => entry.title)).toEqual(["B", "A", "C"])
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
