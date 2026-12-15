import { parseToml } from "./config.ts"
import { ConfigEditError } from "./configEditValues.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"

/** Splits text into lines, capturing each `\n` or `\r\n` ending between them. */
const LINE_ENDING = /(?<ending>\r?\n)/u

/** Multiline TOML string state tracked across lines so headers inside strings are ignored. */
type TomlStringMode = "none" | "basic-multi" | "literal-multi"

const BASIC_TRIPLE = '"""'
const LITERAL_TRIPLE = "'''"
const MAX_CLOSING_QUOTES = 5
const TRIPLE_LENGTH = 3

/** End index past a closing triple quote (plus up to 2 extra quotes), or `-1` when fewer than 3 quotes sit at `start`. */
function closingTripleEnd(line: string, start: number, quote: string): number {
  let count = 0
  while (count < MAX_CLOSING_QUOTES && line[start + count] === quote) {
    count += 1
  }
  if (count >= TRIPLE_LENGTH) {
    return start + count
  }
  return -1
}

/** Scans from `start` while inside a multiline basic string `"""..."""`. */
function scanBasicMulti(line: string, start: number): { mode: TomlStringMode; nextIndex: number } {
  let index = start
  while (index < line.length) {
    const ch = line[index]
    if (ch === "\\") {
      index += 2
    } else if (ch === '"') {
      const end = closingTripleEnd(line, index, '"')
      if (end !== -1) {
        return { mode: "none", nextIndex: end }
      }
      index += 1
    } else {
      index += 1
    }
  }
  return { mode: "basic-multi", nextIndex: line.length }
}

/** Scans from `start` while inside a multiline literal string `'''...'''`. */
function scanLiteralMulti(
  line: string,
  start: number,
): { mode: TomlStringMode; nextIndex: number } {
  const close = line.indexOf(LITERAL_TRIPLE, start)
  if (close === -1) {
    return { mode: "literal-multi", nextIndex: line.length }
  }
  const end = closingTripleEnd(line, close, "'")
  return { mode: "none", nextIndex: end }
}

/** End index after a single-line basic string starting after the opening `"`. */
function scanSingleBasic(line: string, start: number): number {
  let index = start
  while (index < line.length) {
    const ch = line[index]
    if (ch === "\\") {
      index += 2
    } else if (ch === '"') {
      return index + 1
    } else {
      index += 1
    }
  }
  return line.length
}

/** End index past a single-line literal string starting after opening `'`. */
function scanSingleLiteral(line: string, start: number): number {
  const close = line.indexOf("'", start)
  if (close === -1) {
    return line.length
  }
  return close + 1
}

/** TOML structural state tracked across lines so headers/keys inside strings or arrays are ignored. */
interface TomlScanState {
  readonly mode: TomlStringMode
  readonly bracketDepth: number
}

function updatedBracketDepth(ch: string | undefined, bracketDepth: number): number {
  if (ch === "[") {
    return bracketDepth + 1
  }
  if (ch === "]" && bracketDepth > 0) {
    return bracketDepth - 1
  }
  return bracketDepth
}

/** Scans from `start` in top-level TOML mode (`"none"`), tracking bracket depth and multiline strings. */
function scanTopLevel(
  line: string,
  start: number,
  initialDepth: number,
): { mode: TomlStringMode; nextIndex: number; bracketDepth: number } {
  let index = start
  let bracketDepth = initialDepth
  while (index < line.length) {
    const ch = line[index]
    if (ch === "#") {
      return { mode: "none", nextIndex: line.length, bracketDepth }
    }
    if (line.startsWith(BASIC_TRIPLE, index)) {
      return { mode: "basic-multi", nextIndex: index + TRIPLE_LENGTH, bracketDepth }
    }
    if (line.startsWith(LITERAL_TRIPLE, index)) {
      return { mode: "literal-multi", nextIndex: index + TRIPLE_LENGTH, bracketDepth }
    }
    if (ch === '"') {
      index = scanSingleBasic(line, index + 1)
    } else if (ch === "'") {
      index = scanSingleLiteral(line, index + 1)
    } else {
      bracketDepth = updatedBracketDepth(ch, bracketDepth)
      index += 1
    }
  }
  return { mode: "none", nextIndex: line.length, bracketDepth }
}

