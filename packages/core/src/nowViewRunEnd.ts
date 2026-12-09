/** The blocks of a run that ends in a person's hands or a review: a run that needs a person, and a delivered request. */
import type { DashboardPlan } from "./dashboardTypes.ts"
import { NOW_NOTE_CHARACTERS } from "./nowViewBounds.ts"
import { integrationCard } from "./nowViewCards.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { knownCause, needsCard } from "./nowViewNeedCards.ts"
import { planSubject, progressOf, railKindOf, railOf } from "./nowViewRail.ts"
import { draftOf, leftSections, runStep, stopActions } from "./nowViewRunParts.ts"
import { cardsSection, rowsSection } from "./nowViewSections.ts"
import { causeSentence, reviewSentence } from "./nowViewSentences.ts"
import { doneRows, failedFact, failedRows, planScope, waitingRows } from "./nowViewTasks.ts"
import { ageText, clockOfMs, dotted, oneLine } from "./nowViewText.ts"
import type { NowBlockState, NowCard, NowRow } from "./nowViewTypes.ts"

/** The invented sentences of a run that needs a person. */
const FAILED_SENTENCE = "The run failed. Resume it, or retry the failed task."
const INTERRUPTED_SENTENCE = "The run ended before it finished."
const STOPPED_SENTENCE = "The run was stopped, but not by you."
const UNVERIFIED_SENTENCE = "Another process may still hold this run."

/** The sentence and headline of a run that needs a person, by how it ended. */
function needsWords(plan: DashboardPlan): { headline: string; sentence: string } {
  switch (plan.execution) {
    case "failed":
      return { headline: "Failed", sentence: FAILED_SENTENCE }
    case "lock unverified":
      return { headline: "Stopped", sentence: UNVERIFIED_SENTENCE }
    case "interrupted":
      return { headline: "Stopped", sentence: INTERRUPTED_SENTENCE }
    default:
      return { headline: "Stopped", sentence: STOPPED_SENTENCE }
  }
}

/** A block of a run that failed, was interrupted or was stopped by the host. */
function needsDraft(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowDraft {
  const scope = planScope(plan, owner)
  const step = runStep(plan)
  const words = needsWords(plan)
  const sentence = causeSentence(knownCause(plan), words.sentence)
  const named = failedFact(scope)?.task.id
  const state: NowBlockState = "needs you"
  return draftOf(
    plan,
    "needs",
    {
      state,
      subject: planSubject(plan, owner),
      rail: railOf(ctx, railKindOf(owner), step, "failed"),
      headline: words.headline,
      sentence,
      ...(plan.elapsedMs !== undefined && { clock: clockOfMs(plan.elapsedMs) }),
      progress: progressOf(scope),
      sections: [
        ...cardsSection("needs-you", [needsCard(scope, ctx, step)]),
        ...rowsSection("failed", failedRows(scope, named)),
        ...rowsSection("not-started", waitingRows(scope, new Set(), false)),
        ...rowsSection("done", doneRows(scope, { past: step === "gates", gatesPassed: false })),
        ...leftSections(ctx, owner),
      ],
      actions: [],
    },
    plan.checkpoint?.updatedAt ?? 0,
  )
}

/** The one row of the request a delivered plan waits on: how it stands, its age and where it merges. */
function requestRows(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowRow[] {
  const { checkpoint } = plan
  const live = plan.execution !== "in review"
  let state = "awaiting its review"
  if (live) {
    state = "changes asked"
  }
  let age: string | undefined
  if (checkpoint?.updatedAt !== undefined && !live) {
    age = ageText(ctx.now, checkpoint.updatedAt)
  }
  let then = "the plan lands"
  if (owner !== undefined) {
    then = "the item closes by itself"
  }
  let label = "The request"
  if (checkpoint?.delivery !== undefined) {
    label = `Request #${checkpoint.delivery.number}`
  }
  return [
    {
      id: `${plan.slug}/request`,
      mark: "waiting",
      label,
      note: dotted([state, age]),
      detail: oneLine(
        `merges into ${checkpoint?.baseBranch ?? "the base branch"}, then ${then}`,
        NOW_NOTE_CHARACTERS,
      ),
      plan: plan.slug,
      ...(owner !== undefined && { item: owner.key }),
      actions: [],
    },
  ]
}

/** A block of a delivered plan: its request awaits a review, or a feedback round answers one. */
function reviewDraft(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowDraft {
  const scope = planScope(plan, owner)
  const live = plan.execution !== "in review"
  const round = plan.checkpoint?.delivery?.round !== undefined
  const cards: NowCard[] = []
  const card = integrationCard(plan, ctx, owner?.key)
  if (card !== undefined && round) {
    cards.push(card)
  }
  const since = plan.checkpoint?.updatedAt
  return draftOf(plan, "review", {
    state: "in review",
    subject: planSubject(plan, owner),
    rail: railOf(ctx, railKindOf(owner), "in review", "wait"),
    headline: "In review",
    sentence: reviewSentence(plan, live),
    ...(since !== undefined && !live && { clock: ageText(ctx.now, since) }),
    progress: progressOf(scope),
    sections: [
      ...cardsSection("working", cards),
      ...rowsSection("waiting", requestRows(ctx, plan, owner)),
      ...rowsSection("done", doneRows(scope, { past: true, gatesPassed: true })),
      ...leftSections(ctx, owner),
    ],
    actions: stopActions(plan),
  })
}

export { needsDraft, reviewDraft }
