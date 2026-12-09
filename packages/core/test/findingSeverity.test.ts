import { expect, test } from "bun:test"
import { higherSeverity } from "../src/findingSeverity.ts"

test("the higher of two severities is the more severe, and an absent one is the default", () => {
  expect(higherSeverity("minor", "blocker")).toBe("blocker")
  expect(higherSeverity("blocker", "major")).toBe("blocker")
  expect(higherSeverity("minor", "minor")).toBe("minor")
  expect(higherSeverity("minor", undefined)).toBe("major")
  expect(higherSeverity(undefined, undefined)).toBe("major")
})