/** Advances multiline string and bracket-depth state across `line`. */
function advanceTomlLineState(line: string, initial: TomlScanState): TomlScanState {
  let { mode, bracketDepth } = initial
  let index = 0
  while (index < line.length) {
    if (mode === "basic-multi") {
      ;({ mode, nextIndex: index } = scanBasicMulti(line, index))
    } else if (mode === "literal-multi") {
      ;({ mode, nextIndex: index } = scanLiteralMulti(line, index))
    } else {
      ;({ mode, nextIndex: index, bracketDepth } = scanTopLevel(line, index, bracketDepth))
    }
  }
  return { mode, bracketDepth }
}

/**
 * The index of the first line within `[from, to)` starting in top-level state (`mode === "none"` and
 * `bracketDepth === 0`) that satisfies `predicate`, scanning from line 0; `-1` when none matches.
 */
function findTopLevelLine(
  lines: readonly string[],
  predicate: (line: string) => boolean,
  bounds: { readonly from?: number; readonly to?: number } = {},
): number {
  const from = bounds.from ?? 0
  const to = Math.min(bounds.to ?? lines.length, lines.length)
  let state: TomlScanState = { mode: "none", bracketDepth: 0 }
  for (let i = 0; i < to; i += 1) {
    const line = lines[i] as string
    if (i >= from && state.mode === "none" && state.bracketDepth === 0 && predicate(line)) {
      return i
    }
    state = advanceTomlLineState(line, state)
  }
  return -1
}

/**
 * The index of the first TOML table header at or after `from`, or
 * `lines.length` when none follows: the end of the table that precedes it.
 * Multiline strings, arrays, and comments are tracked from line 0 so `[header]` text
 * inside a multiline value is never mistaken for a table boundary.
 */
function tableBoundary(lines: readonly string[], from = 0): number {
  const found = findTopLevelLine(lines, (line) => tomlTableHeaderPattern.test(line), { from })
  if (found === -1) {
    return lines.length
  }
  return found
}

/**
 * The whitespace and `#` comment trailing a declaration's last line, or "" when
 * it has none. A `#` counts only where the declaration before it is complete
 * TOML, so a `#` inside a quoted value is never mistaken for a comment.
 * @param declaration The declaration's lines; earlier lines hold a multiline value's start.
 */
function trailingComment(declaration: readonly string[]): string {
  const last = declaration.at(-1) ?? ""
  const head = declaration.slice(0, -1)
  for (let index = last.indexOf("#"); index !== -1; index = last.indexOf("#", index + 1)) {
    const value = last.slice(0, index)
    if (isCompleteToml([...head, value].join("\n"))) {
      const whitespace = value.length - value.trimEnd().length
      return last.slice(index - whitespace)
    }
  }
  return ""
}

/** Whether text parses as TOML on its own, such as a declaration cut before a candidate comment; the parser's refusal is never shown. */
function isCompleteToml(text: string): boolean {
  try {
    parseToml(text)
    return true
  } catch {
    return false
  }
}

/**
 * A TOML text as lines plus the `\n` or `\r\n` ending after each of them; the
 * final line has no ending, so `endings` is always one shorter than `lines`.
 */
interface TomlLines {
  lines: string[]
  endings: string[]
  /** The ending inserted lines take: `\r\n` when the file uses it anywhere, else `\n`. */
  eol: string
}

/** Split text into lines without their endings, recording each ending to restore it. */
function splitTomlLines(text: string): TomlLines {
  const parts = text.split(LINE_ENDING)
  let eol = "\n"
  if (text.includes("\r\n")) {
    eol = "\r\n"
  }
  return {
    lines: parts.filter((_, index) => index % 2 === 0),
    endings: parts.filter((_, index) => index % 2 === 1),
    eol,
  }
}

/** Rejoin split lines with the endings they carry. */
function joinTomlLines({ lines, endings }: TomlLines): string {
  return lines.map((line, index) => `${line}${endings[index] ?? ""}`).join("")
}

