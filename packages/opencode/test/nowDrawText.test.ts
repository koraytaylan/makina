/** The run panel's line arithmetic: cuts that never split a wide glyph, value placement, wrapping and failure lines. */
import { expect, test } from "bun:test"
import { displayWidth } from "@makina/core/dashboardWaveLabels.ts"
import {
  cutPieces,
  drawLine,
  failureText,
  middleCut,
  padded,
  piece,
  piecesWidth,
  wrapText,
} from "../src/nowDrawText.ts"
import { isNarrow, progressBarWidth, runViewContentWidth } from "../src/runViewLayout.ts"

/** The columns the cases below place their text in. */
const WIDTH = {
  cut: 10,
  emoji: 4,
  piece: 5,
  line: 30,
  crowded: 12,
  value: 14,
  name: 8,
  squeezed: 5,
  wrap: 9,
  wrapRows: 4,
  wrapShort: 2,
  wrapWord: 6,
  wrapWide: 5,
  failure: 40,
  narrow: 31,
  middle: 9,
  narrowContent: 43,
  wideContent: 44,
  measured: 60,
  tinyBar: 10,
  barFloor: 8,
  padding: 2,
  unmeasured: 33,
} as const

const TITLE = "日本語".repeat(WIDTH.piece)
const NAMES = "日本語日本語"
const LONG_PATH = "/path".repeat(WIDTH.cut * WIDTH.padding)

/** The text of a line's pieces, joined. */
function textOf(pieces: readonly { text: string }[] | undefined): string {
  return (pieces ?? []).map((entry) => entry.text).join("")
}

test("a cut ends the overflowing piece in an ellipsis and never splits a wide glyph", () => {
  const cut = cutPieces([piece(TITLE, "text")], WIDTH.cut)
  expect(piecesWidth(cut)).toBeLessThanOrEqual(WIDTH.cut)
  expect(textOf(cut).endsWith("…")).toBe(true)
  const emoji = cutPieces([piece("👪👪👪", "text")], WIDTH.emoji)
  expect(piecesWidth(emoji)).toBeLessThanOrEqual(WIDTH.emoji)
})

test("pieces that fit are kept whole and the rest of a long line is dropped", () => {
  const kept = cutPieces([piece("ab", "text"), piece("cdefghij", "muted")], WIDTH.piece)
  expect(kept.map((entry) => entry.text)).toEqual(["ab", "cd…"])
  expect(cutPieces([piece("ab", "text")], WIDTH.piece)).toEqual([piece("ab", "text")])
})

test("a line places its value at the right, and the value gives way when the text would be left too little", () => {
  const placed = drawLine(WIDTH.line, [piece("title", "text")], [piece("12:00", "muted")])
  expect(textOf(placed.left)).toBe("title")
  expect(textOf(placed.right)).toBe("12:00")
  const crowded = drawLine(
    WIDTH.crowded,
    [piece("a long title here", "text")],
    [piece("12:00", "muted")],
  )
  expect(crowded.right).toBeUndefined()
  expect(piecesWidth(crowded.left)).toBeLessThanOrEqual(WIDTH.crowded)
  const wide = drawLine(WIDTH.value, [piece(NAMES, "text")], [piece("12:00", "muted")])
  expect(piecesWidth(wide.left) + piecesWidth(wide.right)).toBeLessThanOrEqual(WIDTH.value)
})

test("padding fills to the display width of a wide name", () => {
  expect(displayWidth(padded("日本", WIDTH.name))).toBe(WIDTH.name)
  expect(displayWidth(padded(NAMES, WIDTH.squeezed))).toBeLessThanOrEqual(WIDTH.squeezed)
})

test("wrapping breaks on spaces, cuts a word wider than a line and ends the last line with an ellipsis", () => {
  expect(wrapText("one two three four", WIDTH.wrap, WIDTH.wrapRows)).toEqual([
    "one two",
    "three",
    "four",
  ])
  expect(wrapText("one two three four", WIDTH.wrap, WIDTH.wrapShort)).toEqual([
    "one two",
    "three fo…",
  ])
  expect(wrapText("abcdefghijkl", WIDTH.wrapWord, WIDTH.wrapRows)).toEqual(["abcde…"])
  for (const line of wrapText("日本語 の 長い 文章 です", WIDTH.wrapWord, WIDTH.wrapWide)) {
    expect(displayWidth(line)).toBeLessThanOrEqual(WIDTH.wrapWord)
  }
})

test("a failure that fits is shown whole and one that does not keeps its subject and the end of its cause", () => {
  expect(failureText("0001-a: bad", WIDTH.failure)).toBe("makina: 0001-a: bad")
  const long = failureText(`0001-a: ENOENT ${LONG_PATH}/stages.json: missing`, WIDTH.narrow)
  expect(displayWidth(long)).toBeLessThanOrEqual(WIDTH.narrow)
  expect(long.startsWith("makina: 0001-a: ")).toBe(true)
  expect(long).toContain("…")
  expect(long.endsWith("ng")).toBe(true)
  expect(displayWidth(middleCut(NAMES.repeat(WIDTH.piece), WIDTH.middle))).toBeLessThanOrEqual(
    WIDTH.middle,
  )
})

test("the narrow rule is under 44 content columns, and the bar fills what its counter leaves", () => {
  expect(isNarrow(WIDTH.narrowContent)).toBe(true)
  expect(isNarrow(WIDTH.wideContent)).toBe(false)
  expect(runViewContentWidth(0)).toBe(WIDTH.unmeasured)
  expect(runViewContentWidth(WIDTH.measured)).toBe(WIDTH.measured - WIDTH.padding)
  expect(progressBarWidth(WIDTH.measured, " 3/8")).toBe(WIDTH.measured - " 3/8".length)
  expect(progressBarWidth(WIDTH.tinyBar, " 3/8 and a very long tail")).toBe(WIDTH.barFloor)
})
