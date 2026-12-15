import { expect, test } from "bun:test"
import {
  codePointPrefix,
  END_CUT_MARK,
  excerpt,
  excerptEnd,
  MAX_ROLE_SUMMARY_CHARACTERS,
  printableExcerpt,
  printableLines,
  printableStart,
} from "../src/excerpt.ts"

/** Control and separator characters, each of which printableLines must print as a space. */
const BELL = "\u0007"
const SEPARATOR = "\u2028"
const ESCAPE = "\u001B"
const CARRIAGE_RETURN = "\r"
const NEXT_LINE = "\u0085"
const PARAGRAPH_SEPARATOR = "\u2029"
/** Printable check: any control, line separator or paragraph separator character. */
const UNPRINTABLE_PATTERN = /[\p{Cc}\p{Zl}\p{Zp}]/u
/** Code units of the Basic Multilingual Plane, where every control and separator character sits. */
const BASIC_MULTILINGUAL_PLANE_SIZE = 0x1_00_00

/** A small bound that still holds the omission marker and some kept text on each side. */
const SMALL_LIMIT = 40
const OMISSION_MARKER = /\.\.\.\[(?<count>\d+) characters omitted\]\.\.\./u
const PAIR = "\u{1F600}"

test("text within the bound is returned unchanged", () => {
  expect(excerpt("", SMALL_LIMIT)).toBe("")
  const exact = "x".repeat(SMALL_LIMIT)
  expect(excerpt(exact, SMALL_LIMIT)).toBe(exact)
  const summary = "COMPLETE ".repeat(MAX_ROLE_SUMMARY_CHARACTERS / "COMPLETE ".length)
  expect(excerpt(summary, MAX_ROLE_SUMMARY_CHARACTERS)).toBe(summary)
})

test("over-limit text keeps an equal head and tail around an exact omission marker", () => {
  const text = `${"h".repeat(SMALL_LIMIT)}${"m".repeat(SMALL_LIMIT)}${"t".repeat(SMALL_LIMIT)}`
  const quoted = excerpt(text, SMALL_LIMIT)
  expect(quoted.length).toBeLessThanOrEqual(SMALL_LIMIT)
  const match = OMISSION_MARKER.exec(quoted)
  expect(match).not.toBeNull()
  const head = quoted.slice(0, match?.index)
  const tail = quoted.slice((match?.index ?? 0) + (match?.[0].length ?? 0))
  expect(head.length).toBeGreaterThan(0)
  expect(head.length).toBe(tail.length)
  expect(text.startsWith(head)).toBe(true)
  expect(text.endsWith(tail)).toBe(true)
  expect(Number(match?.[1])).toBe(text.length - head.length - tail.length)
})

test("a cut next to a surrogate pair omits the whole pair instead of splitting it", () => {
  const plain = "a".repeat(SMALL_LIMIT * 2)
  const kept = excerpt(plain, SMALL_LIMIT).indexOf("...")
  // Put a pair across the head cut and another across the tail cut.
  const text = `${"a".repeat(kept - 1)}${PAIR}${"b".repeat(SMALL_LIMIT * 2)}${PAIR}${"c".repeat(kept - 1)}`
  const quoted = excerpt(text, SMALL_LIMIT)
  expect(quoted.length).toBeLessThanOrEqual(SMALL_LIMIT)
  expect(quoted).toStartWith("a".repeat(kept - 1))
  expect(quoted).toEndWith("c".repeat(kept - 1))
  expect(quoted).not.toContain(PAIR)
  // No lone surrogate survives either cut.
  expect(quoted.isWellFormed()).toBe(true)
  const omitted = Number(OMISSION_MARKER.exec(quoted)?.groups?.count)
  expect(omitted).toBe(text.length - (kept - 1) * 2)
})

test("a pair wholly inside the kept head and tail is preserved", () => {
  const text = `${PAIR}${"m".repeat(SMALL_LIMIT * 2)}${PAIR}`
  const quoted = excerpt(text, SMALL_LIMIT)
  expect(quoted).toStartWith(PAIR)
  expect(quoted).toEndWith(PAIR)
  expect(quoted.isWellFormed()).toBe(true)
})

