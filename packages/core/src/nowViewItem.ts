/**
 * The blocks of work before a run in the Now view: a tracker item being read, a host-driven planning,
 * a plan that awaits approval and an item that is blocked. Each is a block of its own, with the rail
 * of the work it belongs to.
 */

import { approvalDrafts } from "./nowViewApproval.ts"
import { NOW_CAUSE_CHARACTERS, NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { itemSubject, railOf } from "./nowViewRail.ts"
import { cardsSection, leftEntries, leftRows, rowsSection } from "./nowViewSections.ts"
import { clockText, itemLabel, oneLine } from "./nowViewText.ts"
import type { NowAction, NowCard, NowSubject, NowTone } from "./nowViewTypes.ts"
import { INTAKE_QUEUE_BLOCKED, itemAction } from "./nowViewWatch.ts"
import { planningCard, readingCard, readingSentence } from "./nowViewWorkCards.ts"
import { WAITING_FOR_CHAT_NOTE } from "./planningCard.ts"
import type { StoredWorkCard } from "./workCards.ts"

/** The invented sentences of an item's block. */
const PLANNING_SENTENCE = "Writing the plan with the architects."
/** What a planning between two steps says: nothing runs until the chat takes the next one. */
const PLANNING_IDLE_SENTENCE = "No planner is running; the chat's next planning step continues it."
const PLANNING_IDLE_WAITS = "the chat's next planning step continues it"
const BLOCKED_SENTENCE = "The item could not be worked."
/** Said first when the same item also has a staged plan, which is approved in its own block. */
const BLOCKED_STAGED_SENTENCE = "Its staged plan awaits approval in its own block."
const BLOCKED_AGAIN_SENTENCE = "Read it again as it is, or change it on the tracker first."
const BLOCKED_WATCHED_SENTENCE = "The watch reads it again once it changes on the tracker."
const BLOCKED_BUSY_SENTENCE = "It can be read again once the watch or auto mode has stopped."

/** The subject of a reading: its record's item, or just the card's own words. */
function readingSubject(card: StoredWorkCard, record: NowIntake | undefined): NowSubject {
  if (record !== undefined) {
    return itemSubject(record)
  }
  return { title: oneLine(card.title, NOW_NOTE_CHARACTERS), aside: itemLabel(card.item ?? "") }
}

/** The block of a tracker item being read. */
function readingDraft(ctx: NowContext, card: StoredWorkCard): NowDraft {
  const record = ctx.inputs.intake.find((entry) => entry.key === card.item)
  const key = card.item ?? card.id
  return {
    block: {
      id: `reading:${key}`,
      state: "working",
      subject: readingSubject(card, record),
      rail: railOf(ctx, "item", "read", "work"),
      headline: "Reading",
      sentence: readingSentence(card),
      clock: clockText(ctx.now, card.startedAt),
      sections: [
        ...cardsSection("working", [readingCard(card, ctx.now)]),
        ...rowsSection("left-out", leftRows(leftEntries(record, card), key)),
      ],
      actions: [],
    },
    group: "working",
    at: 0,
    slugs: [],
  }
}

/** The headline and rail tone of a planning: it waits when its card says the model has the turn. */
function planningWords(card: StoredWorkCard): {
  headline: string
  sentence: string
  tone: NowTone
  waits?: string
} {
  if (card.note === WAITING_FOR_CHAT_NOTE) {
    return {
      headline: "Planning \u00b7 idle, waiting for this chat",
      sentence: PLANNING_IDLE_SENTENCE,
      tone: "wait",
      waits: PLANNING_IDLE_WAITS,
    }
  }
  return { headline: "Planning", sentence: card.note ?? PLANNING_SENTENCE, tone: "work" }
}

/** The block of a host-driven planning. */
function planningDraft(ctx: NowContext, card: StoredWorkCard): NowDraft {
  const { headline, sentence, tone, waits } = planningWords(card)
  return {
    block: {
      id: `planning:${card.id}`,
      state: "working",
      subject: { title: oneLine(card.title, NOW_NOTE_CHARACTERS) },
      rail: railOf(ctx, "proposal", "plan", tone),
      headline,
      sentence: oneLine(sentence, NOW_NOTE_CHARACTERS),
      ...(waits !== undefined && { waits }),
      clock: clockText(ctx.now, card.startedAt),
      sections: cardsSection("working", [planningCard(card, ctx.now)]),
      actions: [],
    },
    group: "working",
    at: 0,
    slugs: [],
  }
}

/** What a blocked item's block says it may do next: be read again by a person, by the watch, or later. */
function blockedSentence(ctx: NowContext, key: string): string {
  if (ctx.intakeQueueBlocked) {
    return `It waits: ${INTAKE_QUEUE_BLOCKED}.`
  }
  if (ctx.itemCommandAllowed) {
    return BLOCKED_AGAIN_SENTENCE
  }
  if (ctx.watchCovers(key)) {
    return BLOCKED_WATCHED_SENTENCE
  }
  return BLOCKED_BUSY_SENTENCE
}

/** The action that reads a blocked item again, offered while the command would not be refused. */
function blockedActions(ctx: NowContext, { key, destination }: NowIntake): NowAction[] {
  if (!ctx.itemCommandAllowed) {
    return []
  }
  return [itemAction(key, destination, "read it again", true)]
}

/** The block of an item that is blocked and waits for a person. */
function blockedDraft(ctx: NowContext, record: NowIntake, planStaged: boolean): NowDraft {
  let sentence = blockedSentence(ctx, record.key)
  if (planStaged) {
    sentence = `${BLOCKED_STAGED_SENTENCE} ${sentence}`
  }
  const cause = oneLine(record.cause ?? BLOCKED_SENTENCE, NOW_CAUSE_CHARACTERS)
  const card: NowCard = {
    id: `item:${record.key}/blocked`,
    tone: "failed",
    title: "Item blocked",
    subtitle: itemLabel(record.key),
    item: record.key,
    stage: "read",
    cause,
    agents: [],
    moreAgents: 0,
    log: [],
    actions: blockedActions(ctx, record),
  }
  return {
    block: {
      id: `blocked:${record.key}`,
      state: "needs you",
      subject: itemSubject(record),
      rail: railOf(ctx, "item", "read", "failed"),
      headline: "Blocked",
      sentence,
      sections: [
        ...cardsSection("needs-you", [card]),
        ...rowsSection("left-out", leftRows(leftEntries(record, undefined), record.key)),
      ],
      actions: [],
    },
    group: "needs",
    at: record.savedAt ?? 0,
    slugs: [],
  }
}

/** Every block of work before a run. */
function itemDrafts(ctx: NowContext): NowDraft[] {
  const drafts: NowDraft[] = []
  for (const card of ctx.inputs.workCards.filter((entry) => !entry.stale)) {
    if (card.kind === "reading") {
      drafts.push(readingDraft(ctx, card))
    } else if (card.kind === "planning") {
      drafts.push(planningDraft(ctx, card))
    }
  }
  const approvals = approvalDrafts(ctx)
  drafts.push(...approvals)
  const staged = new Set<string>()
  for (const { block } of approvals) {
    const owner = ctx.branches.get(block.id.slice("approve:".length))
    if (owner !== undefined) {
      staged.add(owner.key)
    }
  }
  for (const record of ctx.inputs.intake) {
    if (record.state === "blocked") {
      drafts.push(blockedDraft(ctx, record, staged.has(record.key)))
    }
  }
  return drafts
}

export { itemDrafts }
