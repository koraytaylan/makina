import { expect, test } from "bun:test"
import {
  failureText,
  MAX_FAILURE_DIAGNOSTIC_CHARACTERS,
  MAX_FAILURE_DIAGNOSTICS,
} from "../src/claude/roleFailure.ts"

/** How many diagnostic caps long the oversized result text in these tests is. */
const RESULT_OVERSIZE_FACTOR = 1000
/** Characters the head and the tail each keep of a 1000-character result under the 500-character cap. */
const KEPT_PER_END = 234
/** Characters the omission marker reports removed from the middle of that 1000-character result. */
const OMITTED_MIDDLE = 532
/** Characters the head and the tail each keep of the 500000-character result under the same cap. */
const KEPT_PER_END_OVERSIZE = 233
/** Characters the omission marker reports removed from the middle of the 500000-character result. */
const OMITTED_MIDDLE_OVERSIZE = 499_534

test("an errored result's failure text keeps its result, then the first capped diagnostics of its errors list", () => {
  const long = "x".repeat(MAX_FAILURE_DIAGNOSTIC_CHARACTERS * 2)
  const extra = Array.from({ length: MAX_FAILURE_DIAGNOSTICS }, (_, index) => `diagnostic ${index}`)
  const record = {
    subtype: "error_during_execution",
    errors: ["API Error: 529 overloaded", long, ...extra],
  }
  const kept = [
    "API Error: 529 overloaded",
    `${"x".repeat(KEPT_PER_END)}...[${OMITTED_MIDDLE} characters omitted]...${"x".repeat(KEPT_PER_END)}`,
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
  expect(text).toBe(
    `${"r".repeat(KEPT_PER_END_OVERSIZE)}...[${OMITTED_MIDDLE_OVERSIZE} characters omitted]...${"r".repeat(KEPT_PER_END_OVERSIZE)}`,
  )
  expect(text.length).toBeLessThanOrEqual(MAX_FAILURE_DIAGNOSTIC_CHARACTERS)
})

test("an errored result with neither text nor diagnostics fails with its subtype, else a generic error", () => {
  expect(failureText({ subtype: "error_max_turns", result: "", errors: [] })).toBe(
    "error_max_turns",
  )
  expect(failureText({ errors: [""] })).toBe("error")
})
