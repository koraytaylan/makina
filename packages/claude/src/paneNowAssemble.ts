/**
 * Puts the Now view back together from its head and its fragments, which is what the mod does with
 * what it read (`modPaneNow.ts`). The fragments must come in the order the engine sends them: a block,
 * then its sections, each section's cards (each followed by its agent rows) or rows, then the view's
 * own quiet sections, then the queue items. A fragment out of its place, a list past its bound or a
 * section that lists more than its count says refuses the whole view; nothing is drawn half put
 * together. Pure and mod-loadable.
 */

import { MAX_NOW_AGENTS, MAX_NOW_BLOCKS, MAX_NOW_ROWS } from "../../core/src/nowViewBounds.ts"
import type {
  NowAgent,
  NowBlock,
  NowCard,
  NowRow,
  NowSection,
  NowView,
} from "../../core/src/nowViewTypes.ts"
import type { PaneNowFragment, PaneNowHead, PaneQueueHead, PaneQueueItem } from "./paneNowModel.ts"
import { MAX_PANE_QUEUE_ITEMS } from "./paneNowModel.ts"
import type { PaneNowBlockHead, PaneNowCardHead, PaneNowSectionHead } from "./paneNowShapes.ts"

/** Most cards, quiet sections and sections of one block a view holds. */
const MAX_PANE_NOW_CARDS = 64
const MAX_PANE_NOW_SECTIONS = 12

/** The Queue tab as the mod holds it. */
interface PaneQueue extends PaneQueueHead {
  readonly items: readonly PaneQueueItem[]
}

/**
 * What the mod draws: the view, the queue, and the role agent of each task a card names, by
 * {@link agentKey}, which a press on the card's detail opens.
 */
interface PaneNow {
  readonly view: NowView
  readonly queue: PaneQueue
  readonly agents: ReadonlyMap<string, string>
}

/** The key of a task's role agent in {@link PaneNow}: its plan and its id, which a NUL joins. */
function agentKey(plan: string, task: string): string {
  return `${plan}\0${task}`
}

interface DraftCard {
  readonly head: PaneNowCardHead
  readonly agents: NowAgent[]
}

interface DraftSection {
  readonly head: PaneNowSectionHead
  readonly cards: DraftCard[]
  readonly rows: NowRow[]
}

interface DraftBlock {
  readonly head: PaneNowBlockHead
  readonly sections: DraftSection[]
}

/** The view as far as the fragments read so far have built it. */
interface Draft {
  readonly blocks: DraftBlock[]
  readonly quiet: DraftSection[]
  readonly items: PaneQueueItem[]
  section?: DraftSection
  card?: DraftCard
  cards: number
}

function placeBlock(draft: Draft, head: PaneNowBlockHead): boolean {
  if (draft.blocks.length >= MAX_NOW_BLOCKS || draft.items.length > 0) {
    return false
  }
  draft.blocks.push({ head, sections: [] })
  draft.section = undefined
  draft.card = undefined
  return true
}

function placeSection(draft: Draft, quiet: boolean, head: PaneNowSectionHead): boolean {
  if (draft.items.length > 0) {
    return false
  }
  const section: DraftSection = { head, cards: [], rows: [] }
  const into = draft.blocks.at(-1)?.sections
  if (quiet) {
    draft.quiet.push(section)
  } else if (into !== undefined && into.length < MAX_PANE_NOW_SECTIONS) {
    into.push(section)
  } else {
    return false
  }
  draft.section = section
  draft.card = undefined
  return draft.quiet.length <= MAX_PANE_NOW_SECTIONS
}

function placeCard(draft: Draft, head: PaneNowCardHead): boolean {
  if (draft.section?.head.kind !== "cards" || draft.cards >= MAX_PANE_NOW_CARDS) {
    return false
  }
  draft.card = { head, agents: [] }
  draft.section.cards.push(draft.card)
  draft.cards += 1
  return true
}

function placeAgent(draft: Draft, agent: NowAgent): boolean {
  if (draft.card === undefined || draft.card.agents.length >= MAX_NOW_AGENTS) {
    return false
  }
  draft.card.agents.push(agent)
  return true
}

