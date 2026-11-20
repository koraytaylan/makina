import { expect, test } from "bun:test"
import { countOf } from "../src/countText.ts"

test("a count names its noun in the singular only for one", () => {
  expect(countOf(0, "plan")).toBe("0 plans")
  expect(countOf(1, "plan")).toBe("1 plan")
  expect(countOf(2, "plan")).toBe("2 plans")
})

test("a noun ending in a sibilant takes es in the plural", () => {
  expect(countOf(1, "defect class")).toBe("1 defect class")
  expect(countOf(2, "defect class")).toBe("2 defect classes")
  expect(countOf(2, "branch")).toBe("2 branches")
})
