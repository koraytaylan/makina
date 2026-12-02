/**
 * A task's full log on the Claude Code dashboard pane's wire: the mod's request for one page of it,
 * and the page the engine answers with. A page holds the lines from its start that fit one command
 * reply, its digest names the whole log so the mod can tell a log that changed while it was read, and
 * its total says how many lines the log holds. Only encodes, parses and bounds, so the mod can load it
 * inside Claude's loader.
 */

import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "../../core/src/record.ts"
import { MAX_TASK_LOG_FILE_CHARACTERS, type TaskLogKind } from "../../core/src/taskLog.ts"
import type { PaneLogLine } from "./paneLog.ts"

/** The argument the mod's internal request command sends to get one page of a task's log. */
const TASK_LOG_REQUEST_ARGUMENT = "--pane-log"

/** The bytes of one page's encoding a command reply carries, the lines it holds included. */
const PANE_LOG_PAGE_BYTES = 8192

/** The most characters of one line a page carries: the full log's bound, since a line is kept as written. */
const PANE_LOG_LINE_CHARACTERS = MAX_TASK_LOG_FILE_CHARACTERS

/** The request's fields, in order: the plan slug, the task id and the index of the first line wanted. */
const REQUEST_FIELD_COUNT = 4

/** A digest is the SHA-256 of the log's lines, in lowercase hex. */
const DIGEST_LENGTH = 64

/** A digest is the SHA-256 of the log's lines, in lowercase hex. */
const DIGEST_PATTERN = new RegExp(`^[0-9a-f]{${DIGEST_LENGTH}}$`, "u")

/** A request's line index: a whole number spelled without a sign or leading zero. */
const START_PATTERN = /^(?:0|[1-9]\d*)$/u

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
  if (plan === undefined || plan === "" || task === undefined || task === "") {
    return undefined
  }
  if (start === undefined || !START_PATTERN.test(start)) {
    return undefined
  }
  const index = Number(start)
  if (!isNonNegativeSafeInteger(index)) {
    return undefined
  }
  return { plan, task, start: index }
}

/** The bytes a line takes in a page's encoding, counted as the reply carries them. */
function lineBytes(line: PaneLogLine): number {
  return new TextEncoder().encode(JSON.stringify(line)).byteLength + 1
}

/** The bytes of a page with no line: its fields, which every page carries. */
const PAGE_FRAME_BYTES = new TextEncoder().encode(
  JSON.stringify({ digest: "0".repeat(DIGEST_LENGTH), total: 0, start: 0, lines: [] }),
).byteLength

/**
 * The lines of `lines` from `start` that one page carries: at least one when any line is left, else as
 * many in order as fit {@link PANE_LOG_PAGE_BYTES} beside the page's own fields.
 */
function pageLines(lines: readonly PaneLogLine[], start: number): readonly PaneLogLine[] {
  const page: PaneLogLine[] = []
  let used = PAGE_FRAME_BYTES
  for (const line of lines.slice(start)) {
    const bytes = lineBytes(line)
    if (page.length > 0 && used + bytes > PANE_LOG_PAGE_BYTES) {
      break
    }
    page.push(line)
    used += bytes
  }
  return page
}

/** Encodes a page as the JSON text the reply carries. */
function encodePaneLogPage(page: PaneLogPage): string {
  return JSON.stringify(page)
}

/** Parses one page line, or refuses it: a known kind, bounded text and no other key. */
function parseLine(value: unknown): PaneLogLine | undefined {
  if (!(isPlainRecord(value) && hasExactKeys(value, LINE_KEYS))) {
    return undefined
  }
  const { kind, text } = value
  if (!(LINE_KINDS.some((known) => known === kind) && typeof text === "string")) {
    return undefined
  }
  if (text.length > PANE_LOG_LINE_CHARACTERS * 2) {
    return undefined
  }
  return { kind: kind as TaskLogKind, text }
}

/** Parses the JSON of one page, or undefined when it is not one. A page with a line refused is refused. */
function parsePaneLogPage(text: string): PaneLogPage | undefined {
  const parsed = parseJsonTextOrError(text)
  if ("error" in parsed || !isPlainRecord(parsed.value) || !hasExactKeys(parsed.value, PAGE_KEYS)) {
    return undefined
  }
  const { digest, total, start, lines } = parsed.value
  if (
    typeof digest !== "string" ||
    !DIGEST_PATTERN.test(digest) ||
    !isNonNegativeSafeInteger(total) ||
    !isNonNegativeSafeInteger(start) ||
    !Array.isArray(lines) ||
    lines.length > total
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
  PANE_LOG_LINE_CHARACTERS,
  PANE_LOG_PAGE_BYTES,
  pageLines,
  paneLogRequest,
  parsePaneLogPage,
  parsePaneLogRequest,
  TASK_LOG_REQUEST_ARGUMENT,
}