function placeRow(draft: Draft, row: NowRow): boolean {
  if (draft.section?.head.kind !== "rows" || draft.section.rows.length >= MAX_NOW_ROWS) {
    return false
  }
  draft.section.rows.push(row)
  return true
}

function placeItem(draft: Draft, item: PaneQueueItem): boolean {
  if (draft.items.length >= MAX_PANE_QUEUE_ITEMS) {
    return false
  }
  draft.items.push(item)
  return true
}

/** Puts one fragment where it belongs; false when it belongs nowhere. */
function place(draft: Draft, fragment: PaneNowFragment): boolean {
  switch (fragment.part) {
    case "block":
      return placeBlock(draft, fragment.block)
    case "section":
      return placeSection(draft, fragment.quiet, fragment.section)
    case "card":
      return placeCard(draft, fragment.card)
    case "agent":
      return placeAgent(draft, fragment.agent)
    case "row":
      return placeRow(draft, fragment.row)
    case "item":
      return placeItem(draft, fragment.item)
    default:
      return false
  }
}

/** A section as the view holds it, or undefined when it lists more than its count says. */
function builtSection(draft: DraftSection, agents: Map<string, string>): NowSection | undefined {
  const { kind, id, title, count, more } = draft.head
  if (kind === "cards") {
    const cards: NowCard[] = draft.cards.map((card) => {
      const { agentId, ...head } = card.head
      if (agentId !== undefined && head.plan !== undefined && head.task !== undefined) {
        agents.set(agentKey(head.plan, head.task), agentId)
      }
      return { ...head, agents: card.agents }
    })
    if (cards.length > count) {
      return undefined
    }
    return { kind, id, title, count, more, cards }
  }
  if (draft.rows.length > count) {
    return undefined
  }
  return { kind, id, title, count, more, rows: draft.rows }
}

/** The sections of `drafts`, or undefined when any is refused. */
function builtSections(
  drafts: readonly DraftSection[],
  agents: Map<string, string>,
): NowSection[] | undefined {
  const sections = drafts.map((draft) => builtSection(draft, agents))
  if (!sections.every((section) => section !== undefined)) {
    return undefined
  }
  return sections
}

/** The blocks of `drafts`, or undefined when any block holds a section that is refused. */
function builtBlocks(
  drafts: readonly DraftBlock[],
  agents: Map<string, string>,
): NowBlock[] | undefined {
  const blocks: NowBlock[] = []
  for (const { head, sections } of drafts) {
    const built = builtSections(sections, agents)
    if (built === undefined) {
      return undefined
    }
    blocks.push({ ...head, sections: built })
  }
  return blocks
}

/**
 * The view and queue the head and fragments make, or undefined when the fragments are not the ones the
 * head names or do not fit together.
 */
function assemblePaneNow(
  head: PaneNowHead,
  fragments: readonly PaneNowFragment[],
): PaneNow | undefined {
  const draft: Draft = { blocks: [], quiet: [], items: [], cards: 0 }
  if (fragments.length !== head.total || !fragments.every((fragment) => place(draft, fragment))) {
    return undefined
  }
  const agents = new Map<string, string>()
  const blocks = builtBlocks(draft.blocks, agents)
  const quiet = builtSections(draft.quiet, agents)
  if (blocks === undefined || quiet === undefined) {
    return undefined
  }
  const { idle } = head
  if ((blocks.length === 0) !== (idle !== undefined)) {
    return undefined
  }
  return {
    view: {
      state: head.state,
      blocks,
      moreBlocks: head.moreBlocks,
      quiet,
      ...(idle !== undefined && { idle }),
      hint: head.hint,
      counts: head.counts,
      ...(head.band !== undefined && { band: head.band }),
      watch: head.watch,
      failures: head.failures,
      opens: head.opens,
      ...(head.auto !== undefined && { auto: head.auto }),
    },
    queue: { ...head.queue, items: draft.items },
    agents,
  }
}

export type { PaneNow, PaneQueue }
export { agentKey, assemblePaneNow, MAX_PANE_NOW_CARDS }