test("printableLines keeps each line break and makes every other control or separator character a space", () => {
  const text = `a${BELL}b\ncd${SEPARATOR}e${ESCAPE}f${CARRIAGE_RETURN}g${NEXT_LINE}h${PARAGRAPH_SEPARATOR}i\nj\tk\u007Fl\u0000m`
  const printed = printableLines(text)
  expect(printed).toBe("a b\ncd e f g h i\nj k l m")
  expect(printed.length).toBe(text.length)
  expect(printed.replaceAll("\n", "")).not.toMatch(UNPRINTABLE_PATTERN)
  const everyUnprintable = Array.from({ length: BASIC_MULTILINGUAL_PLANE_SIZE }, (_, code) =>
    String.fromCharCode(code),
  ).filter((char) => char !== "\n" && UNPRINTABLE_PATTERN.test(char))
  expect(everyUnprintable.length).toBeGreaterThan(0)
  expect(printableLines(everyUnprintable.join("x"))).toBe(everyUnprintable.map(() => " ").join("x"))
})

/** The bound the printableExcerpt test puts on its over-long text, short enough that the text needs bounding. */
const PRINTABLE_EXCERPT_LIMIT = 40
/** Length of the run of text after the line break, longer than PRINTABLE_EXCERPT_LIMIT. */
const LONG_RUN_LENGTH = 60

test("printableExcerpt bounds the printable form of a text, so an over-long multi-line text is one bounded line", () => {
  const text = `a${BELL}b\n${"c".repeat(LONG_RUN_LENGTH)}`
  const bounded = printableExcerpt(text, PRINTABLE_EXCERPT_LIMIT)
  expect(bounded).toBe("a b c...[54 characters omitted]...ccccc")
  expect(bounded.length).toBeLessThanOrEqual(PRINTABLE_EXCERPT_LIMIT)
  expect(UNPRINTABLE_PATTERN.test(bounded)).toBe(false)
})

test("codePointPrefix backs off one unit only when the cut would split a surrogate pair", () => {
  const pair = "😀"
  const text = `a${pair}b`
  const pairStart = text.indexOf(pair)
  const pairEnd = pairStart + pair.length
  expect(codePointPrefix(text, 0)).toBe("")
  expect(codePointPrefix(text, pairStart)).toBe("a")
  expect(codePointPrefix(text, pairStart + 1)).toBe("a")
  expect(codePointPrefix(text, pairEnd)).toBe(`a${pair}`)
  expect(codePointPrefix(text, text.length)).toBe(text)
  expect(codePointPrefix(text, text.length + 1)).toBe(text)
})

test("excerptEnd marks a cut at the start and leaves a split pair out", () => {
  expect(excerptEnd("ok", "ok".length)).toBe("ok")
  expect(excerptEnd("abc", 0)).toBe("")
  expect(excerptEnd("abc", END_CUT_MARK.length)).toBe(END_CUT_MARK)
  expect(excerptEnd(`go${PAIR}on`, END_CUT_MARK.length + 1 + "on".length)).toBe(`${END_CUT_MARK}on`)
})

test("printableStart keeps a fitting text whole and cuts a longer one at its end on a code point boundary", () => {
  const fitting = "ok\tdone"
  expect(printableStart(fitting, fitting.length)).toBe("ok done")
  // The mark takes the last unit of the room, and the kept start loses its trailing blanks.
  const spaced = "abc   defgh"
  expect(printableStart(spaced, "abc   ".length + END_CUT_MARK.length)).toBe(`abc${END_CUT_MARK}`)
  // A cut inside a surrogate pair leaves the pair out whole.
  const paired = `go${PAIR}on`
  expect(printableStart(paired, "go".length + 1 + END_CUT_MARK.length)).toBe(`go${END_CUT_MARK}`)
  expect(printableStart(paired, 0)).toBe("")
})
