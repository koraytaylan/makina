/**
 * The operations of the Now view: the work outside a run that put itself on screen (`operation.ts`).
 * A live one is the one block of its work, in place of whatever the plans or batch it works on would
 * show; one that ended without what it was asked stays in that block until the same work starts again
 * or the plans move on.
 */
import { APPROVAL_OPERATION, LEGACY_APPROVAL_PREFIX } from "./approvalWording.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import { augmented, endedDraft, liveDraft } from "./nowViewOperationDrafts.ts"
import { plansOf, subjectsOf } from "./nowViewOperationParts.ts"
import type { Shown } from "./nowViewOperationWords.ts"
import { isOperationCard, type OperationCard, operationLive } from "./operationRecords.ts"
import { INTAKE_OPERATION, type OperationState, operationEnded } from "./operationShape.ts"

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

/** The approval target of a legacy draft. */
function legacyTarget(slug: string): string {
  return `${LEGACY_APPROVAL_PREFIX}${slug}`
}

/** Whether the batch or the drafts work ended on left approval, or were saved again since. */
function batchMoved(ctx: NowContext, card: OperationCard): boolean {
  const { branch, name, plans = [] } = card.operation
  // An approval under way again says so itself.
  let targets = plans.map(legacyTarget)
  if (branch !== undefined) {
    targets = [branch]
  }
  if (name === APPROVAL_OPERATION && targets.some((target) => ctx.approving.has(target))) {
    return true
  }
  if (branch === undefined) {
    // A refused approval of legacy drafts no longer matters once none of them is a draft.
    return (
      name === APPROVAL_OPERATION &&
      plans.length > 0 &&
      !ctx.inputs.plans.some((plan) => plan.staged && plans.includes(plan.slug))
    )
  }
  const staged = ctx.inputs.plans.filter((plan) => plan.staged && plan.planningBranch === branch)
  // A file's time has a finer grain than a card's: the same millisecond is not later.
  return (
    staged.length === 0 ||
    staged.some((plan) => Math.floor(plan.planningSavedAt ?? 0) > card.updatedAt)
  )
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
  return moved || batchMoved(ctx, card)
}

/** The live operations to show: of those on one piece of work, the one started last. */
function latestLive(newest: readonly Shown[]): Shown[] {
  const shown: Shown[] = []
  const covered = new Set<string>()
  const live = newest
    .filter(({ state }) => !operationEnded(state))
    .toSorted((a, b) => b.card.startedAt - a.card.startedAt)
  for (const entry of live) {
    const subjects = subjectsOf(entry.card)
    // What only adds to its plan's block hides nothing, and nothing hides it.
    if (entry.card.operation.augments || !subjects.some((subject) => covered.has(subject))) {
      shown.push(entry)
    }
    if (!entry.card.operation.augments) {
      for (const subject of subjects) {
        covered.add(subject)
      }
    }
  }
  return shown
}

/** The operations to show: the live ones, then the newest outcome of each other piece of work. */
function shownOperations(ctx: NowContext): Shown[] {
  const newest = ctx.inputs.workCards
    .filter(isOperationCard)
    // While an item is read, the reading's own card says what the intake step does.
    .filter(
      (card) => card.operation.name !== INTAKE_OPERATION || !ctx.readings.has(card.item ?? ""),
    )
    .toSorted((a, b) => b.updatedAt - a.updatedAt)
    .flatMap((card): Shown[] => {
      const state = shownState(card)
      if (state === undefined) {
        return []
      }
      return [{ card, state }]
    })
  const shown = latestLive(newest)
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

/** Whether live work hands its plan over to the block of the run or repair it brought about. */
function givesWay(ctx: NowContext, { card, state }: Shown): boolean {
  return (
    card.operation.yields === true &&
    !operationEnded(state) &&
    plansOf(ctx, card).some(
      (plan) => plan.execution === "starting" || plan.execution === "repairing",
    )
  )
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
  if (givesWay(ctx, shown)) {
    return [...drafts]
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
