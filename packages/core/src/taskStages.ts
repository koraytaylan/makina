/** The host's stage drive: the loop that advances a task or a repair to its verified outcome, and the stage reports it keeps. */

import type { AgentReport } from "./cardAgents.ts"
import { errorMessage } from "./errorMessage.ts"
import type { PostGateMilestone } from "./factoryReporters.ts"
import type {
  FactoryDeps,
  TaskCardEvent,
  TaskOutcome,
  TaskRunContext,
  TaskStageEvent,
} from "./factoryTypes.ts"
import { journalEvent } from "./journal.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { TaskDriveResult, TaskDriver } from "./taskDriveTypes.ts"

/**
 * Advance `driver` to its verified terminal outcome: the driver's own budgets bound the loop, and
 * its session recovery restarts a lost role. No model drives a stage, so none can end a task
 * that is still open.
 * @throws {Error} What `driver` throws for a stop, or a refusal when it ends with no verified outcome.
 */
function driveHostStages(driver: TaskDriver, signal: AbortSignal): Promise<TaskDriveResult> {
  return repeatSequentially(async () => {
    const progress = await driver.advance(signal)
    if (!progress.done) {
      return REPEAT
    }
    if (!progress.outcome) {
      throw new Error(`refused: host stages ended at ${progress.stage} with no verified outcome`)
    }
    return { outcome: progress.outcome }
  })
}

/** Terminal stage label: a stopped task is resumable, never reported as failed. */
function outcomeStage(outcome: { ok: boolean; stopped?: boolean }): "done" | "failed" | "stopped" {
  if (outcome.ok) {
    return "done"
  }
  if (outcome.stopped) {
    return "stopped"
  }
  return "failed"
}

/** The card of a run's integration, reported like a task of that name. */
const INTEGRATION_CARD = "integration"
/** The card of a plan's repair, reported like a task of that name. */
const REPAIR_CARD = "repair"
/** The cards a run has of its own, beside its tasks'. */
const RUN_CARD_IDS: readonly string[] = [INTEGRATION_CARD, REPAIR_CARD]

/** What a stage report says besides the stage itself. */
type TaskStageDetail = Pick<TaskStageEvent, "note" | "model" | "logKind">

/** The note of a report: its own, then why these deps report at all. */
function stageNoteOf(deps: Pick<FactoryDeps, "stageNote">, note?: string): string | undefined {
  return [note, deps.stageNote].filter((part) => part !== undefined).join(" · ") || undefined
}

/** Tell the host's listener about one stage; a listener failure is logged and never changes the task. */
function reportTaskStage(
  deps: FactoryDeps,
  task: string,
  stage: string,
  detail: TaskStageDetail = {},
): void {
  journalEvent("stage", { plan: deps.plan.slug, task, stage, ...detail })
  try {
    const note = stageNoteOf(deps, detail.note)
    deps.onTaskStage?.({
      root: deps.root,
      plan: deps.plan.slug,
      task,
      stage,
      at: Date.now(),
      ...detail,
      note,
    })
  } catch (error) {
    deps.log(`task ${task}: the ${stage} stage report failed: ${errorMessage(error)}`)
  }
}

/**
 * Add a notice of a role's turn to the log of the card these deps work on: the driven task's, else
 * the run's integration card. A listener failure is logged and never changes the work.
 */
function reportTaskNotice(
  deps: Partial<Pick<FactoryDeps, "root" | "plan" | "drivenTask" | "onTaskStage" | "log">>,
  notice: string,
): void {
  const { root, plan, onTaskStage, drivenTask: task = INTEGRATION_CARD } = deps
  if (onTaskStage === undefined || root === undefined || plan?.slug === undefined) {
    return
  }
  try {
    journalEvent("notice", { plan: plan.slug, task, notice })
    onTaskStage({ root, plan: plan.slug, task, notice, at: Date.now() })
  } catch (error) {
    deps.log?.(`task ${task}: a notice could not be reported: ${errorMessage(error)}`)
  }
}

