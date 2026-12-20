/**
 * The Now view on the dashboard pane's wire. A view with cards and agent rows does not fit one command
 * reply, so the pane model's reply carries only its head (the state word, the counts, the band, the
 * watch, the failure lines and the digest that names the whole), and the rest travels as fragments in
 * pages: each block, section, card, agent row, list row and queue item is one fragment, in the order
 * the mod puts them back together (`paneNowAssemble.ts`). Like the plan rows, the mod reads the
 * fragments only when the digest changed. This module only encodes, parses and bounds, so the mod can
 * load it inside Claude's loader.
 */

import { parseJsonTextOrError } from "../../core/src/jsonSpans.ts"
import { MAX_NOW_BLOCKS, MAX_NOW_FAILURES } from "../../core/src/nowViewBounds.ts"
import type {
  NowAgent,
  NowBand,
  NowCounts,
  NowIdle,
  NowRow,
  NowState,
  NowWatch,
} from "../../core/src/nowViewTypes.ts"
import {
  hasExactKeys,
  isNonNegativeSafeInteger,
  isPlainRecord,
  isPositiveSafeInteger,
} from "../../core/src/record.ts"
import { hasOnlyKeys, isPaneDigest } from "./paneFields.ts"
import {
  isNowState,
  PANE_NOW_TEXT_CHARACTERS,
  type PaneNowBlockHead,
  type PaneNowCardHead,
  type PaneNowSectionHead,
  parseAgent,
  parseBand,
  parseBlockHead,
  parseCardHead,
  parseIdle,
  parseRow,
  parseSectionHead,
  parseWatch,
} from "./paneNowShapes.ts"
import { isCount, listOf, optional, parseShape, required, type Shape, textOf } from "./paneShape.ts"

/** The argument the mod sends its internal request command to get one page of the Now view's fragments. */
const PANE_NOW_REQUEST_ARGUMENT = "--pane-now"

/** A page's first fragment as a request spells it: a plain whole number. */
const PANE_START_PATTERN = /^(?:0|[1-9]\d*)$/u

/** Most fragments one view holds: far above the view's own bounds, so only a view that is not one is refused. */
const MAX_PANE_NOW_FRAGMENTS = 1024

/** Most queue items the Queue tab lists, and most lines of left-out sub-items under one. */
const MAX_PANE_QUEUE_ITEMS = 12
const MAX_PANE_QUEUE_LEFT = 4

/** One tracker item of the Queue tab: where makina has it, its cause when blocked, and the sub-items left out of it, one line each. */
interface PaneQueueItem {
  readonly key: string
  readonly state: string
  readonly title: string
  readonly cause?: string
  readonly left: readonly string[]
}

/** The Queue tab: the tracker and its selection, the count of items left out of the list, and what could not be said of them. Empty title: no tracker. */
interface PaneQueueHead {
  readonly title: string
  readonly more: number
  readonly nextPage?: number
  readonly note?: string
}

/** What the reply carries of the view itself: everything but the blocks, sections, cards, rows and queue items. */
interface PaneNowHead {
  readonly state: NowState
  readonly moreBlocks: number
  readonly hint: string
  readonly counts: NowCounts
  readonly band?: NowBand
  readonly watch: NowWatch
  readonly idle?: NowIdle
  readonly failures: readonly string[]
  readonly opens: readonly string[]
  readonly auto?: string
  readonly queue: PaneQueueHead
  /** How many fragments the view travels as. */
  readonly total: number
  /** Names exactly this head and these fragments, so the mod reads them only when they changed. */
  readonly digest: string
}

/** One piece of the view. A section is `quiet` when it is one of the view's own lists and no block's. */
type PaneNowFragment =
  | { readonly part: "block"; readonly block: PaneNowBlockHead }
  | { readonly part: "section"; readonly quiet: boolean; readonly section: PaneNowSectionHead }
  | { readonly part: "card"; readonly card: PaneNowCardHead }
  | { readonly part: "agent"; readonly agent: NowAgent }
  | { readonly part: "row"; readonly row: NowRow }
  | { readonly part: "item"; readonly item: PaneQueueItem }

/** The fragments from `start` of the view named by `digest`; a digest not the engine's names the engine's, with no fragments. */
interface PaneNowPage {
  readonly digest: string
  readonly start: number
  readonly fragments: readonly PaneNowFragment[]
}

/** What a page request names: the view it reads and the fragment it starts at. */
type PaneNowRequest = Pick<PaneNowPage, "digest" | "start">

const HEAD_KEYS = [
  "state",
  "moreBlocks",
  "hint",
  "counts",
  "watch",
  "failures",
  "opens",
  "queue",
  "total",
  "digest",
] as const
const HEAD_OPTIONAL_KEYS = ["band", "idle", "auto"] as const
const PAGE_KEYS = ["digest", "start", "fragments"] as const satisfies readonly (keyof PaneNowPage)[]

const text = textOf(PANE_NOW_TEXT_CHARACTERS)
const COUNTS_SHAPE: Shape<NowCounts> = { plans: required(isCount), items: optional(isCount) }
const QUEUE_HEAD_SHAPE: Shape<PaneQueueHead> = {
  title: required(text),
  more: required(isCount),
  nextPage: optional(isPositiveSafeInteger),
  note: optional(text),
}
const QUEUE_ITEM_SHAPE: Shape<PaneQueueItem> = {
  key: required(text),
  state: required(text),
  title: required(text),
  cause: optional(text),
  left: required(listOf(text, MAX_PANE_QUEUE_LEFT)),
}
const QUEUE_ITEM_KEYS: ReadonlySet<string> = new Set(["part", "item"])

/** Encodes the head as the JSON text the bridge carries. */
function encodePaneNowHead(head: PaneNowHead): string {
  return JSON.stringify(head)
}

