import { expect, test } from "bun:test"
import { quotedDataLines } from "../src/intakeText.ts"
import { withoutQuotedData } from "../src/quotedData.ts"
import { quotedDigest } from "./quotedFixture.ts"

const DIGEST = quotedDigest("first")
const OTHER = quotedDigest("second")
/** The start of a digest that a marker line carries. */
const MARKER_DIGITS = 16
const MARKER = DIGEST.slice(0, MARKER_DIGITS)
const OTHER_MARKER = OTHER.slice(0, MARKER_DIGITS)
const UNCLOSED_LINES = 20_000
const LINEAR_TIME_BOUND_MS = 2000

test("a framed quotation is removed whole, with its marker lines", () => {
  const frame = quotedDataLines("ITEM", DIGEST, { text: "[INV-9] and **Steps:**" })
  expect(withoutQuotedData(["before", ...frame, "after"].join("\n"))).toBe("before\nafter")
})

test("several frames are removed and the text between them kept", () => {
  const first = quotedDataLines("ITEM", DIGEST, { a: 1 })
  const second = quotedDataLines("TASK", OTHER, { b: 2 })
  expect(withoutQuotedData([...first, "middle", ...second].join("\n"))).toBe("middle")
})

test("a BEGIN line no END line closes removes nothing", () => {
  const text = `BEGIN ITEM ${MARKER}\n[INV-9]\nEND ITEM ${OTHER_MARKER}`
  expect(withoutQuotedData(text)).toBe(text)
})

test("a BEGIN line whose digits are not sixteen hex digits opens no frame", () => {
  const text = "BEGIN ITEM abc\n[INV-9]\nEND ITEM abc"
  expect(withoutQuotedData(text)).toBe(text)
})

test("text with CRLF line breaks is read the same, and the result uses LF", () => {
  const frame = quotedDataLines("ITEM", DIGEST, "x")
  expect(withoutQuotedData(["a", ...frame, "b"].join("\r\n"))).toBe("a\nb")
})

test("a frame never ends at a different frame's END line", () => {
  const text = [
    `BEGIN ITEM ${MARKER}`,
    `END TASK ${MARKER}`,
    "still inside",
    `END ITEM ${MARKER}`,
    "kept",
  ].join("\n")
  expect(withoutQuotedData(text)).toBe("kept")
})

test("text without a frame is returned as it stands", () => {
  expect(withoutQuotedData("one\ntwo")).toBe("one\ntwo")
  expect(withoutQuotedData("")).toBe("")
})

test("many unclosed BEGIN lines are judged in linear time", () => {
  const lines = Array.from({ length: UNCLOSED_LINES }, () => `BEGIN ITEM ${MARKER}`)
  const started = performance.now()
  expect(withoutQuotedData(lines.join("\n"))).toBe(lines.join("\n"))
  expect(performance.now() - started).toBeLessThan(LINEAR_TIME_BOUND_MS)
})