/** Where the agent reports of one card go: the card of a plan's run or repair and the feed's listener. */
interface CardFeed {
  readonly root: string
  readonly plan: string
  readonly card: string
  readonly onTaskStage?: (event: TaskCardEvent) => void
  readonly log: (message: string) => void
}

/** Reports one agent of a card; it never throws, so what it reports on is never changed by it. */
type CardAgentSink = (agent: AgentReport) => void

/**
 * The sink of `feed`'s card, or none when the feed has no listener, so nothing is reported where
 * nothing listens. Each report is journaled as an `agent` event and handed to the listener; a
 * listener failure is logged and never changes the work.
 */
function cardAgentSink(feed: CardFeed): CardAgentSink | undefined {
  const { root, plan, card, onTaskStage } = feed
  if (onTaskStage === undefined) {
    return undefined
  }
  return (agent) => {
    try {
      journalEvent("agent", {
        plan,
        task: card,
        id: agent.id,
        kind: agent.kind,
        role: agent.role,
        state: agent.state,
        note: agent.note,
        model: agent.model,
      })
      onTaskStage({ root, plan, task: card, agent, at: agent.at })
    } catch (error) {
      feed.log(`task ${card}: the ${agent.role} agent report failed: ${errorMessage(error)}`)
    }
  }
}

/**
 * The agent sink of the card these deps drive, or of `card` when it names one (the integration's or
 * a repair's); deps that drive no task and name no card have none.
 */
function runCardAgentSink(deps: FactoryDeps, card: string | undefined = deps.drivenTask) {
  if (card === undefined) {
    return
  }
  return cardAgentSink({
    root: deps.root,
    plan: deps.plan.slug,
    card,
    onTaskStage: deps.onTaskStage,
    log: deps.log,
  })
}

/** Announce a stage of the task these deps drive; deps outside a task's own drive announce nothing. */
async function announceHostStage(
  deps: FactoryDeps,
  stage: string,
  detail?: TaskStageDetail,
  post?: PostGateMilestone,
): Promise<void> {
  const { drivenTask: task } = deps
  if (task === undefined) {
    return
  }
  reportTaskStage(deps, task, stage, detail)
  const text = `Task ${task}: ${stage}.`
  if (post) {
    post(text, { task, stage })
    return
  }
  await roleMilestone(deps.api, deps.invokingSessionID, text, { task, stage })
}

/**
 * Report the outcome of the task these deps drive, if any; a recorded failure already published
 * its own milestone.
 */
async function finishHostStages(context: TaskRunContext, outcome: TaskOutcome): Promise<void> {
  const { deps, task, tstate } = context
  if (deps.drivenTask === undefined || tstate.stage === "failed") {
    return
  }
  const stage = outcomeStage(outcome)
  // A landed task's report has no cause; a failed or stopped task's names it on its row.
  reportTaskStage(deps, task.id, stage, { note: (!outcome.ok && outcome.detail) || undefined })
  await roleMilestone(
    deps.api,
    { id: deps.invokingSessionID, outcome: true },
    `Task ${task.id} ${stage}: ${outcome.detail}`,
    {
      task: task.id,
      stage,
    },
  )
}

/**
 * Announce one task-level step that no stage report already names.
 */
async function announceTaskStep(
  deps: FactoryDeps,
  task: string,
  text: string,
  stage: string,
): Promise<void> {
  await roleMilestone(deps.api, deps.invokingSessionID, `Task ${task}: ${text}.`, { task, stage })
}

export type { CardAgentSink, CardFeed, TaskStageDetail }
export {
  announceHostStage,
  announceTaskStep,
  cardAgentSink,
  driveHostStages,
  finishHostStages,
  INTEGRATION_CARD,
  REPAIR_CARD,
  RUN_CARD_IDS,
  reportTaskNotice,
  reportTaskStage,
  runCardAgentSink,
}
