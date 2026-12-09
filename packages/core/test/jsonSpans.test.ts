import { describe, expect, test } from "bun:test"
import { jsonSpans, parseJsonSpan, someNestedRecord } from "../src/jsonSpans.ts"

/** Nesting deep enough to overflow a recursive walk. */
const DEEP_NESTING = 100_000

/** Opening braces in the shorter of the two cut-off replies the linear-work test compares. */
const CUT_OFF_BRACES = 1000

/**
 * The most a scan's reads may grow when its text doubles and still count as linear: linear work
 * doubles, quadratic work quadruples.
 */
const LINEAR_GROWTH_BOUND = 3

/** `text` as jsonSpans reads it, counting every read: each character taken and each method looked up. */
function countedText(text: string): { text: string; reads: () => number } {
  let reads = 0
  const counted = new Proxy(new Object(text), {
    get: (target, property) => {
      reads += 1
      const value: unknown = Reflect.get(target, property)
      if (typeof value === "function") {
        return value.bind(target)
      }
      return value
    },
  })
  return { text: counted as string, reads: () => reads }
}

/** A reply cut off inside a string of escaped JSON: no brace of it closes, whichever one a scan starts from. */
function cutOffReply(braces: number): string {
  return `{"${'{\\"'.repeat(braces)}`
}

describe("jsonSpans", () => {
  test("finds a complete object after a stray brace and a brace inside a string that never closes", () => {
    const text = 'a stray { and a quote " then {"verdict":"ACCEPT"} and {"note":"{"}'
    expect(jsonSpans(text).map(([start, end]) => text.slice(start, end))).toEqual([
      '{"verdict":"ACCEPT"}',
      '{"note":"{"}',
    ])
  })

  test("reads a reply cut off inside a string of escaped JSON in work linear in its length", () => {
    const short = countedText(cutOffReply(CUT_OFF_BRACES))
    const long = countedText(cutOffReply(CUT_OFF_BRACES * 2))
    expect(jsonSpans(short.text)).toEqual([])
    expect(jsonSpans(long.text)).toEqual([])
    expect(long.reads() / short.reads()).toBeLessThan(LINEAR_GROWTH_BOUND)
  })
})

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
