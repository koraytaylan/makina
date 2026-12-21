/**
 * The blocks of a plan's run in the Now view: work under way, a repair, a run that needs a person and
 * a delivered request that awaits its review. A run a person stopped is no block: it is parked.
 */

import { isPersonStopReason } from "./checkpointStop.ts"
import { executionRunsTasks } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { pidIsLive } from "./lockGuard.ts"
import { NOW_NOTE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import { integrationCard, liveCard, repairCard, taskCard } from "./nowViewCards.ts"
import type { NowContext, NowDraft } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { planSubject, progressOf, railKindOf, railOf } from "./nowViewRail.ts"
import { needsDraft, reviewDraft } from "./nowViewRunEnd.ts"
import {
  draftOf,
  hasRequest,
  leftSections,
  repairStopActions,
  runStep,
  stopActions,
  verificationSection,
} from "./nowViewRunParts.ts"
import { cardsSection, rowsSection } from "./nowViewSections.ts"
import {
  causeSentence,
  gatesSentence,
  implementingSentence,
  STOPPING_SENTENCE,
} from "./nowViewSentences.ts"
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
import { REPAIR_WAIT_STAGE } from "./repairCard.ts"
import { runPhase } from "./runPhase.ts"
import type { StageCard } from "./stageRecord.ts"
import { INTEGRATION_CARD, REPAIR_CARD } from "./taskStages.ts"

/** The invented sentences of a run's block. */
const STARTING_SENTENCE = "Checking the repository before the first task."
const GATES_SENTENCE = "Checking the combined work before it lands."
const REPAIR_SENTENCE = "The run resumes by itself once the repair passes."
const REPAIR_WAIT_SENTENCE = "The next repair attempt starts by itself."
const OWN_REPAIR_SENTENCE =
  "A repair you started is under way; its outcome arrives in the conversation."

/**
 * What a starting run is doing, in the words of its host phase: the position of its readiness proof
 * while one runs, else the step it is on before its first task.
 */
function startingSentence(ctx: NowContext, plan: DashboardPlan): string {
  const activity = ctx.runs.get(plan.slug)?.activity
  const phase = runPhase(plan, activity, ctx.now)
  let sentence = phase?.detail[0]
  if (activity?.stage === "preflight" && phase !== undefined) {
    sentence = [phase.headline, ...phase.detail].join(" · ")
  }
  return oneLine(sentence ?? STARTING_SENTENCE, NOW_TITLE_CHARACTERS)
}

/** The sentence under a working run's rail. */
function workingSentence(ctx: NowContext, scope: TaskScope, step: NowStep): string {
  const { plan } = scope
  if (plan.execution === "stop requested") {
    return STOPPING_SENTENCE
  }
  if (plan.execution === "starting") {
    return startingSentence(ctx, plan)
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
  if (!executionRunsTasks(scope.plan.execution)) {
    return []
  }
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
  let waiting = waitingRows(scope, working, true, ctx.runs.get(plan.slug)?.record?.cards)
  if (step === "gates") {
    waiting = []
  }
  let tone: NowTone = "work"
  let headline = "Implementing"
  if (step === "gates") {
    headline = "Final gates"
  }
  if (plan.execution === "starting") {
    headline = "Starting"
  }
  if (plan.execution === "stop requested") {
    tone = "wait"
    headline = "Stopping"
  }
  return draftOf(plan, "working", {
    state: "working",
    subject: planSubject(plan, owner),
    rail: railOf(ctx, railKindOf(owner, hasRequest(plan)), step, tone),
    headline,
    sentence: workingSentence(ctx, scope, step),
    ...(plan.elapsedMs !== undefined && { clock: clockOfMs(plan.elapsedMs) }),
    progress: progressOf(scope),
    sections: [
      ...cardsSection("working", cards),
      ...verificationSection(plan),
      ...rowsSection("failed", failedRows(scope, undefined)),
      ...rowsSection("up-next", waiting),
      ...rowsSection("done", doneRows(scope, { past: step === "gates", gatesPassed: false })),
      ...leftSections(ctx, owner),
    ],
    actions: stopActions(plan),
  })
}

/** The words of a repair block: the host's own repair works, or waits for its next attempt. */
function repairWords(
  plan: DashboardPlan,
  waiting: StageCard | undefined,
): { headline: string; sentence: string; tone: NowTone } {
  if (waiting === undefined) {
    return {
      headline: "Repairing by itself",
      sentence: causeSentence(plan.checkpoint?.failureReason, REPAIR_SENTENCE),
      tone: "repair",
    }
  }
  return {
    headline: "Waiting to repair again",
    sentence: oneLine(waiting.note ?? REPAIR_WAIT_SENTENCE, NOW_NOTE_CHARACTERS),
    tone: "wait",
  }
}

/** A block of a run the host repairs by itself. */
function repairDraft(ctx: NowContext, plan: DashboardPlan, owner: NowIntake | undefined): NowDraft {
  const scope = planScope(plan, owner)
  const step = runStep(plan)
  const since = plan.checkpoint?.updatedAt
  const card = liveCard(ctx, plan.slug, REPAIR_CARD)
  let waiting: StageCard | undefined
  if (card?.stage === REPAIR_WAIT_STAGE) {
    waiting = card
  }
  const words = repairWords(plan, waiting)
  return draftOf(plan, "repairing", {
    state: "repairing",
    subject: planSubject(plan, owner),
    rail: railOf(ctx, railKindOf(owner, hasRequest(plan)), step, words.tone),
    headline: words.headline,
    sentence: words.sentence,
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

/** A block of a repair a person started on a run that rests: no resume or retry while it is under way. */
function ownRepairDraft(
  ctx: NowContext,
  plan: DashboardPlan,
  owner: NowIntake | undefined,
): NowDraft {
  const scope = planScope(plan, owner)
  const step = runStep(plan)
  return draftOf(plan, "repairing", {
    state: "repairing",
    subject: planSubject(plan, owner),
    rail: railOf(ctx, railKindOf(owner, hasRequest(plan)), step, "repair"),
    headline: "Repairing",
    sentence: OWN_REPAIR_SENTENCE,
    progress: progressOf(scope),
    sections: [
      ...cardsSection("working", [repairCard(plan, ctx, owner?.key)]),
      ...rowsSection("done", doneRows(scope, { past: step !== "implement", gatesPassed: false })),
      ...leftSections(ctx, owner),
    ],
    actions: repairStopActions(plan),
  })
}

function writerIsLive(ctx: NowContext, slug: string): boolean {
  const run = ctx.runs.get(slug)
  if (run === undefined) {
    return true
  }
  if (run.writerLive !== undefined) {
    return run.writerLive
  }
  const writer = run.record?.writer
  if (writer === undefined) {
    return true
  }
  try {
    return pidIsLive(writer.pid)
  } catch {
    return true
  }
}

/** Whether the plan's task cards have a live integration card the view can show. */
function hasLiveIntegration(ctx: NowContext, plan: DashboardPlan): boolean {
  return liveCard(ctx, plan.slug, INTEGRATION_CARD) !== undefined && writerIsLive(ctx, plan.slug)
}

/** The states of a run that rests and a person may repair. */
const restingExecutions: ReadonlySet<DashboardPlan["execution"]> = new Set([
  "failed",
  "stopped",
  "interrupted",
])

/** Whether the plan's stage record holds a live repair card (a leftover backoff wait or dead writer is not a live repair). */
function hasLiveRepair(ctx: NowContext, plan: DashboardPlan): boolean {
  const card = liveCard(ctx, plan.slug, REPAIR_CARD)
  if (card === undefined || card.stage === REPAIR_WAIT_STAGE) {
    return false
  }
  return writerIsLive(ctx, plan.slug)
}

/** Whether a run a person stopped: its marker's reason names a route of a person. */
function stoppedByPerson(plan: DashboardPlan): boolean {
  const reason = plan.checkpoint?.stopReason
  return plan.execution === "stopped" && reason !== undefined && isPersonStopReason(reason)
}

/** The block a plan's run makes, or none when it is quiet: parked, in review without a request under way, landed or not started. */
function runDraft(ctx: NowContext, plan: DashboardPlan): NowDraft | undefined {
  const owner = ctx.owners.get(plan.slug)
  if (plan.manualRepair || (restingExecutions.has(plan.execution) && hasLiveRepair(ctx, plan))) {
    return ownRepairDraft(ctx, plan, owner)
  }
  const { execution } = plan
  switch (execution) {
    case "running":
    case "starting":
    case "stop requested":
      if (hasRequest(plan)) {
        return reviewDraft(ctx, plan, owner)
      }
      return workingDraft(ctx, plan, owner)
    case "repairing":
      return repairDraft(ctx, plan, owner)
    case "failed":
    case "interrupted":
    case "unreadable":
    case "lock unverified":
    case "stopped":
    case "not started":
      if (!plan.automaticRepairStop && (execution === "not started" || stoppedByPerson(plan))) {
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