/**
 * Replace `count` lines at `start` with `replacement`. A replaced block keeps
 * the ending after its last line, a removed block takes its own endings with it,
 * and inserted lines take the file's `eol`, so no line's ending is changed.
 */
function spliceTomlLines(
  text: TomlLines,
  start: number,
  count: number,
  replacement: readonly string[],
): void {
  const { lines, endings, eol } = text
  const atEnd = start + count >= lines.length
  if (count > 0 && replacement.length > 0) {
    endings.splice(start, count - 1, ...replacement.slice(1).map(() => eol))
  } else if (count > 0) {
    let choice: number
    if (atEnd) {
      choice = Math.max(0, start - 1)
    } else {
      choice = start
    }
    endings.splice(choice, count)
  } else if (atEnd) {
    endings.push(...replacement.map(() => eol))
  } else {
    endings.splice(start, 0, ...replacement.map(() => eol))
  }
  lines.splice(start, count, ...replacement)
  if (lines.length === 0) {
    lines.push("")
  }
}

/**
 * Match the start of one key's declaration in its bare, basic-quoted or
 * literal-quoted spelling. Callers pass only fixed identifier keys, so the key
 * needs no regular-expression escaping.
 */
function keyDeclarationPattern(key: string): RegExp {
  return new RegExp(`^\\s*(?:${key}|"${key}"|'${key}')\\s*=`, "u")
}

/**
 * The number of lines a declaration starting at `start` spans before `boundary`:
 * the shortest prefix that parses as complete TOML, so a multiline string ends
 * only at its closing quote; undefined when no prefix completes.
 */
function completeDeclarationLength(
  lines: readonly string[],
  start: number,
  boundary: number,
): number | undefined {
  for (let end = start + 1; end <= boundary; end += 1) {
    if (isCompleteToml(lines.slice(start, end).join("\n"))) {
      return end - start
    }
  }
  return undefined
}

/**
 * The number of lines a complete declaration starting at `start` spans before `boundary`.
 * @param label Names the declaration in the refusal, such as `architect model`.
 * @throws {ConfigEditError} When no prefix before the boundary is a complete declaration.
 */
function declarationLength(
  lines: readonly string[],
  start: number,
  boundary: number,
  label: string,
): number {
  const length = completeDeclarationLength(lines, start, boundary)
  if (length === undefined) {
    throw new ConfigEditError(`Cannot safely edit this ${label} declaration.`)
  }
  return length
}

/**
 * The index just past the last non-blank line before `end`, where an appended
 * declaration keeps a final newline final and an empty file gains no blank line.
 */
function insertionBeforeTrailingBlanks(lines: readonly string[], end: number): number {
  let insertAt = end
  while (insertAt > 0 && lines[insertAt - 1].trim() === "") {
    insertAt -= 1
  }
  return insertAt
}

/**
 * The index just past the last line belonging to the table starting at `start` before `boundary`:
 * trailing blank lines stay in place, as do trailing `#` comment blocks immediately before a
 * following table header or after a blank line at the end of the file.
 */
function tableBodyEnd(lines: readonly string[], start: number, boundary: number): number {
  let end = insertionBeforeTrailingBlanks(lines, boundary)
  if (boundary < lines.length) {
    while (end > start && lines[end - 1].trimStart().startsWith("#")) {
      end -= 1
    }
    return insertionBeforeTrailingBlanks(lines, end)
  }
  let cursor = end
  while (cursor > start && lines[cursor - 1].trimStart().startsWith("#")) {
    cursor -= 1
  }
  if (cursor < end && cursor > start && lines[cursor - 1].trim() === "") {
    return insertionBeforeTrailingBlanks(lines, cursor)
  }
  return end
}

export type { TomlLines }
export {
  completeDeclarationLength,
  declarationLength,
  findTopLevelLine,
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  keyDeclarationPattern,
  spliceTomlLines,
  splitTomlLines,
  tableBodyEnd,
  tableBoundary,
  trailingComment,
}
