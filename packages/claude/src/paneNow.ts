/**
 * The Now view on the engine's side: the view the core builds from the checkout, the run board's
 * cards and the work the settings select, cut into the fragments the pane's wire carries
 * (`paneNowModel.ts`), the digest that names the whole, and the latest fragments kept for the mod's
 * page requests. A page is served from the kept fragments with no disk read, so the pages of one read
 * all show the same view. Every fragment and the head are fitted to one command reply here, by cutting
 * the text of the whole piece, so the mod never refuses a view for one long line.
 */

import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { loadDashboardWork } from "@makina/core/dashboardWork.ts"
import { printableStart } from "@makina/core/excerpt.ts"
import { reloadSafeRegistry } from "@makina/core/hostRegistry.ts"
import { nowView } from "@makina/core/nowView.ts"
import { MAX_NOW_URL_CHARACTERS } from "@makina/core/nowViewBounds.ts"
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import { loadNowViewInputs } from "@makina/core/nowViewLoad.ts"
import { itemLabel } from "@makina/core/nowViewText.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import { sha256Hex } from "@makina/core/sha256.ts"
import { MAX_COMMAND_TEXT_CHARS } from "./bridgeProtocol.ts"
import { PANE_DIGEST_CHARACTERS } from "./paneFields.ts"
import {
  encodePaneNowPage,
  MAX_PANE_QUEUE_ITEMS,
  MAX_PANE_QUEUE_LEFT,
  type PaneNowFragment,
  type PaneNowHead,
  type PaneQueueHead,
  type PaneQueueItem,
  parsePaneNowRequest,
} from "./paneNowModel.ts"
import { PANE_NOW_TEXT_CHARACTERS } from "./paneNowShapes.ts"
import { recordRedrawPace, redrawPaceOf } from "./redrawPace.ts"
import { replyPageEnd } from "./replyPage.ts"
import { boardAgentOf, boardStageRecord } from "./runBoard.ts"

/** The registry name the latest fragments live under. */
const PANE_NOW_REGISTRY_NAME = "claude-pane-now"

/** The longest one fragment encodes to, which leaves a page's frame and the first fragment room in one reply. */
const MAX_FRAGMENT_CHARACTERS = 3000

/** The longest the head encodes to, which leaves the plan index room in the same reply. */
const MAX_HEAD_CHARACTERS = 3000

/** How old a look at the tracker the pane still takes before asking again. */
const TRACKER_LOOK_FRESH_MS = 300_000

/** The limits a piece's text is cut to, longest first, until its encoding fits. */
const MEDIUM_TEXT_CHARACTERS = 120
const SHORT_TEXT_CHARACTERS = 60
const SHORTEST_TEXT_CHARACTERS = 24
const TEXT_LIMITS = [
  PANE_NOW_TEXT_CHARACTERS,
  MEDIUM_TEXT_CHARACTERS,
  SHORT_TEXT_CHARACTERS,
  SHORTEST_TEXT_CHARACTERS,
] as const

/** The colon and blank a selection that is empty leaves at the end of the tracker's heading. */
const TRAILING_COLON = /: $/u

/** What the mod reads: the digest that names the fragments and the fragments. */
interface PaneNowKept {
  digest: string
  fragments: readonly PaneNowFragment[]
}

/** The part of the head that does not depend on the fragments. */
type HeadBody = Omit<PaneNowHead, "total" | "digest">

/** Protocol and enum fields whose strings must never be truncated on the wire. */
const EXACT_CUT_KEYS = new Set([
  "part",
  "kind",
  "state",
  "tone",
  "mark",
  "source",
  "step",
  "steps",
  "tag",
  "pace",
  "agentId",
])

/** Identifier fields kept at the wire bound rather than shrunk during fitting. */
const WIRE_CAP_KEYS = new Set(["id", "plan", "task", "target", "item", "slug", "key", "opens"])

/** One entry of `value` with strings cut to `limit`, protecting protocol and identifier strings. */
function cutEntry(key: string, value: unknown, limit: number): unknown {
  if (EXACT_CUT_KEYS.has(key)) {
    return value
  }
  if (key === "url") {
    return cutText(value, MAX_NOW_URL_CHARACTERS)
  }
  if (WIRE_CAP_KEYS.has(key) && (typeof value === "string" || Array.isArray(value))) {
    return cutText(value, PANE_NOW_TEXT_CHARACTERS)
  }
  return cutText(value, limit)
}

