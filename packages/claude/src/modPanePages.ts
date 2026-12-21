/**
 * The paged read the mod's detail tabs share: a page requested and parsed, and a whole list of lines read
 * page after page from the first line under the digest that names it. A list that changed while its pages
 * were read is read again on the next refresh rather than held half old and half new, and a list that is
 * unchanged keeps the lines already held.
 */

import { REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import { MAX_TASK_LOG_FILE_LINES } from "../../core/src/taskLog.ts"
import type { CommandOutcome } from "./modSupport.ts"

/** The lines of a list as it was last read whole, under the digest that names it. */
interface HeldLines<Line> {
  readonly digest: string
  readonly lines: readonly Line[]
}

/** One page of a list: the lines from `start`, and the digest and total of the whole. */
interface LinesPage<Line> {
  readonly digest: string
  readonly total: number
  readonly start: number
  readonly lines: readonly Line[]
}

/** Reads the page that starts at a line, or says why it could not be read. */
type PageReader<Line> = (start: number) => Promise<LinesPage<Line> | string>

/** One page to ask for: the request's text, how its reply parses, the line it starts at and what a reply that is no such page says. */
interface PageRequest<Line> {
  readonly args: string
  readonly parse: (text: string) => LinesPage<Line> | undefined
  readonly start: number
  readonly unreadable: string
}

/**
 * Sends the request and parses the reply as the page that starts at its `start`. A refused request is
 * its text, and a reply that is no page, or the page of another start, is `unreadable`.
 */
async function requestPage<Line>(
  request: (args: string) => Promise<CommandOutcome>,
  wanted: PageRequest<Line>,
): Promise<LinesPage<Line> | string> {
  const outcome = await request(wanted.args)
  if (!outcome.ok) {
    return outcome.text
  }
  const page = wanted.parse(outcome.text)
  if (page === undefined || page.start !== wanted.start) {
    return wanted.unreadable
  }
  return page
}

function linesMatchPrefix<Line>(held: readonly Line[], first: readonly Line[]): boolean {
  if (first.length > held.length) {
    return false
  }
  return first.every((line, index) => JSON.stringify(line) === JSON.stringify(held[index]))
}

function readRemainingPages<Line>(
  readPage: PageReader<Line>,
  first: LinesPage<Line>,
  allowAppendGrowth = false,
): Promise<HeldLines<Line> | "changed" | string> {
  const lines = [...first.lines]
  return repeatSequentially(async () => {
    if (lines.length >= first.total) {
      return { digest: first.digest, lines: lines.slice(0, first.total) }
    }
    const page = await readPage(lines.length)
    if (typeof page === "string") {
      return page
    }
    if (page.lines.length === 0) {
      return "changed"
    }
    if (page.digest !== first.digest) {
      // At the rolling limit new lines can shift every earlier page.
      if (allowAppendGrowth && page.total > first.total && page.total < MAX_TASK_LOG_FILE_LINES) {
        lines.push(...page.lines)
        return REPEAT
      }
      return "changed"
    }
    lines.push(...page.lines)
    return REPEAT
  })
}

async function readHeldLinesOnce<Line>(
  readPage: PageReader<Line>,
  held: HeldLines<Line> | string | undefined,
  allowAppendGrowth = false,
): Promise<HeldLines<Line> | "changed" | string> {
  const first = await readPage(0)
  if (typeof first === "string") {
    return first
  }
  if (
    typeof held === "object" &&
    held.digest === first.digest &&
    held.lines.length === first.total
  ) {
    return held
  }
  const appendGrowth =
    allowAppendGrowth &&
    typeof held === "object" &&
    first.total > held.lines.length &&
    linesMatchPrefix(held.lines, first.lines)
  return readRemainingPages(readPage, first, appendGrowth)
}

/**
 * A whole list, read page after page from the first line. A page that names another digest means the
 * list changed under the read; an unchanged list keeps the lines `held` holds, and a live refresh
 * with prior held lines retries once before falling back to `held`. Only task logs can grow by
 * appending lines. A plan edit can change earlier pages even when it adds lines.
 */
async function readHeldLines<Line>(
  readPage: PageReader<Line>,
  held: HeldLines<Line> | string | undefined,
  changedText: string,
  source: "log" | "documents",
): Promise<HeldLines<Line> | string> {
  const attempt = await readHeldLinesOnce(readPage, held, false)
  if (attempt !== "changed") {
    return attempt
  }
  if (typeof held !== "object") {
    return changedText
  }
  const retry = await readHeldLinesOnce(readPage, held, source === "log")
  if (retry === "changed") {
    return held
  }
  return retry
}

export type { HeldLines, LinesPage }
export { readHeldLines, requestPage }
