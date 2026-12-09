import { parseToml } from "./config.ts"
import { ConfigEditError } from "./configEditValues.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"

/** Splits text into lines, capturing each `\n` or `\r\n` ending between them. */
const LINE_ENDING = /(?<ending>\r?\n)/u

/**
 * The index of the first TOML table header at or after `from`, or
 * `lines.length` when none follows: the end of the table that precedes it.
 */
function tableBoundary(lines: readonly string[], from = 0): number {
  for (let i = from; i < lines.length; i += 1) {
    if (tomlTableHeaderPattern.test(lines[i])) {
      return i
    }
  }
  return lines.length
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

export type { TomlLines }
export {
  completeDeclarationLength,
  declarationLength,
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  keyDeclarationPattern,
  spliceTomlLines,
  splitTomlLines,
  tableBoundary,
  trailingComment,
}
