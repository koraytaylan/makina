/**
 * The shapes of the Now view's pieces on the dashboard pane's wire: what a block, a section, a card, an
 * agent row and a list row may hold, each held to its words, its counts and its text bound by the one
 * shape parser (`paneShape.ts`). Pure and mod-loadable. A word list is a record over the view's own
 * union, so a word the view gains and this list lacks does not compile.
 */

import { MAX_NOW_LOG_LINES, MAX_NOW_URL_CHARACTERS } from "../../core/src/nowViewBounds.ts"
import type {
  NowAction,
  NowAgent,
  NowBand,
  NowBlock,
  NowCard,
  NowIdle,
  NowRow,
  NowSectionId,
  NowTrackStep,
  NowWatch,
} from "../../core/src/nowViewTypes.ts"
import { RUN_TASK_STATUSES } from "../../core/src/runTaskView.ts"
import {
  ACTION_KINDS,
  AGENT_STATES,
  BLOCK_STATES,
  MARKS,
  SECTION_IDS,
  SOURCES,
  STATES,
  STEPS,
  TONES,
  WATCH_KINDS,
} from "./paneNowWords.ts"
import {
  isBoolean,
  isCount,
  listOf,
  optional,
  parseShape,
  recordOf,
  required,
  type Shape,
  textOf,
  wordOf,
} from "./paneShape.ts"
import { isAgentId } from "./roleWire.ts"

/** Most characters of any text of the Now view on the wire; the engine cuts each longer one, so a view is never refused for one. */
const PANE_NOW_TEXT_CHARACTERS = 240

/** Most actions a card, a row or a block holds, and most steps a rail or a track holds. */
const MAX_PANE_NOW_ACTIONS = 4
const MAX_PANE_NOW_STEPS = 12
/** Most lines the idle view holds. */
const MAX_PANE_NOW_IDLE_LINES = 4

/**
 * A card without its agents, which travel as rows of their own, and with the role agent its task's
 * latest role runs as, which a press on the card's detail tab opens.
 */
type PaneNowCardHead = Omit<NowCard, "agents"> & { readonly agentId?: string }

/** A block without its sections, which travel after it. */
type PaneNowBlockHead = Omit<NowBlock, "sections">

/** A section without its cards or rows, which travel after it. */
interface PaneNowSectionHead {
  readonly kind: "cards" | "rows"
  readonly id: NowSectionId
  readonly title: string
  readonly count: number
  readonly more: number
}

const text = textOf(PANE_NOW_TEXT_CHARACTERS)
const urlText = textOf(MAX_NOW_URL_CHARACTERS)
/** The one value of a flag that is present only when set. */
const isTrue = (value: unknown) => value === true
const words = (list: Readonly<Record<string, true>>) => wordOf(Object.keys(list))

const ACTION_SHAPE: Shape<NowAction> = {
  kind: required(words(ACTION_KINDS)),
  label: required(text),
  primary: required(isBoolean),
  plan: optional(text),
  task: optional(text),
  failedCount: optional(isCount),
  target: optional(text),
  question: optional(text),
  item: optional(text),
  destination: optional(
    recordOf({
      source: required(wordOf(SOURCES)),
      tracker: required(text),
      location: required(text),
    }),
  ),
  start: optional(isTrue),
}
const actions = listOf(recordOf(ACTION_SHAPE), MAX_PANE_NOW_ACTIONS)

const AGENT_SHAPE: Shape<NowAgent> = {
  id: required(text),
  kind: required(wordOf(["role", "gate", "reader"])),
  name: required(text),
  note: optional(text),
  state: required(words(AGENT_STATES)),
  clock: optional(text),
  tag: optional(wordOf(["fresh", "again"])),
}

const TRACK_STEP_SHAPE: Shape<NowTrackStep> = {
  name: required(text),
  state: required(wordOf(["done", "current", "pending", "failed"])),
}

const CARD_SHAPE: Shape<PaneNowCardHead> = {
  id: required(text),
  tone: required(words(TONES)),
  title: required(text),
  subtitle: optional(text),
  tag: optional(text),
  ref: optional(text),
  plan: optional(text),
  task: optional(text),
  item: optional(text),
  clock: optional(text),
  stage: required(text),
  who: optional(text),
  elapsed: optional(text),
  tokens: optional(text),
  track: optional(listOf(recordOf(TRACK_STEP_SHAPE), MAX_PANE_NOW_STEPS)),
  moreAgents: required(isCount),
  agentId: optional(isAgentId),
  cause: optional(text),
  log: required(listOf(text, MAX_NOW_LOG_LINES)),
  actions: required(actions),
}

