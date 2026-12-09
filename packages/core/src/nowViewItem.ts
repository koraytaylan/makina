/**
 * The blocks of work before a run in the Now view: a tracker item being read, a host-driven planning,
 * a plan that awaits approval and an item that is blocked. Each is a block of its own, with the rail
 * of the work it belongs to.
 */

import { LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import { countOf } from "./countText.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { NOW_CAUSE_CHARACTERS, NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { approvalCard } from "./nowViewNeedCards.ts"
import { itemSubject, planSubject, type RailKind, railOf } from "./nowViewRail.ts"
import { cardsSection, leftEntries, leftRows, rowsSection } from "./nowViewSections.ts"
import { planRows, planScope } from "./nowViewTasks.ts"
import { ageText, clockText, itemLabel, oneLine } from "./nowViewText.ts"
import type { NowCard, NowSubject } from "./nowViewTypes.ts"
import { planningCard, readingCard, readingSentence } from "./nowViewWorkCards.ts"
import type { StoredWorkCard } from "./workCards.ts"

/** The invented sentences of an item's block. */
const PLANNING_SENTENCE = "Writing the plan with the architects."
const BLOCKED_SENTENCE = "The item could not be worked."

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

/** The block of a host-driven planning. */
function planningDraft(ctx: NowContext, card: StoredWorkCard): NowDraft {
  return {
    block: {
      id: `planning:${card.id}`,
      state: "working",
      subject: { title: oneLine(card.title, NOW_NOTE_CHARACTERS) },
      rail: railOf(ctx, "proposal", "plan", "work"),
      headline: "Planning",
      sentence: oneLine(card.note ?? PLANNING_SENTENCE, NOW_NOTE_CHARACTERS),
      clock: clockText(ctx.now, card.startedAt),
      sections: cardsSection("working", [planningCard(card, ctx.now)]),
      actions: [],
    },
    group: "working",
    at: 0,
    slugs: [],
  }
}

/** The plans that await approval, grouped by the branch that approves them all at once. */
function stagedBatches(ctx: NowContext): Map<string, DashboardPlan[]> {
  const batches = new Map<string, DashboardPlan[]>()
  const staged = ctx.inputs.plans.filter(
    (plan) => plan.staged && !plan.invalidRecord && !plan.planningAuthoring,
  )
  for (const plan of staged) {
    const target = plan.planningBranch ?? `${LEGACY_APPROVAL_PREFIX}${plan.slug}`
    batches.set(target, [...(batches.get(target) ?? []), plan])
  }
  return batches
}

/** The rows of the plans of a batch, each task with what it waits for. */
function batchRows(plans: readonly DashboardPlan[], owner: NowIntake | undefined) {
  return plans.flatMap((plan) => planRows(planScope(plan, owner)))
}

/** The rail an approval is on: an item's, or a proposal's of a plan no item owns. */
function approvalKind(owner: NowIntake | undefined): RailKind {
  if (owner === undefined) {
    return "proposal"
  }
  return "item"
}

/** What an approval block says: how the item was read, or how many plans are written. */
function approvalSentence(plans: number, tasks: number, owner: NowIntake | undefined): string {
  if (owner !== undefined) {
    return `the item is read into ${countOf(tasks, "task")}`
  }
  if (plans > 1) {
    return `${plans} plans are written`
  }
  return `the plan has ${countOf(tasks, "task")}`
}

/** The block of a batch of plans that awaits a person's approval. */
function approvalDraft(
  ctx: NowContext,
  target: string,
  plans: readonly DashboardPlan[],
  owner: NowIntake | undefined,
): NowDraft {
  const [first] = plans
  const rows = batchRows(plans, owner)
  let reading: StoredWorkCard | undefined
  if (owner !== undefined) {
    reading = ctx.readings.get(owner.key)
  }
  const left = leftEntries(owner, reading)
  let waited: string | undefined
  if (owner?.savedAt !== undefined) {
    waited = ageText(ctx.now, owner.savedAt)
  }
  const card: NowCard = approvalCard({
    plans,
    target,
    ...(owner !== undefined && { item: owner.key }),
    tasks: rows.length,
    left: left.length,
    ...(waited !== undefined && { waited }),
  })
  let subject: NowSubject = { title: `${plans.length} plans` }
  if (owner !== undefined) {
    subject = itemSubject(owner)
  } else if (plans.length === 1 && first !== undefined) {
    subject = planSubject(first, undefined)
  }
  return {
    block: {
      id: `approve:${target}`,
      state: "needs you",
      subject,
      rail: railOf(ctx, approvalKind(owner), "approve", "wait"),
      headline: "Waiting for you",
      sentence: approvalSentence(plans.length, rows.length, owner),
      ...(waited !== undefined && { clock: waited }),
      sections: [
        ...cardsSection("needs-you", [card]),
        ...rowsSection("plan", rows),
        ...rowsSection("left-out", leftRows(left, owner?.key ?? target)),
      ],
      actions: [],
    },
    group: "needs",
    at: 0,
    slugs: [target, ...plans.map((plan) => plan.slug)],
  }
}

/** Every approval block: the batches the dashboard holds, and the ready items whose plans it does not. */
function approvalDrafts(ctx: NowContext): NowDraft[] {
  const batches = stagedBatches(ctx)
  const drafts = [...batches].map(([target, plans]) =>
    approvalDraft(ctx, target, plans, ctx.branches.get(target)),
  )
  for (const record of ctx.inputs.intake) {
    if (record.state === "ready" && record.branch !== undefined && !batches.has(record.branch)) {
      drafts.push(approvalDraft(ctx, record.branch, [], record))
    }
  }
  return drafts
}

/** The block of an item that is blocked and waits for a person. */
function blockedDraft(ctx: NowContext, record: NowIntake): NowDraft {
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
    actions: [],
  }
  return {
    block: {
      id: `blocked:${record.key}`,
      state: "needs you",
      subject: itemSubject(record),
      rail: railOf(ctx, "item", "read", "failed"),
      headline: "Blocked",
      sentence: oneLine(cause, NOW_NOTE_CHARACTERS),
      sections: [
        ...cardsSection("needs-you", [card]),
        ...rowsSection("left-out", leftRows(leftEntries(record, undefined), record.key)),
      ],
      actions: [],
    },
    group: "needs",
    at: 0,
    slugs: [],
  }
}

/** Every block of work before a run. */
function itemDrafts(ctx: NowContext): NowDraft[] {
  const drafts: NowDraft[] = []
  for (const card of ctx.inputs.workCards.filter((entry) => !entry.stale)) {
    if (card.kind === "reading") {
      drafts.push(readingDraft(ctx, card))
    } else {
      drafts.push(planningDraft(ctx, card))
    }
  }
  drafts.push(...approvalDrafts(ctx))
  for (const record of ctx.inputs.intake) {
    if (record.state === "blocked") {
      drafts.push(blockedDraft(ctx, record))
    }
  }
  return drafts
}

export { itemDrafts }
