/** The blocks of a run that ends in a person's hands or a review: a run that needs a person, and a delivered request. */
import type { DashboardPlan } from "./dashboardTypes.ts"
import { integrationCard } from "./nowViewCards.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { needsCard } from "./nowViewNeedCards.ts"
import { needsNextStep } from "./nowViewNext.ts"
import { planSubject, progressOf, railKindOf, railOf } from "./nowViewRail.ts"
import { requestRows, roundLive } from "./nowViewRequest.ts"
import { draftOf, hasRequest, leftSections, runStep, stopActions } from "./nowViewRunParts.ts"
import { cardsSection, rowsSection } from "./nowViewSections.ts"
import { reviewSentence } from "./nowViewSentences.ts"
import { doneRows, failedRows, planScope, waitingRows } from "./nowViewTasks.ts"
import { ageText, clockOfMs } from "./nowViewText.ts"
import type { NowBlockState, NowCard, NowTone } from "./nowViewTypes.ts"

/** The headline of a run that needs a person, by how it ended. */
function needsHeadline(plan: DashboardPlan): string {
  switch (plan.execution) {
    case "failed":
      return "Failed"
    case "unreadable":
      return "Unreadable"
    case "lock unverified":
      return "Unverified"
    default:
      return "Stopped"
  }
}

/** A block of a run that failed, was interrupted or was stopped by the host. */
function needsDraft(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowDraft {
  const scope = planScope(plan, owner)
  const step = runStep(plan)
  const named = scope.failed[0]?.task.id
  const state: NowBlockState = "needs you"
  return draftOf(
    plan,
    "needs",
    {
      state,
      subject: planSubject(plan, owner),
      rail: railOf(ctx, railKindOf(owner, hasRequest(plan)), step, "failed"),
      headline: needsHeadline(plan),
      sentence: needsNextStep(scope),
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

function reviewTone(plan: DashboardPlan, settled: boolean): NowTone {
  if (settled || plan.execution === "stop requested") {
    return "wait"
  }
  return "work"
}

function reviewHeadline(plan: DashboardPlan, settled: boolean): string {
  if (settled) {
    return "In review"
  }
  if (plan.execution === "stop requested") {
    return "Stopping"
  }
  if (plan.execution === "starting" && !roundLive(plan)) {
    return "Checking request"
  }
  return "Answering review"
}

/** A block of a delivered plan: its request awaits a review, or a feedback round answers one. */
function reviewDraft(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowDraft {
  const scope = planScope(plan, owner)
  const settled = plan.execution === "in review"
  const cards: NowCard[] = []
  const card = integrationCard(plan, ctx, owner?.key)
  if (card !== undefined && (!settled || roundLive(plan))) {
    cards.push(card)
  }
  let group: "review" | "working" = "review"
  let state: NowBlockState = "in review"
  if (!settled) {
    group = "working"
    state = "working"
  }
  const since = plan.checkpoint?.updatedAt
  let clock: string | undefined
  if (since !== undefined && settled) {
    clock = ageText(ctx.now, since)
  } else if (!settled && plan.elapsedMs !== undefined) {
    clock = clockOfMs(plan.elapsedMs)
  }
  return draftOf(plan, group, {
    state,
    subject: planSubject(plan, owner),
    rail: railOf(ctx, railKindOf(owner, true), "in review", reviewTone(plan, settled)),
    headline: reviewHeadline(plan, settled),
    sentence: reviewSentence(plan),
    ...(clock !== undefined && { clock }),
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
