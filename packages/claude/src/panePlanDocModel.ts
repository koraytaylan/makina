/**
 * A plan's documents on the Claude Code dashboard pane's wire: the mod's request for one page of them,
 * and the page the engine answers with. A page holds the lines from its start that fit one command
 * reply, its digest names the whole list of lines so the mod can tell documents that changed while they
 * were read, and its total says how many lines the plan's documents hold. Only encodes, parses and
 * bounds, so the mod can load it inside Claude's loader.
 */

import { omissionMarker, printableText } from "../../core/src/excerpt.ts"
import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { slugPattern } from "../../core/src/patterns.ts"
import { hasExactKeys, isNonNegativeSafeInteger, isPlainRecord } from "../../core/src/record.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import { PAGE_DIGEST_PATTERN, PAGE_START_PATTERN } from "./paneTaskLogModel.ts"

/** The argument the mod's internal request command sends to get one page of a plan's documents. */
const PLAN_DOC_REQUEST_ARGUMENT = "--pane-plan"

/**
 * Most characters of one page's encoding: a command reply's bound less the longest marker its cut puts
 * in. A reply the cut shortened keeps more than its bound less that marker, so it is longer than any
 * page and is refused rather than read as one.
 */
const PANE_PLAN_DOC_PAGE_CHARACTERS =
  MAX_COMMAND_TEXT_CHARS - omissionMarker(Number.MAX_SAFE_INTEGER).length

/**
 * The most characters of one line a page carries. A line is read from its start, so a longer one is cut
 * at the end; the bound leaves a line of quotes, which JSON doubles, far under one page.
 */
const PANE_PLAN_DOC_LINE_CHARACTERS = 1000

/** The most lines of the documents themselves that are served; the note that says what was left out follows them. */
const PANE_PLAN_DOC_MAX_LINES = 5000

/** The request's fields, in order: the argument, the plan slug and the index of the first line wanted. */
const REQUEST_FIELD_COUNT = 3

/** A page's fields, exactly. */
const PAGE_KEYS = ["digest", "total", "start", "lines"] as const

/** A page line's fields, exactly. */
const LINE_KEYS = ["kind", "text"] as const

/** What a line is: a document's path, one line of a document, or something the engine says instead of content. */
const PLAN_DOC_LINE_KINDS = ["file", "text", "note"] as const

/** What one line of a plan's documents is. */
type PanePlanDocKind = (typeof PLAN_DOC_LINE_KINDS)[number]

/** One line of a plan's documents: what it is and its bounded text. */
interface PanePlanDocLine {
  readonly kind: PanePlanDocKind
  readonly text: string
}

/** One page of a plan's documents. */
interface PanePlanDocPage {
  /** The SHA-256 of the whole list of lines, so two pages of one reading name the same digest. */
  readonly digest: string
  /** How many lines the documents hold, the note that ends a cut list included; none for a plan that is not listed. */
  readonly total: number
  /** The index of the page's first line in the whole list. */
  readonly start: number
  readonly lines: readonly PanePlanDocLine[]
}

/** The request for a page: which plan's documents, and from which line. */
interface PanePlanDocRequest {
  readonly plan: string
  readonly start: number
}

/** The request text for `request`. */
function panePlanDocRequest(request: PanePlanDocRequest): string {
  return [PLAN_DOC_REQUEST_ARGUMENT, request.plan, String(request.start)].join(" ")
}

/** Parses a request's exact form, or undefined for any other text. */
function parsePanePlanDocRequest(args: string): PanePlanDocRequest | undefined {
  const fields = args.split(" ")
  if (fields.length !== REQUEST_FIELD_COUNT || fields[0] !== PLAN_DOC_REQUEST_ARGUMENT) {
    return undefined
  }
  const [, plan, start] = fields
  if (plan === undefined || !slugPattern.test(plan)) {
    return undefined
  }
  if (start === undefined || !PAGE_START_PATTERN.test(start)) {
    return undefined
  }
  const index = Number(start)
  if (!isNonNegativeSafeInteger(index)) {
    return undefined
  }
  return { plan, start: index }
}

/** Encodes a page as the JSON text the reply carries. */
function encodePanePlanDocPage(page: PanePlanDocPage): string {
  return JSON.stringify(page)
}

/** Parses one page line, or refuses it: a known kind, bounded, printable and well-formed text, and no other key. */
function parseLine(value: unknown): PanePlanDocLine | undefined {
  if (!(isPlainRecord(value) && hasExactKeys(value, LINE_KEYS))) {
    return undefined
  }
  const { kind, text } = value
  const known = PLAN_DOC_LINE_KINDS.find((candidate) => candidate === kind)
  if (known === undefined || typeof text !== "string") {
    return undefined
  }
  if (
    text.length > PANE_PLAN_DOC_LINE_CHARACTERS ||
    printableText(text) !== text ||
    !text.isWellFormed()
  ) {
    return undefined
  }
  return { kind: known, text }
}

/**
 * Parses the JSON of one page, or undefined when it is not one: a text longer than a page, a total past
 * the bound, lines that run past the total, or a line refused.
 */
function parsePanePlanDocPage(text: string): PanePlanDocPage | undefined {
  if (text.length > PANE_PLAN_DOC_PAGE_CHARACTERS) {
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
    total > PANE_PLAN_DOC_MAX_LINES + 1 ||
    !isNonNegativeSafeInteger(start) ||
    !Array.isArray(lines) ||
    start + lines.length > total
  ) {
    return undefined
  }
  const parsedLines = lines.map(parseLine)
  if (!parsedLines.every((line): line is PanePlanDocLine => line !== undefined)) {
    return undefined
  }
  return { digest, total, start, lines: parsedLines }
}

export type { PanePlanDocKind, PanePlanDocLine, PanePlanDocPage, PanePlanDocRequest }
export {
  encodePanePlanDocPage,
  PANE_PLAN_DOC_LINE_CHARACTERS,
  PANE_PLAN_DOC_MAX_LINES,
  PANE_PLAN_DOC_PAGE_CHARACTERS,
  panePlanDocRequest,
  parsePanePlanDocPage,
  parsePanePlanDocRequest,
}
