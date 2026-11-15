import { expect, test } from "bun:test"
import { MAX_BLOCKER_CHARACTERS, selfRepairInstructions } from "../src/selfRepair.ts"

const PLAN = "docs/plans/0001-result"

test("the repair request quotes a blocker with its gate output whole up to the blocker bound", () => {
  const header = "final plan gate look failed\n"
  const cause = `${header}${"x".repeat(MAX_BLOCKER_CHARACTERS - header.length)}`
  expect(selfRepairInstructions({ planPath: PLAN, cause, attempts: [] })).toContain(cause)
  const longer = `${cause}${"y".repeat(MAX_BLOCKER_CHARACTERS)}`
  const text = selfRepairInstructions({ planPath: PLAN, cause: longer, attempts: [] })
  expect(text).not.toContain(longer)
  expect(text).toContain(header)
})