/** Encodes one page of fragments as the JSON text the bridge carries. */
function encodePaneNowPage(page: PaneNowPage): string {
  return JSON.stringify(page)
}

/** The request text of one page of fragments. */
function paneNowRequest(digest: string, start: number): string {
  return `${PANE_NOW_REQUEST_ARGUMENT} ${digest} ${start}`
}

/** Parses a page request's exact form, or undefined for any other text. */
function parsePaneNowRequest(args: string): PaneNowRequest | undefined {
  const [argument, digest, start, ...rest] = args.split(" ")
  if (
    argument !== PANE_NOW_REQUEST_ARGUMENT ||
    rest.length > 0 ||
    !isPaneDigest(digest) ||
    start === undefined ||
    !PANE_START_PATTERN.test(start)
  ) {
    return undefined
  }
  const first = Number(start)
  if (!isNonNegativeSafeInteger(first)) {
    return undefined
  }
  return { digest, start: first }
}

/** Whether the optional parts of a head are each whole: a band, an idle view and a watch that parse. */
function optionalPartsWhole(value: Record<string, unknown>): boolean {
  const { band, idle, auto } = value
  return (
    (band === undefined || parseBand(band) !== undefined) &&
    (idle === undefined || parseIdle(idle) !== undefined) &&
    (auto === undefined || text(auto))
  )
}

/** Parses the head of a view, or refuses it: exact keys, known words, bounded counts and text. */
function parsePaneNowHead(value: unknown): PaneNowHead | undefined {
  if (!isPlainRecord(value)) {
    return undefined
  }
  const known: ReadonlySet<string> = new Set([...HEAD_KEYS, ...HEAD_OPTIONAL_KEYS])
  if (!(hasOnlyKeys(value, known) && HEAD_KEYS.every((key) => key in value))) {
    return undefined
  }
  const { state, moreBlocks, hint, counts, watch, failures, opens, queue, total, digest } = value
  const whole =
    isNowState(state) &&
    isCount(moreBlocks) &&
    text(hint) &&
    parseShape(counts, COUNTS_SHAPE) !== undefined &&
    parseWatch(watch) !== undefined &&
    listOf(text, MAX_NOW_FAILURES)(failures) &&
    listOf(text, MAX_NOW_BLOCKS)(opens) &&
    parseShape(queue, QUEUE_HEAD_SHAPE) !== undefined &&
    isCount(total) &&
    (total as number) <= MAX_PANE_NOW_FRAGMENTS &&
    isPaneDigest(digest)
  if (!(whole && optionalPartsWhole(value))) {
    return undefined
  }
  return value as unknown as PaneNowHead
}

/** Parses one queue item, or refuses it. */
function parseQueueItem(value: unknown): PaneQueueItem | undefined {
  return parseShape(value, QUEUE_ITEM_SHAPE)
}

/** Parses one fragment of a view, or refuses it: a known part, exactly its own keys and a piece that parses. */
function parseFragment(value: unknown): PaneNowFragment | undefined {
  if (!isPlainRecord(value)) {
    return undefined
  }
  const { part } = value
  if (part === "block" && hasExactKeys(value, ["part", "block"])) {
    const block = parseBlockHead(value.block)
    return block && { part, block }
  }
  if (part === "section" && hasExactKeys(value, ["part", "quiet", "section"])) {
    const section = parseSectionHead(value.section)
    if (typeof value.quiet !== "boolean" || section === undefined) {
      return undefined
    }
    return { part, quiet: value.quiet, section }
  }
  if (part === "card" && hasExactKeys(value, ["part", "card"])) {
    const card = parseCardHead(value.card)
    return card && { part, card }
  }
  return parseLeafFragment(value)
}

/** Parses the fragments that hold one agent row, one list row or one queue item. */
function parseLeafFragment(value: Record<string, unknown>): PaneNowFragment | undefined {
  const { part } = value
  if (part === "agent" && hasExactKeys(value, ["part", "agent"])) {
    const agent = parseAgent(value.agent)
    return agent && { part, agent }
  }
  if (part === "row" && hasExactKeys(value, ["part", "row"])) {
    const row = parseRow(value.row)
    return row && { part, row }
  }
  if (part === "item" && hasOnlyKeys(value, QUEUE_ITEM_KEYS)) {
    const item = parseQueueItem(value.item)
    return item && { part, item }
  }
  return undefined
}

/** Parses the JSON of one page of fragments, or undefined when it is not one; any fragment refused refuses the page. */
function parsePaneNowPage(textOfPage: string): PaneNowPage | undefined {
  const parsed = parseJsonTextOrError(textOfPage)
  if ("error" in parsed || !isPlainRecord(parsed.value) || !hasExactKeys(parsed.value, PAGE_KEYS)) {
    return undefined
  }
  const { digest, start, fragments } = parsed.value
  if (!(isPaneDigest(digest) && isNonNegativeSafeInteger(start) && Array.isArray(fragments))) {
    return undefined
  }
  const parsedFragments = fragments.map(parseFragment)
  if (!parsedFragments.every((fragment) => fragment !== undefined)) {
    return undefined
  }
  return { digest, start, fragments: parsedFragments }
}

export type {
  PaneNowFragment,
  PaneNowHead,
  PaneNowPage,
  PaneNowRequest,
  PaneQueueHead,
  PaneQueueItem,
}
export {
  encodePaneNowHead,
  encodePaneNowPage,
  MAX_PANE_NOW_FRAGMENTS,
  MAX_PANE_QUEUE_ITEMS,
  MAX_PANE_QUEUE_LEFT,
  PANE_NOW_REQUEST_ARGUMENT,
  paneNowRequest,
  parsePaneNowHead,
  parsePaneNowPage,
  parsePaneNowRequest,
}
