import { expect, test } from "bun:test"
import { countOf } from "../src/countText.ts"

test("a count names its noun in the singular only for one", () => {
  expect(countOf(0, "plan")).toBe("0 plans")
  expect(countOf(1, "plan")).toBe("1 plan")
  expect(countOf(2, "plan")).toBe("2 plans")
})
