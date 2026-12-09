/**
 * The grammar of a framed quotation, read back: a `BEGIN <label> <digest>` line, the quoted text, and
 * the next line that is exactly the matching `END` line. The frame is written by `quotedDataLines`
 * (`packages/core/src/intakeText.ts`), whose digest the quoted text cannot spell, so no text inside
 * a frame can close it early.
 */
import { lineBreakPattern } from "./patterns.ts"

/** The opening marker line of a frame: its label, then the 16 hex digits of the quoted value's digest. */
const FRAME_OPENING = /^BEGIN (?<marker>\S.* [0-9a-f]{16})$/u

/**
 * `text` without every framed quotation: each `BEGIN` line, everything up to and including the next
 * line that is exactly `END` with the same label and digits, is removed. A `BEGIN` line that no
 * later `END` line closes removes nothing, and the lines after it are read as plain text. Line breaks
 * of the result are LF.
 */
function withoutQuotedData(text: string): string {
  const lines = text.split(lineBreakPattern)
  const kept: string[] = []
  // A marker with no closing line after some point has none after any later one either.
  const unclosed = new Set<string>()
  let index = 0
  while (index < lines.length) {
    const line = lines[index] ?? ""
    const marker = FRAME_OPENING.exec(line)?.groups?.marker
    const end = closingLine(lines, index, marker, unclosed)
    if (end === undefined) {
      kept.push(line)
      index += 1
    } else {
      index = end + 1
    }
  }
  return kept.join("\n")
}

/** The index of the line that closes the frame `marker` opened at `index`, or undefined when none does. */
function closingLine(
  lines: readonly string[],
  index: number,
  marker: string | undefined,
  unclosed: Set<string>,
): number | undefined {
  if (marker === undefined || unclosed.has(marker)) {
    return undefined
  }
  const end = lines.indexOf(`END ${marker}`, index + 1)
  if (end < 0) {
    unclosed.add(marker)
    return undefined
  }
  return end
}

export { withoutQuotedData }
