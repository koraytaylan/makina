import { expect, test } from "bun:test"
import { combinedProtectedFinding, findingTouchesPlanRecord } from "../src/planAmendment.ts"

const PLAN = "docs/plans/01-x"
const CHECKOUT = "/runs/01-x/wt/plan"

test.each([
  { file: `${PLAN}/PLAN.md`, expected: true },
  { file: `${PLAN}/tasks/0101-a.md:12-20`, expected: true },
  { file: `./${PLAN}/ARCHITECTURE.md:4:2`, expected: true },
  { file: ` docs\\plans\\01-x\\PLAN.md `, expected: true },
  { file: `docs//plans/01-x/PLAN.md`, expected: true },
  { file: PLAN, expected: true },
  { file: `${CHECKOUT}/${PLAN}/PLAN.md:3`, expected: true },
  { file: `${PLAN}y/PLAN.md`, expected: false },
  { file: `${PLAN}-follow-up/NOTES.md`, expected: false },
  { file: "src/x.ts:2", expected: false },
  { file: `/elsewhere/${PLAN}/PLAN.md`, expected: false },
  { file: undefined, expected: false },
])("a finding on $file is protected only inside the plan record", ({ file, expected }) => {
  expect(findingTouchesPlanRecord({ title: "t", severity: "major", file }, PLAN, CHECKOUT)).toBe(
    expected,
  )
})

test("a note that cites a plan criterion never makes a source finding protected", () => {
  expect(
    findingTouchesPlanRecord(
      {
        title: "behavior misses the criterion",
        severity: "major",
        file: "src/x.ts:4",
        note: `see ${PLAN}/PLAN.md "Done when"`,
      },
      PLAN,
    ),
  ).toBe(false)
})

test("a lone protected finding reaches the amendment packet unchanged", () => {
  const finding = { title: "criterion", severity: "minor" as const, file: `${PLAN}/PLAN.md` }
  expect(combinedProtectedFinding([finding])).toBe(finding)
})

test("several protected findings fold losslessly into one numbered escalation", () => {
  const combined = combinedProtectedFinding([
    { title: "a", severity: "minor", file: `${PLAN}/PLAN.md`, note: "na", fix: "fa" },
    { title: "b", file: `${PLAN}/PLAN.md` },
    { title: "c", severity: "blocker", file: `${PLAN}/STATUS.md`, note: "nc", fix: "fc" },
  ])
  expect(combined).toEqual({
    title: "3 protected plan-record findings: a; b; c",
    severity: "blocker",
    file: `${PLAN}/PLAN.md, ${PLAN}/STATUS.md`,
    note: `\n1. [minor] a (${PLAN}/PLAN.md): na\n2. [major] b (${PLAN}/PLAN.md): not specified\n3. [blocker] c (${PLAN}/STATUS.md): nc`,
    fix: `apply each numbered change only where the owner authorization record explicitly authorizes it, and report every numbered change it does not cover:\n1. [minor] a (${PLAN}/PLAN.md): fa\n2. [major] b (${PLAN}/PLAN.md): not specified\n3. [blocker] c (${PLAN}/STATUS.md): fc`,
  })
})
