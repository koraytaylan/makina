/**
 * The blocks of a plan's run in the Now view: work under way, a repair, a run that needs a person and
 * a delivered request that awaits its review. A run a person stopped is no block: it is parked.
 */
import { isPersonStopReason } from "./checkpointStop.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import { integrationCard, liveCard, repairCard, taskCard } from "./nowViewCards.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { planSubject, progressOf, railKindOf, railOf } from "./nowViewRail.ts"
import { needsDraft, reviewDraft } from "./nowViewRunEnd.ts"
import { draftOf, leftSections, runStep, stopActions } from "./nowViewRunParts.ts"
import { cardsSection, rowsSection } from "./nowViewSections.ts"
import { causeSentence, gatesSentence, implementingSentence } from "./nowViewSentences.ts"
import {
  afterRepairRows,
  doneRows,
  failedRows,
  isWorking,
  planScope,
  type TaskScope,
  waitingRows,
} from "./nowViewTasks.ts"
import { clockOfMs, clockText, oneLine } from "./nowViewText.ts"
import type { NowStep, NowTone } from "./nowViewTypes.ts"
import { runPhase } from "./runPhase.ts"
import { INTEGRATION_CARD } from "./taskStages.ts"

/** The invented sentences of a run's block. */
const STARTING_SENTENCE = "Checking the repository before the first task."
const STOPPING_SENTENCE = "Interrupting the work and saving the run."
const GATES_SENTENCE = "Checking the combined work before it lands."
const REPAIR_SENTENCE = "The run resumes by itself once the repair passes."

/** The sentence under a working run's rail. */
function workingSentence(ctx: NowContext, scope: TaskScope, step: NowStep): string {
  const { plan } = scope
  if (plan.execution === "stop requested") {
    return STOPPING_SENTENCE
  }
  if (plan.execution === "starting") {
    return STARTING_SENTENCE
  }
  if (step === "gates") {
    const phase = runPhase(plan, ctx.runs.get(plan.slug)?.activity, ctx.now)
    return (
      gatesSentence(ctx, plan) ?? oneLine(phase?.headline ?? GATES_SENTENCE, NOW_TITLE_CHARACTERS)
    )
  }
  return implementingSentence(progressOf(scope))
}

/** The cards of a working run: the tasks at work, and the integration while it works. */
function workingCards(scope: TaskScope, ctx: NowContext) {
  const cards = scope.facts
    .filter((fact) =>
      isWorking(fact.task, ctx.runs.get(scope.plan.slug)?.record?.cards[fact.task.id]),
    )
    .map((fact) => taskCard(scope, fact, ctx))
  const integration = integrationCard(scope.plan, ctx, scope.item)
  if (integration !== undefined) {
    cards.push(integration)
  }
  return cards
}

/** A block of work under way: its tasks at work, those waiting for a slot and those done. */
function workingDraft(
  ctx: NowContext,
  plan: DashboardPlan,
  owner: NowIntake | undefined,
): NowDraft {
  const scope = planScope(plan, owner)
  const step = runStep(plan)
  const cards = workingCards(scope, ctx)
  const working = new Set(cards.map((card) => card.task).filter((id) => id !== undefined))
  let waiting = waitingRows(scope, working, true)
  if (step === "gates") {
    waiting = []
  }
  let tone: NowTone = "work"
  let headline = "Implementing"
  if (step === "gates") {
    headline = "Final gates"
  }
  if (plan.execution === "stop requested") {
    tone = "wait"
    headline = "Stopping"
  }
  return draftOf(plan, "working", {
    state: "working",
    subject: planSubject(plan, owner),
    rail: railOf(ctx, railKindOf(owner), step, tone),
    headline,
    sentence: workingSentence(ctx, scope, step),
    ...(plan.elapsedMs !== undefined && { clock: clockOfMs(plan.elapsedMs) }),
    progress: progressOf(scope),
    sections: [
      ...cardsSection("working", cards),
      ...rowsSection("failed", failedRows(scope, undefined)),
      ...rowsSection("up-next", waiting),
      ...rowsSection("done", doneRows(scope, { past: step === "gates", gatesPassed: false })),
      ...leftSections(ctx, owner),
    ],
    actions: stopActions(plan),
  })
}

/** A block of a run the host repairs by itself. */
function repairDraft(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowDraft {
  const scope = planScope(plan, owner)
  const step = runStep(plan)
  const since = plan.checkpoint?.updatedAt
  const sentence = causeSentence(plan.checkpoint?.failureReason, REPAIR_SENTENCE)
  return draftOf(plan, "repairing", {
    state: "repairing",
    subject: planSubject(plan, owner),
    rail: railOf(ctx, railKindOf(owner), step, "repair"),
    headline: "Repairing by itself",
    sentence,
    ...(since !== undefined && { clock: clockText(ctx.now, since) }),
    progress: progressOf(scope),
    sections: [
      ...cardsSection("working", [repairCard(plan, ctx, owner?.key)]),
      ...rowsSection("after-repair", afterRepairRows(scope)),
      ...rowsSection("done", doneRows(scope, { past: step === "gates", gatesPassed: false })),
      ...leftSections(ctx, owner),
    ],
    actions: stopActions(plan),
  })
}

/** Whether the plan's task cards have a live integration card the view can show. */
function hasLiveIntegration(ctx: NowContext, plan: DashboardPlan): boolean {
  return liveCard(ctx, plan.slug, INTEGRATION_CARD) !== undefined
}

/** Whether a run a person stopped: its marker's reason names a route of a person. */
function stoppedByPerson(plan: DashboardPlan): boolean {
  const reason = plan.checkpoint?.stopReason
  return plan.execution === "stopped" && reason !== undefined && isPersonStopReason(reason)
}

/** The block a plan's run makes, or none when it is quiet: parked, in review without a request under way, landed or not started. */
function runDraft(ctx: NowContext, plan: DashboardPlan): NowDraft | undefined {
  const owner = ctx.owners.get(plan.slug)
  const delivered = plan.checkpoint?.delivery !== undefined
  switch (plan.execution) {
    case "running":
    case "starting":
    case "stop requested":
      if (delivered) {
        return reviewDraft(ctx, plan, owner)
      }
      return workingDraft(ctx, plan, owner)
    case "repairing":
      return repairDraft(ctx, plan, owner)
    case "failed":
    case "interrupted":
    case "lock unverified":
      return needsDraft(ctx, plan, owner)
    case "stopped":
      if (stoppedByPerson(plan)) {
        return undefined
      }
      return needsDraft(ctx, plan, owner)
    case "in review":
      if (owner !== undefined || hasLiveIntegration(ctx, plan)) {
        return reviewDraft(ctx, plan, owner)
      }
      return undefined
    default:
      return undefined
  }
}

export { runDraft, stoppedByPerson }
