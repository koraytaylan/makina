/**
 * A task's full log on the Claude Code dashboard pane's wire: the mod's request for one page of it,
 * and the page the engine answers with. A page holds the lines from its start that fit one command
 * reply, its digest names the whole log so the mod can tell a log that changed while it was read, and
 * its total says how many lines the log holds. Only encodes, parses and bounds, so the mod can load it
 * inside Claude's loader.
 */

import { omissionMarker, printableText } from "../../core/src/excerpt.ts"
import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { slugPattern } from "../../core/src/patterns.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "../../core/src/record.ts"
import { MAX_TASK_LOG_FILE_CHARACTERS, type TaskLogKind } from "../../core/src/taskLog.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import type { PaneLogLine } from "./paneLog.ts"

/** The argument the mod's internal request command sends to get one page of a task's log. */
const TASK_LOG_REQUEST_ARGUMENT = "--pane-log"

/**
 * Most characters of one page's encoding: a command reply's bound less the longest marker its cut
 * puts in. A reply the cut shortened keeps more than its bound less that marker, so it is longer than
 * any page and is refused rather than read as one.
 */
const PANE_LOG_PAGE_CHARACTERS =
  MAX_COMMAND_TEXT_CHARS - omissionMarker(Number.MAX_SAFE_INTEGER).length

/** The most characters of one line a page carries: the full log's bound, since a line is kept as written. */
const PANE_LOG_LINE_CHARACTERS = MAX_TASK_LOG_FILE_CHARACTERS

/** The request's fields, in order: the plan slug, the task id and the index of the first line wanted. */
const REQUEST_FIELD_COUNT = 4

/** The hex characters of a page digest, the SHA-256 of the lines it names. */
const PAGE_DIGEST_LENGTH = 64

/** A page digest as the engine spells one: lowercase hex. */
const PAGE_DIGEST_PATTERN = new RegExp(`^[0-9a-f]{${PAGE_DIGEST_LENGTH}}$`, "u")

/** A request's line index: a whole number spelled without a sign or leading zero. */
const PAGE_START_PATTERN = /^(?:0|[1-9]\d*)$/u

/** A page's fields, exactly. */
const PAGE_KEYS = ["digest", "total", "start", "lines"] as const

/** A page line's fields, exactly. */
const LINE_KEYS = ["kind", "text"] as const

/** The kinds a log line may have. */
const LINE_KINDS: readonly TaskLogKind[] = ["stage", "output", "queued"]

/** One page of a task's log. */
interface PaneLogPage {
  /** The SHA-256 of the whole log's lines, so two pages of one log name the same digest. */
  readonly digest: string
  /** How many lines the whole log holds. */
  readonly total: number
  /** The index of the page's first line in the whole log, oldest first. */
  readonly start: number
  readonly lines: readonly PaneLogLine[]
}

/** The request for a page: which task's log, and from which line. */
interface PaneLogRequest {
  readonly plan: string
  readonly task: string
  readonly start: number
}

/** The request text for `request`. */
function paneLogRequest(request: PaneLogRequest): string {
  return [TASK_LOG_REQUEST_ARGUMENT, request.plan, request.task, String(request.start)].join(" ")
}

/** Parses a request's exact form, or undefined for any other text. */
function parsePaneLogRequest(args: string): PaneLogRequest | undefined {
  const fields = args.split(" ")
  if (fields.length !== REQUEST_FIELD_COUNT || fields[0] !== TASK_LOG_REQUEST_ARGUMENT) {
    return undefined
  }
  const [, plan, task, start] = fields
  if (plan === undefined || !slugPattern.test(plan) || task === undefined || task === "") {
    return undefined
  }
  if (start === undefined || !PAGE_START_PATTERN.test(start)) {
    return undefined
  }
  const index = Number(start)
  if (!isNonNegativeSafeInteger(index)) {
    return undefined
  }
  return { plan, task, start: index }
}

/** Encodes a page as the JSON text the reply carries. */
function encodePaneLogPage(page: PaneLogPage): string {
  return JSON.stringify(page)
}

/** Parses one page line, or refuses it: a known kind, bounded, printable and well-formed text, and no other key. */
function parseLine(value: unknown): PaneLogLine | undefined {
  if (!(isPlainRecord(value) && hasExactKeys(value, LINE_KEYS))) {
    return undefined
  }
  const { kind, text } = value
  if (!(LINE_KINDS.some((known) => known === kind) && typeof text === "string")) {
    return undefined
  }
  if (
    text.length > PANE_LOG_LINE_CHARACTERS * 2 ||
    printableText(text) !== text ||
    !text.isWellFormed()
  ) {
    return undefined
  }
  return { kind: kind as TaskLogKind, text }
}

/**
 * Parses the JSON of one page, or undefined when it is not one: a text longer than a page, lines that
 * run past the log's total, or a line refused.
 */
function parsePaneLogPage(text: string): PaneLogPage | undefined {
  if (text.length > PANE_LOG_PAGE_CHARACTERS) {
    return undefined
  }
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed || !isPlainRecord(parsed.value) || !hasExactKeys(parsed.value, PAGE_KEYS)) {
    return undefined
  }
  const { digest, total, start, lines } = parsed.value
  if (
    typeof digest !== "string" ||
    !PAGE_DIGEST_PATTERN.test(digest) ||
    !isNonNegativeSafeInteger(total) ||
    !isNonNegativeSafeInteger(start) ||
    !Array.isArray(lines) ||
    start + lines.length > total
  ) {
    return undefined
  }
  const parsedLines = lines.map(parseLine)
  if (!parsedLines.every((line): line is PaneLogLine => line !== undefined)) {
    return undefined
  }
  return { digest, total, start, lines: parsedLines }
}

export type { PaneLogPage, PaneLogRequest }
export {
  encodePaneLogPage,
  PAGE_DIGEST_PATTERN,
  PAGE_START_PATTERN,
  PANE_LOG_LINE_CHARACTERS,
  PANE_LOG_PAGE_CHARACTERS,
  paneLogRequest,
  parsePaneLogPage,
  parsePaneLogRequest,
}
