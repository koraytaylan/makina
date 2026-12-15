/**
 * Here-document skipping and unquoted-wildcard word tracking for the role shell lexer (`roleShellWords.ts`).
 */

import { type BoundStep, boundStep, boundText, type Nesting } from "./roleShellBounds.ts"
import { WORD_SEPARATOR } from "./roleShellWrites.ts"

/** Queued bash heredoc delimiter waiting for the next unquoted newline. */
interface HeredocMarker {
  readonly delimiter: string
  readonly stripTabs: boolean
}

/** Tracks separator-delimited words and whether any unquoted wildcard token appeared in the current word. */
interface WordTracker {
  currentWord: string
  currentGlob: boolean
  readonly globWords: Set<string>
}

const HEREDOC_DELIMITER_END = /[\s;&|<>()]/u
const HEREDOC_NEUTRALIZE = /['"\\;|&<>(){},`$]/gu
const DOUBLE_QUOTE_ESCAPABLE = new Set(["$", "`", '"', "\\", "\n"])
const LEADING_TABS = /^\t+/u

interface DelimiterState {
  cursor: number
  quote: "'" | '"' | undefined
  delimiter: string
}

function advanceQuotedDelimiter(source: string, state: DelimiterState): void {
  const c = source.charAt(state.cursor)
  if (c === state.quote) {
    state.quote = undefined
    state.cursor += 1
    return
  }
  const hasEscape =
    state.quote === '"' &&
    c === "\\" &&
    state.cursor + 1 < source.length &&
    DOUBLE_QUOTE_ESCAPABLE.has(source.charAt(state.cursor + 1))
  if (hasEscape) {
    state.delimiter += source.charAt(state.cursor + 1)
    state.cursor += 2
    return
  }
  state.delimiter += c
  state.cursor += 1
}

function advanceUnquotedDelimiter(source: string, state: DelimiterState): boolean {
  const c = source.charAt(state.cursor)
  if (HEREDOC_DELIMITER_END.test(c)) {
    return false
  }
  if (c === "'" || c === '"') {
    state.quote = c
    state.cursor += 1
  } else if (c === "\\" && state.cursor + 1 < source.length) {
    state.delimiter += source.charAt(state.cursor + 1)
    state.cursor += 2
  } else {
    state.delimiter += c
    state.cursor += 1
  }
  return true
}

/** Consumes a quoted/escaped bash heredoc delimiter word beginning at `start`. */
function readHeredocDelimiter(
  source: string,
  start: number,
): { readonly delimiter: string; readonly next: number } {
  const state: DelimiterState = { cursor: start, quote: undefined, delimiter: "" }
  while (state.cursor < source.length) {
    if (state.quote !== undefined) {
      advanceQuotedDelimiter(source, state)
    } else if (!advanceUnquotedDelimiter(source, state)) {
      break
    }
  }
  return { delimiter: state.delimiter, next: state.cursor }
}

/** Parses an unquoted `<<` / `<<-` heredoc opener at `i`, returning its marker and end offset. */
function parseHeredocOpener(
  source: string,
  i: number,
): { readonly marker: HeredocMarker; readonly next: number } | undefined {
  if (!source.startsWith("<<", i) || source.charAt(i + 2) === "<") {
    return undefined
  }
  let cursor = i + 2
  const stripTabs = source.charAt(cursor) === "-"
  if (stripTabs) {
    cursor += 1
  }
  while (
    cursor < source.length &&
    (source.charAt(cursor) === " " || source.charAt(cursor) === "\t")
  ) {
    cursor += 1
  }
  const { delimiter, next } = readHeredocDelimiter(source, cursor)
  if (delimiter.length === 0) {
    return undefined
  }
  return { marker: { delimiter, stripTabs }, next }
}

function skipSingleHeredoc(
  source: string,
  start: number,
  marker: HeredocMarker,
  parts: string[],
): number {
  let cursor = start
  while (cursor < source.length) {
    const lineEnd = source.indexOf("\n", cursor)
    let rawEnd = lineEnd
    if (rawEnd < 0) {
      rawEnd = source.length
    }
    const line = source.slice(cursor, rawEnd)
    if (lineEnd < 0) {
      cursor = source.length
    } else {
      cursor = lineEnd + 1
    }
    let candidate = line
    if (marker.stripTabs) {
      candidate = line.replace(LEADING_TABS, "")
    }
    if (candidate === marker.delimiter) {
      break
    }
    parts.push(line.replace(HEREDOC_NEUTRALIZE, " "))
  }
  return cursor
}

/** Reads all queued heredoc bodies starting after the `\n` at `newlineIndex`. */
function readHeredocBodies(
  source: string,
  newlineIndex: number,
  queue: HeredocMarker[],
  nesting: Nesting,
): BoundStep {
  const markers = queue.splice(0)
  let cursor = newlineIndex + 1
  const parts: string[] = [""]
  for (const marker of markers) {
    cursor = skipSingleHeredoc(source, cursor, marker, parts)
  }
  parts.push(boundText(nesting))
  return { text: parts.join(" "), next: cursor, quote: undefined }
}

function flushTrackedWord(tracker: WordTracker): void {
  if (tracker.currentWord.length > 0 && tracker.currentGlob) {
    tracker.globWords.add(tracker.currentWord)
  }
  tracker.currentWord = ""
  tracker.currentGlob = false
}

function appendWordPart(tracker: WordTracker, part: string, unquotedWildcard: boolean): void {
  if (part.length === 0) {
    return
  }
  tracker.currentWord += part
  if (unquotedWildcard) {
    tracker.currentGlob = true
  }
}

/** Appends a normalised lexical piece to the word tracker, recording unquoted-glob words on boundaries. */
function recordWordPiece(tracker: WordTracker, piece: string, unquotedWildcard: boolean): void {
  if (piece.length === 0) {
    return
  }
  if (!WORD_SEPARATOR.test(piece)) {
    appendWordPart(tracker, piece, unquotedWildcard)
    return
  }
  const parts = piece.split(WORD_SEPARATOR)
  for (let index = 0; index < parts.length; index += 1) {
    appendWordPart(tracker, parts[index] ?? "", unquotedWildcard)
    if (index < parts.length - 1) {
      flushTrackedWord(tracker)
    }
  }
}

/** Consumes an unquoted heredoc newline/opener or delegates to `boundStep`. */
function nextCommandStep(
  source: string,
  i: number,
  nesting: Nesting,
  heredocs: HeredocMarker[],
): BoundStep | undefined {
  if (source.charAt(i) === "\n" && heredocs.length > 0) {
    return readHeredocBodies(source, i, heredocs, nesting)
  }
  const opener = parseHeredocOpener(source, i)
  if (opener === undefined) {
    return boundStep(source, i, nesting)
  }
  heredocs.push(opener.marker)
  return { text: " ", next: opener.next, quote: undefined }
}

export type { HeredocMarker, WordTracker }
export { flushTrackedWord, nextCommandStep, parseHeredocOpener, readHeredocBodies, recordWordPiece }
