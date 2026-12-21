/**
 * The operations of the Now view: the work outside a run that put itself on screen (`operation.ts`).
 * A live one is the one block of its work, in place of whatever the plans or batch it works on would
 * show; one that ended without what it was asked stays in that block until the same work starts again
 * or the plans move on.
 */
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import { augmented, endedDraft, liveDraft } from "./nowViewOperationDrafts.ts"
import { plansOf, type Shown, subjectsOf } from "./nowViewOperationParts.ts"
import { isOperationCard, type OperationCard, operationLive } from "./operationRecords.ts"
import { type OperationState, operationEnded } from "./operationShape.ts"

/** The state the view shows `card` in: a live one whose process died was interrupted. */
function shownState(card: OperationCard): OperationState | undefined {
  const { state, keeps } = card.operation
  if (operationEnded(state) || operationLive(card)) {
    return state
  }
  if (keeps) {
    return "interrupted"
  }
  return undefined
}

/** Whether work that ended no longer matters: its plans moved on, or its batch left approval. */
function outdated(ctx: NowContext, card: OperationCard): boolean {
  const moved = plansOf(ctx, card).some(
    (plan) =>
      plan.execution === "running" ||
      plan.execution === "starting" ||
      plan.execution === "stop requested" ||
      plan.execution === "repairing" ||
      (plan.checkpoint?.updatedAt ?? 0) > card.updatedAt,
  )
  const { branch } = card.operation
  const gone =
    branch !== undefined &&
    !ctx.inputs.plans.some((plan) => plan.staged && plan.planningBranch === branch)
  return moved || gone
}

/** The operations to show: the live ones, then the newest outcome of each other piece of work. */
function shownOperations(ctx: NowContext): Shown[] {
  const newest = ctx.inputs.workCards
    .filter(isOperationCard)
    .toSorted((a, b) => b.updatedAt - a.updatedAt)
    .flatMap((card): Shown[] => {
      const state = shownState(card)
      if (state === undefined) {
        return []
      }
      return [{ card, state }]
    })
  const shown = newest.filter(({ state }) => !operationEnded(state))
  const covered = new Set(shown.flatMap(({ card }) => subjectsOf(card)))
  for (const entry of newest.filter(({ state }) => operationEnded(state))) {
    const subjects = subjectsOf(entry.card)
    if (!(subjects.some((subject) => covered.has(subject)) || outdated(ctx, entry.card))) {
      shown.push(entry)
      for (const subject of subjects) {
        covered.add(subject)
      }
    }
  }
  return shown
}

/** `drafts` with `shown` in it. */
function placed(ctx: NowContext, drafts: readonly NowDraft[], shown: Shown): NowDraft[] {
  const subjects = new Set(subjectsOf(shown.card))
  const matched = drafts.filter((draft) => draft.slugs.some((slug) => subjects.has(slug)))
  if (shown.card.operation.augments) {
    return drafts.map((draft) => {
      if (matched.includes(draft) && draft.block.state === "repairing") {
        return augmented(ctx, shown, draft)
      }
      return draft
    })
  }
  if (operationEnded(shown.state)) {
    const [base] = matched
    return [...drafts.filter((draft) => draft !== base), endedDraft(ctx, shown, base)]
  }
  return [...drafts.filter((draft) => !matched.includes(draft)), liveDraft(ctx, shown, matched)]
}

/** `drafts` with every operation the view shows. */
function withOperations(ctx: NowContext, drafts: readonly NowDraft[]): NowDraft[] {
  let placedDrafts = [...drafts]
  for (const shown of shownOperations(ctx)) {
    placedDrafts = placed(ctx, placedDrafts, shown)
  }
  return placedDrafts
}

export { withOperations }