const ROW_SHAPE: Shape<NowRow> = {
  id: required(text),
  mark: required(words(MARKS)),
  label: required(text),
  tag: optional(text),
  ref: optional(text),
  note: optional(text),
  detail: optional(text),
  clock: optional(text),
  tokens: optional(text),
  plan: optional(text),
  task: optional(text),
  item: optional(text),
  url: optional(urlText),
  actions: required(actions),
}

const SECTION_SHAPE: Shape<PaneNowSectionHead> = {
  kind: required(wordOf(["cards", "rows"])),
  id: required(words(SECTION_IDS)),
  title: required(text),
  count: required(isCount),
  more: required(isCount),
}

const ITEM_REF_SHAPE = {
  key: required(text),
  label: required(text),
  title: required(text),
  source: required(wordOf(SOURCES)),
  sourceLabel: required(text),
  url: required(urlText),
}

const TALLY_SHAPE = Object.fromEntries(
  RUN_TASK_STATUSES.map((status) => [status, required(isCount)]),
) as Shape<Record<(typeof RUN_TASK_STATUSES)[number], number>>

const PROGRESS_SHAPE = {
  counter: required(text),
  done: required(isCount),
  failed: required(isCount),
  working: required(isCount),
  total: required(isCount),
  tally: required(recordOf(TALLY_SHAPE)),
  tokens: optional(text),
}

const BLOCK_SHAPE: Shape<PaneNowBlockHead> = {
  id: required(text),
  state: required(words(BLOCK_STATES)),
  subject: required(
    recordOf({
      label: optional(text),
      title: required(text),
      aside: optional(text),
      item: optional(recordOf(ITEM_REF_SHAPE)),
      plan: optional(recordOf({ slug: required(text), title: required(text) })),
    }),
  ),
  rail: required(
    recordOf({
      steps: required(listOf(words(STEPS), MAX_PANE_NOW_STEPS)),
      current: required(isCount),
      tone: required(words(TONES)),
    }),
  ),
  headline: required(text),
  sentence: required(text),
  waits: optional(text),
  clock: optional(text),
  progress: optional(recordOf(PROGRESS_SHAPE)),
  actions: required(actions),
}

const BAND_SHAPE: Shape<NowBand> = {
  subject: required(text),
  step: required(words(STEPS)),
  tone: required(words(TONES)),
  text: required(text),
  progress: optional(
    recordOf({
      counter: required(text),
      tally: required(recordOf(TALLY_SHAPE)),
      working: required(isCount),
    }),
  ),
}

const WATCH_SHAPE: Shape<NowWatch> = {
  kind: required(words(WATCH_KINDS)),
  text: required(text),
  last: optional(text),
  actions: optional(actions),
}

const IDLE_SHAPE: Shape<NowIdle> = {
  headline: required(text),
  lines: required(listOf(text, MAX_PANE_NOW_IDLE_LINES)),
}

/** The state word of the view, as a guard. */
const isNowState = words(STATES)

/** The block head `value` is, or undefined. */
function parseBlockHead(value: unknown): PaneNowBlockHead | undefined {
  return parseShape(value, BLOCK_SHAPE)
}

/** The section head `value` is, or undefined; its count is at least what it will list. */
function parseSectionHead(value: unknown): PaneNowSectionHead | undefined {
  const head = parseShape(value, SECTION_SHAPE)
  if (head === undefined || head.more > head.count) {
    return undefined
  }
  return head
}

/** The card head `value` is, or undefined. */
function parseCardHead(value: unknown): PaneNowCardHead | undefined {
  return parseShape(value, CARD_SHAPE)
}

/** The agent row `value` is, or undefined. */
function parseAgent(value: unknown): NowAgent | undefined {
  return parseShape(value, AGENT_SHAPE)
}

/** The list row `value` is, or undefined. */
function parseRow(value: unknown): NowRow | undefined {
  return parseShape(value, ROW_SHAPE)
}

/** The band `value` is, or undefined. */
function parseBand(value: unknown): NowBand | undefined {
  return parseShape(value, BAND_SHAPE)
}

/** The watch `value` is, or undefined. */
function parseWatch(value: unknown): NowWatch | undefined {
  return parseShape(value, WATCH_SHAPE)
}

/** The idle view `value` is, or undefined. */
function parseIdle(value: unknown): NowIdle | undefined {
  return parseShape(value, IDLE_SHAPE)
}

export type { PaneNowBlockHead, PaneNowCardHead, PaneNowSectionHead }
export {
  isNowState,
  PANE_NOW_TEXT_CHARACTERS,
  parseAgent,
  parseBand,
  parseBlockHead,
  parseCardHead,
  parseIdle,
  parseRow,
  parseSectionHead,
  parseWatch,
}
