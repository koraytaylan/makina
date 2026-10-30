import { expect, test } from "bun:test"
import {
  failureText,
  MAX_FAILURE_DIAGNOSTIC_CHARACTERS,
  MAX_FAILURE_DIAGNOSTICS,
} from "../src/claude/roleFailure.ts"
import { excerpt } from "../src/excerpt.ts"

/** How many diagnostic caps long the oversized result text in these tests is. */
const RESULT_OVERSIZE_FACTOR = 1000

test("an errored result's failure text keeps its result, then the first capped diagnostics of its errors list", () => {
  const long = "x".repeat(MAX_FAILURE_DIAGNOSTIC_CHARACTERS * 2)
  const extra = Array.from({ length: MAX_FAILURE_DIAGNOSTICS }, (_, index) => `diagnostic ${index}`)
  const record = {
    subtype: "error_during_execution",
    errors: ["API Error: 529 overloaded", long, ...extra],
  }
  const kept = [
    "API Error: 529 overloaded",
    excerpt(long, MAX_FAILURE_DIAGNOSTIC_CHARACTERS),
    ...extra.slice(0, MAX_FAILURE_DIAGNOSTICS - 2),
  ]
  expect(failureText(record)).toBe(kept.join("; "))
  expect(failureText({ result: "Request interrupted", errors: ["API Error: 529"] })).toBe(
    "Request interrupted; API Error: 529",
  )
})

test("an errored result's own result text is bounded by the same cap as its diagnostics", () => {
  const long = "r".repeat(MAX_FAILURE_DIAGNOSTIC_CHARACTERS * RESULT_OVERSIZE_FACTOR)
  const text = failureText({ subtype: "error_during_execution", result: long, errors: [] })
  expect(text).toBe(excerpt(long, MAX_FAILURE_DIAGNOSTIC_CHARACTERS))
  expect(text.length).toBeLessThanOrEqual(MAX_FAILURE_DIAGNOSTIC_CHARACTERS)
})

test("an errored result with neither text nor diagnostics fails with its subtype, else a generic error", () => {
  expect(failureText({ subtype: "error_max_turns", result: "", errors: [] })).toBe(
    "error_max_turns",
  )
  expect(failureText({ errors: [""] })).toBe("error")
})
