/**
 * The cards of a run in the Now view: a task, the run's integration (its final gates, a feedback round
 * or a delivery) and a repair, each built from the plan, its stage record and the agents in the card.
 */
import type { DashboardPlan } from "./dashboardTypes.ts"
import { gateTrack, stageAgents, track } from "./nowViewAgents.ts"
import { MAX_NOW_LOG_LINES, NOW_CAUSE_CHARACTERS, NOW_TITLE_CHARACTERS } from "./nowViewBounds.ts"
import type { NowContext } from "./nowViewContext.ts"
import type { TaskFact, TaskScope } from "./nowViewTasks.ts"
import { clockOfMs, clockText, dotted, oneLine, tokensText } from "./nowViewText.ts"
import type { NowCard, NowTrackStep } from "./nowViewTypes.ts"
import type { StageCard } from "./stageRecord.ts"
import { shownTaskLog, TASK_LOG_GLYPHS } from "./taskLog.ts"
import { INTEGRATION_CARD, REPAIR_CARD } from "./taskStages.ts"

/** The steps of a task's track, and the track step each stage the host reports sits at. */
const TASK_TRACK = ["develop", "gates", "review", "land"] as const
const TASK_TRACK_AT: Readonly<Record<string, number>> = {
  develop: 0,
  architect: 0,
  amend: 0,
  fix: 0,
  gate: 1,
  gates: 1,
  review: 2,
  land: 3,
  deliver: 3,
  teardown: TASK_TRACK.length,
}

/** The steps of a feedback round's track, and the step each integration stage sits at. */
const ROUND_TRACK = ["answer", "review", "gates", "push"] as const
const ROUND_TRACK_AT: Readonly<Record<string, number>> = { fix: 0, review: 1, gates: 2, deliver: 3 }
/** The stage word a feedback round says for the integration stage that has another name there. */
const ROUND_WORDS: Readonly<Record<string, string>> = { fix: "answer", deliver: "push" }

/** The steps of a repair's track, and the step each repair stage sits at. */
const REPAIR_TRACK = ["setup", "repair", "proof", "resume"] as const
const REPAIR_TRACK_AT: Readonly<Record<string, number>> = {
  setup: 0,
  repair: 1,
  review: 1,
  proof: 2,
}

/** What the integration card is titled by the stage it is in. */
const INTEGRATION_TITLES: Readonly<Record<string, string>> = {
  land: "Landing the plan",
  teardown: "Cleaning up",
  deliver: "Delivering the plan",
}
const FINAL_GATES_TITLE = "Final gates"

/** The stages that end a card. */
const ENDED_STAGES: ReadonlySet<string> = new Set(["done", "failed", "stopped"])

/** The stage word of a stage the host spells another way. */
const STAGE_WORDS: Readonly<Record<string, string>> = { gate: "gates", registered: "setup" }

function stageWord(stage: string): string {
  return STAGE_WORDS[stage] ?? stage
}

/** The `who` field of a card: its round or attempt and its model, when it has either. */
function whoOf(card: StageCard | undefined): { who?: string } {
  const who = dotted([card?.note, card?.model])
  if (who === "") {
    return {}
  }
  return { who }
}

/** The newest log lines of a card, each with the glyph of its kind, oldest first. */
function logLines(card: StageCard | undefined): string[] {
  return shownTaskLog(card?.log)
    .slice(-MAX_NOW_LOG_LINES)
    .map((line) => `${TASK_LOG_GLYPHS[line.kind]} ${oneLine(line.text, NOW_CAUSE_CHARACTERS)}`)
}

/** The stage record's card of `id` for `plan`, while it has not ended. */
function liveCard(ctx: NowContext, plan: string, id: string): StageCard | undefined {
  const card = ctx.runs.get(plan)?.record?.cards[id]
  if (card === undefined || ENDED_STAGES.has(card.stage)) {
    return undefined
  }
  return card
}

/** The track of a stage along `names`, none before a stage the track does not know. */
function stageTrack(
  names: readonly string[],
  at: Readonly<Record<string, number>>,
  stage: string,
): NowTrackStep[] {
  return track(names, at[stage] ?? -1)
}