/** A value with display strings in it cut to `limit` characters, as one printable line. */
function cutText(value: unknown, limit: number): unknown {
  if (typeof value === "string") {
    return printableStart(value, limit).toWellFormed()
  }
  if (Array.isArray(value)) {
    return value.map((entry) => cutText(entry, limit))
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cutEntry(key, entry, limit)]),
    )
  }
  return value
}

/** `value` with its text cut at the longest limit that makes its encoding fit `bound`. */
function fitted<Value>(value: Value, bound: number): Value {
  let cut = cutText(value, TEXT_LIMITS[0]) as Value
  for (const limit of TEXT_LIMITS) {
    cut = cutText(value, limit) as Value
    if (JSON.stringify(cut).length <= bound) {
      break
    }
  }
  return cut
}

/** The fragments of one view, in the order the mod puts them back together. */
function viewFragments(view: NowView, agentOf: (plan: string, task: string) => string | undefined) {
  const fragments: PaneNowFragment[] = []
  const sections = (list: NowView["quiet"], quiet: boolean) => {
    for (const { kind, id, title, count, more, ...rest } of list) {
      fragments.push({ part: "section", quiet, section: { kind, id, title, count, more } })
      if ("cards" in rest) {
        for (const { agents, ...card } of rest.cards) {
          const agentId =
            card.plan !== undefined && card.task !== undefined && agentOf(card.plan, card.task)
          fragments.push({ part: "card", card: { ...card, ...(agentId && { agentId }) } })
          fragments.push(...agents.map((agent): PaneNowFragment => ({ part: "agent", agent })))
        }
      } else {
        fragments.push(...rest.rows.map((row): PaneNowFragment => ({ part: "row", row })))
      }
    }
  }
  for (const { sections: own, ...head } of view.blocks) {
    fragments.push({ part: "block", block: head })
    sections(own, false)
  }
  sections(view.quiet, true)
  return fragments
}

/** The line of one sub-item an item's work left out: its key and title, and why. */
function leftLine(key: string, title: string | undefined, reason: string | undefined): string {
  let label = itemLabel(key)
  if (title !== undefined && title !== "") {
    label = `${label} ${title}`
  }
  return `${label}: ${reason ?? "left out of the work"}`
}

/** The left-out lines of one item's record: each sub-item with its reason, the rest counted. */
function leftLines(inputs: NowViewInputs, key: string): string[] {
  const record = inputs.intake.find((entry) => entry.key === key)
  const kept = new Map((record?.leftReasons ?? []).map((entry) => [entry.key, entry]))
  const lines = (record?.left ?? []).map((left) =>
    leftLine(left, kept.get(left)?.title, kept.get(left)?.reason),
  )
  if (lines.length <= MAX_PANE_QUEUE_LEFT) {
    return lines
  }
  const shown = lines.slice(0, MAX_PANE_QUEUE_LEFT - 1)
  return [...shown, `+${lines.length - shown.length} more left out`]
}

/** The tracker's heading: its service and the work the settings select, empty when the plans are the source. */
function queueTitle(inputs: NowViewInputs): string {
  const { work } = inputs
  if (work === undefined) {
    return ""
  }
  return `${work.service}: ${work.selection}`.replace(TRAILING_COLON, "")
}

/** What the Queue tab says besides its items: why the tracker could not be read, or that nothing matches. */
function queueNote(inputs: NowViewInputs): string | undefined {
  const { work } = inputs
  if (work === undefined) {
    return undefined
  }
  if (work.error !== undefined) {
    return `Cannot read ${work.service} in full: ${work.error}`
  }
  if (work.items.length === 0) {
    return `No open ${work.service} items match the settings.`
  }
  return undefined
}

