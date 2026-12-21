/**
 * The blocks an operation makes of the plans' own drafts: the one block of a live one, the outcome
 * over what an ended one's plan still offers, and what an automatic repair adds to its plan's block.
 */
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import {
  dismissActions,
  includedRows,
  operationCard,
  ownRail,
  questionRows,
  stopActions,
  subjectOf,
  subjectsOf,
} from "./nowViewOperationParts.ts"
import { type Shown, sentence, words } from "./nowViewOperationWords.ts"
import { cardsSection, rowsSection } from "./nowViewSections.ts"
import { causeSentence } from "./nowViewSentences.ts"
import { ageText, clockText } from "./nowViewText.ts"
import type { NowCard, NowSection } from "./nowViewTypes.ts"
import { REPAIR_WAIT_STAGE } from "./repairCard.ts"
import { REPAIR_CARD } from "./taskStages.ts"

/** The rows of a block an operation takes over: its lists, without its cards and their actions. */
function keptRows(base: NowDraft | undefined): NowSection[] {
  return base?.block.sections.filter((section) => section.kind === "rows") ?? []
}

/** The repair card a block's plan already draws from its stage record. */
function heldRepairCard(base: NowDraft | undefined): NowCard | undefined {
  const cards = base?.block.sections.flatMap((section) => {
    if (section.kind === "cards") {
      return [...section.cards]
    }
    return []
  })
  return cards?.find((card) => card.task === REPAIR_CARD)
}

/** The one block of a live operation, in place of the drafts `replaced` of its plans or batch. */
function liveDraft(ctx: NowContext, shown: Shown, replaced: readonly NowDraft[]): NowDraft {
  const { card } = shown
  // The block of the first plan named gives the subject and rail; the others are listed under it.
  const [first] = card.operation.plans ?? []
  const base =
    replaced.find((draft) => draft.block.subject.plan?.slug === first) ??
    replaced.find((draft) => draft.block.state === "repairing") ??
    replaced.at(0)
  const { headline, tone, state, group, waits } = words(shown)
  let rail = ownRail(ctx, card, tone)
  if (base !== undefined) {
    rail = { ...base.block.rail, tone }
  }
  let subject = subjectOf(ctx, card)
  if (base !== undefined) {
    ;({ subject } = base.block)
  }
  const progress = base?.block.progress
  return {
    block: {
      id: `operation:${card.operation.ref}`,
      state,
      subject,
      rail,
      headline,
      sentence: sentence(shown),
      ...(waits !== undefined && { waits }),
      clock: clockText(ctx.now, card.startedAt),
      ...(progress !== undefined && { progress }),
      sections: [
        ...cardsSection("working", [operationCard(ctx, shown, heldRepairCard(base))]),
        ...keptRows(base),
        ...rowsSection(
          "included",
          includedRows(ctx, replaced, base?.block.subject.plan?.slug ?? ""),
        ),
      ],
      actions: stopActions(ctx, shown),
    },
    group,
    at: card.updatedAt,
    slugs: [...new Set([...replaced.flatMap((draft) => draft.slugs), ...subjectsOf(card)])],
  }
}

/** `actions` without an approval, which would be refused. */
function withoutApproval(sections: readonly NowSection[]): NowSection[] {
  return sections.map((section) => {
    if (section.kind === "rows") {
      return section
    }
    return {
      ...section,
      cards: section.cards.map((card) => ({
        ...card,
        actions: card.actions.filter((action) => action.kind !== "approve"),
      })),
    }
  })
}

/** The block of ended work: its outcome first, over what `base` still offers. */
function endedDraft(ctx: NowContext, shown: Shown, base: NowDraft | undefined): NowDraft {
  const { card } = shown
  const { headline, tone } = words(shown)
  let sections = base?.block.sections ?? []
  // Its own retry offers the approval again, so the block offers it once.
  if (card.operation.approvalRefused || card.operation.retry?.kind === "approve") {
    sections = withoutApproval(sections)
  }
  const [first, ...rest] = sections
  let cards = [operationCard(ctx, shown)]
  let after = sections
  if (first?.kind === "cards" && first.id === "needs-you") {
    cards = [...cards, ...first.cards]
    after = rest
  }
  let rail = ownRail(ctx, card, tone)
  if (base !== undefined) {
    rail = { ...base.block.rail, tone }
  }
  let subject = subjectOf(ctx, card)
  if (base !== undefined) {
    ;({ subject } = base.block)
  }
  const progress = base?.block.progress
  return {
    block: {
      id: `operation:${card.operation.ref}`,
      state: "needs you",
      subject,
      rail,
      headline,
      sentence: sentence(shown),
      clock: ageText(ctx.now, card.updatedAt),
      ...(progress !== undefined && { progress }),
      sections: [...cardsSection("needs-you", cards), ...questionRows(shown), ...after],
      actions: [...(base?.block.actions ?? []), ...dismissActions(shown)],
    },
    group: "needs",
    at: card.updatedAt,
    slugs: [...new Set([...(base?.slugs ?? []), ...subjectsOf(card)])],
  }
}

/** A block an automatic repair's card adds to: its blocker, roles and log on the plan's repair. */
function augmented(ctx: NowContext, shown: Shown, draft: NowDraft): NowDraft {
  const { card } = shown
  const held = heldRepairCard(draft)
  let { sentence: said } = draft.block
  if (card.stage !== REPAIR_WAIT_STAGE) {
    said = causeSentence(card.operation.cause, said)
  }
  const sections = draft.block.sections.map((section) => {
    if (section.kind === "rows") {
      return section
    }
    return {
      ...section,
      cards: section.cards.map((entry) => {
        if (entry !== held) {
          return entry
        }
        return {
          ...operationCard(ctx, shown, entry),
          title: entry.title,
          stage: entry.stage,
          ...(entry.track !== undefined && { track: entry.track }),
          ...(entry.clock !== undefined && { clock: entry.clock }),
        }
      }),
    }
  })
  return { ...draft, block: { ...draft.block, sentence: said, sections } }
}

export { augmented, endedDraft, liveDraft }
