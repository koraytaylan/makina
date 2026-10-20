import { expect, test } from "bun:test"
import { PLAN_NUMBER_WIDTH, planDirectoryPattern, planTitlePattern } from "../src/patterns.ts"

test("plan directory and title patterns share the plan-number width", () => {
  const number = "7".repeat(PLAN_NUMBER_WIDTH)
  expect(planDirectoryPattern.test(`${number}-a-plan`)).toBe(true)
  expect(planDirectoryPattern.test(`${number}7-a-plan`)).toBe(false)
  expect(planDirectoryPattern.test(`${number.slice(1)}-a-plan`)).toBe(false)
  expect(planDirectoryPattern.test(`${number}-A-plan`)).toBe(false)
  expect(planDirectoryPattern.test(`${number}-a--plan`)).toBe(false)
  expect(planTitlePattern.exec(`# Plan ${number} — Title — subtitle`)?.groups?.title).toBe("Title")
  expect(planTitlePattern.exec(`intro\n# Plan ${number} — Second line`)?.groups?.title).toBe(
    "Second line",
  )
  expect(planTitlePattern.test(`# Plan ${number}7 — Too wide`)).toBe(false)
})