/** The Queue tab: its head and one item for each open item of the tracker, up to the bound. */
function queueOf(inputs: NowViewInputs): { head: PaneQueueHead; items: PaneQueueItem[] } {
  const { work } = inputs
  const listed = work?.items.slice(0, MAX_PANE_QUEUE_ITEMS) ?? []
  const note = queueNote(inputs)
  const more = (work?.more ?? 0) + Math.max(0, (work?.items.length ?? 0) - listed.length)
  return {
    head: { title: queueTitle(inputs), more, ...(note !== undefined && { note }) },
    items: listed.map((item) => ({
      key: item.key,
      state: item.state,
      title: item.title,
      ...(item.state === "blocked" && item.cause !== undefined && { cause: item.cause }),
      left: leftLines(inputs, item.key),
    })),
  }
}

/** The head's body: everything of the view the fragments do not carry. */
function headBody(view: NowView, queue: PaneQueueHead): HeadBody {
  const { state, moreBlocks, hint, counts, band, watch, idle, failures, opens, auto } = view
  return {
    state,
    moreBlocks,
    hint,
    counts,
    ...(band !== undefined && { band }),
    watch,
    ...(idle !== undefined && { idle }),
    ...(auto !== undefined && { auto }),
    failures,
    opens,
    queue,
  }
}

/** The head and the fragments of the view and queue: every piece fitted, the head named by a digest of the whole. */
function paneNowParts(
  view: NowView,
  queue: { head: PaneQueueHead; items: readonly PaneQueueItem[] },
  agentOf: (plan: string, task: string) => string | undefined = boardAgentOf,
): { head: PaneNowHead; fragments: PaneNowFragment[] } {
  const items = queue.items.map((item): PaneNowFragment => ({ part: "item", item }))
  const fragments = [...viewFragments(view, agentOf), ...items].map((fragment) =>
    fitted(fragment, MAX_FRAGMENT_CHARACTERS),
  )
  const body = fitted(headBody(view, queue.head), MAX_HEAD_CHARACTERS)
  const digest = sha256Hex(JSON.stringify({ body, fragments })).slice(0, PANE_DIGEST_CHARACTERS)
  return { head: { ...body, total: fragments.length, digest }, fragments }
}

/** The latest fragments; a fresh engine holds none. */
function latestPaneNow(): PaneNowKept {
  return reloadSafeRegistry(
    PANE_NOW_REGISTRY_NAME,
    (): PaneNowKept => ({ digest: "0".repeat(PANE_DIGEST_CHARACTERS), fragments: [] }),
  )
}

/** Keeps `parts` as the fragments the mod's page requests read, in place of the ones before. */
function rememberPaneNow({ head, fragments }: ReturnType<typeof paneNowParts>): void {
  const latest = latestPaneNow()
  latest.digest = head.digest
  latest.fragments = fragments
}

/**
 * The encoded page a page request names, or undefined for any other text. A digest that is not the
 * kept one gets no fragments and the kept digest, which tells the mod its sequence went stale.
 */
function paneNowReply(args: string): string | undefined {
  const request = parsePaneNowRequest(args)
  if (request === undefined) {
    return undefined
  }
  const { digest, start } = request
  const latest = latestPaneNow()
  if (digest !== latest.digest) {
    return encodePaneNowPage({ digest: latest.digest, start, fragments: [] })
  }
  const frame = encodePaneNowPage({ digest, start, fragments: [] })
  const end = replyPageEnd(frame, latest.fragments, start, MAX_COMMAND_TEXT_CHARS)
  return encodePaneNowPage({ digest, start, fragments: latest.fragments.slice(start, end) })
}

/**
 * The Now view of the checkout at `root` and its loaded `plans` as of `now`: the core's own load with the run board's cards in place of
 * the stage record on disk, and the head and fragments cut from it. Its fragments stay here as the
 * latest, for the page requests the head's digest names.
 */
async function loadPaneNow(
  root: string,
  plans: readonly DashboardPlan[],
  now = Date.now(),
): Promise<PaneNowHead> {
  const work = await loadDashboardWork(root, { freshMs: TRACKER_LOOK_FRESH_MS })
  const inputs = await loadNowViewInputs(root, {
    plans,
    work,
    now,
    stageRecord: (slug) => boardStageRecord(slug, now),
  })
  const view = nowView(inputs, now)
  recordRedrawPace(redrawPaceOf(view))
  const parts = paneNowParts(view, queueOf(inputs))
  rememberPaneNow(parts)
  return parts.head
}

export { cutText, loadPaneNow, paneNowParts, paneNowReply, queueOf, rememberPaneNow }
