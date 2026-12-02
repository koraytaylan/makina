import { describe, expect, test } from "bun:test"
import { jsonSpans, parseJsonSpan, someNestedRecord } from "../src/jsonSpans.ts"

/** Nesting deep enough to overflow a recursive walk. */
const DEEP_NESTING = 100_000

describe("parseJsonSpan", () => {
  test("parses a balanced valid span and returns undefined for a malformed one", () => {
    const text = 'a {"ok":1} b {"broken":} c'
    const [valid, malformed] = jsonSpans(text)
    expect(parseJsonSpan(text, valid)).toEqual({ ok: 1 })
    expect(parseJsonSpan(text, malformed)).toBeUndefined()
  })
})

describe("someNestedRecord", () => {
  const hasFlag = (record: Record<string, unknown>): boolean => record.flag === true

  test.each([
    { raw: { flag: true }, expected: true },
    { raw: { outer: { inner: [{ flag: true }] } }, expected: true },
    { raw: [{ flag: false }, { other: { flag: true } }], expected: true },
    { raw: { flag: false, nested: [1, "x", null] }, expected: false },
    { raw: null, expected: false },
    { raw: "flag", expected: false },
  ])("finds a matching record at any depth in %j", ({ raw, expected }) => {
    expect(someNestedRecord(raw, hasFlag)).toBe(expected)
  })

  test("never tests an array itself as a record", () => {
    const seen: unknown[] = []
    someNestedRecord([[{ a: 1 }]], (record) => {
      seen.push(record)
      return false
    })
    expect(seen).toEqual([{ a: 1 }])
  })

  test("walks deeply nested input without exhausting the call stack", () => {
    let raw: unknown = { flag: true }
    for (let depth = 0; depth < DEEP_NESTING; depth += 1) {
      raw = { child: raw }
    }
    expect(someNestedRecord(raw, hasFlag)).toBe(true)
  })
})