/** The card of a task of a live run. The stage record may lack it: the checkpoint's stage stands in. */
function taskCard(scope: TaskScope, fact: TaskFact, ctx: NowContext): NowCard {
  const { plan } = scope
  const { task } = fact
  const card = ctx.runs.get(plan.slug)?.record?.cards[task.id]
  const stage = card?.stage ?? task.stage ?? "working"
  const { agents, more } = stageAgents(card, ctx.now)
  const tokens = tokensText(task.tokens)
  let elapsed: string | undefined
  if (task.elapsedMs !== undefined) {
    elapsed = clockOfMs(task.elapsedMs)
  }
  return {
    id: `${plan.slug}/${task.id}`,
    tone: "work",
    title: oneLine(task.title, NOW_TITLE_CHARACTERS),
    ...(fact.ref !== undefined && { ref: fact.ref }),
    tag: fact.tag,
    plan: plan.slug,
    task: task.id,
    ...(scope.item !== undefined && { item: scope.item }),
    ...(card !== undefined && { clock: clockText(ctx.now, card.at) }),
    stage: stageWord(stage),
    ...whoOf(card),
    ...(elapsed !== undefined && { elapsed }),
    ...(tokens !== undefined && { tokens }),
    track: stageTrack(TASK_TRACK, TASK_TRACK_AT, stage),
    agents,
    moreAgents: more,
    log: logLines(card),
    actions: [],
  }
}

/** The request a delivered plan's run is about, as the cards and sentences name it. */
function requestName(plan: DashboardPlan): string {
  const number = plan.checkpoint?.delivery?.number
  if (number === undefined) {
    return "the request"
  }
  return `request #${number}`
}

/** The card of a run's integration while it works: its final gates, a feedback round, a landing or a delivery. */
function integrationCard(plan: DashboardPlan, ctx: NowContext, item?: string): NowCard | undefined {
  const card = liveCard(ctx, plan.slug, INTEGRATION_CARD)
  if (card === undefined) {
    return undefined
  }
  const delivery = plan.checkpoint?.delivery
  let next = "correction"
  if (delivery?.round !== undefined) {
    next = "answer"
  }
  const { agents, more } = stageAgents(card, ctx.now, next)
  let title = INTEGRATION_TITLES[card.stage] ?? FINAL_GATES_TITLE
  let subtitle = plan.slug
  let stage = stageWord(card.stage)
  let steps = gateTrack(card)
  if (delivery?.round !== undefined) {
    title = `Feedback round ${delivery.rounds + 1}`
    subtitle = requestName(plan)
    stage = ROUND_WORDS[card.stage] ?? stage
    steps = stageTrack(ROUND_TRACK, ROUND_TRACK_AT, card.stage)
  }
  return {
    id: `${plan.slug}/${INTEGRATION_CARD}`,
    tone: "work",
    title,
    subtitle,
    plan: plan.slug,
    task: INTEGRATION_CARD,
    ...(item !== undefined && { item }),
    clock: clockText(ctx.now, card.at),
    stage,
    ...whoOf(card),
    ...(steps !== undefined && { track: steps }),
    agents,
    moreAgents: more,
    log: logLines(card),
    actions: [],
  }
}

/** The card of a plan's repair: its pass, its track, and the blocker it repairs as its cause. */
function repairCard(plan: DashboardPlan, ctx: NowContext, item?: string): NowCard {
  const card = liveCard(ctx, plan.slug, REPAIR_CARD)
  const { agents, more } = stageAgents(card, ctx.now, "repair")
  const blocker = plan.checkpoint?.failureReason
  const failedAt = plan.checkpoint?.updatedAt
  return {
    id: `${plan.slug}/${REPAIR_CARD}`,
    tone: "repair",
    title: "Repair",
    subtitle: plan.slug,
    plan: plan.slug,
    task: REPAIR_CARD,
    ...(item !== undefined && { item }),
    ...(card !== undefined && { clock: clockText(ctx.now, card.at) }),
    stage: stageWord(card?.stage ?? "repair"),
    ...whoOf(card),
    ...(failedAt !== undefined && { elapsed: clockText(ctx.now, failedAt) }),
    track: stageTrack(REPAIR_TRACK, REPAIR_TRACK_AT, card?.stage ?? "repair"),
    agents,
    moreAgents: more,
    ...(blocker !== undefined && {
      cause: `Blocker: ${oneLine(blocker, NOW_CAUSE_CHARACTERS)}`,
    }),
    log: logLines(card),
    actions: [],
  }
}

/** The track of a repair at `stage`. */
function repairTrack(stage: string): NowTrackStep[] {
  return stageTrack(REPAIR_TRACK, REPAIR_TRACK_AT, stage)
}

export { integrationCard, liveCard, repairCard, repairTrack, requestName, stageWord, taskCard }
