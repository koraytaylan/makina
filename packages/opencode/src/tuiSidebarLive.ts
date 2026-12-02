/**
 * What the OpenCode run view reads while it is open: the plans of the session's checkout,
 * each live run's host phase and stage record, polled on a timer.
 */

import { checkoutRoot, loadDashboardPlans } from "@makina/core/dashboard.ts"
import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { readFactoryActivity } from "@makina/core/progress.ts"
import { type RunPhase, runPhase } from "@makina/core/runPhase.ts"
import { readStageRecord, type StageRecord } from "@makina/core/stageRecord.ts"
import type { TaskLogLine } from "@makina/core/taskLog.ts"
import { readTaskLog } from "@makina/core/taskLogFile.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { repairDetail, stageDetail } from "./runStageNotes.ts"
import { type LiveTask, sidebarTaskStatus } from "./taskStageDraw.ts"
import { invokingLocation } from "./tuiCommand.ts"

/** How often the sidebar polls the checkout's plans while it is open. */
const SIDEBAR_REFRESH_INTERVAL_MS = 2000

/** One task a detail tab draws: its live entry without the log, which the detail reads from its file. */
type TaskDetailEntry = Omit<LiveTask, "log">

/** The tab key of the run tab, which is the run view itself. */
const OVERVIEW_TAB = "overview"

/** A task a detail tab shows: its plan's slug and its id. */
interface TaskDetailRef {
  readonly plan: string
  readonly task: string
}

/** The key of a detail tab, unique per task. */
function taskDetailKey(ref: TaskDetailRef): string {
  return JSON.stringify([ref.plan, ref.task])
}

/** A task's full log as it was read, or why it could not be read. */
type TaskLogRead = { readonly lines: readonly TaskLogLine[] } | { readonly error: string }

/** What the view reads beside the plans: each live run's host phase and stage record, and the full logs of its open detail tabs. */
interface LiveRecords {
  phases: RunPhase[]
  records: Map<string, StageRecord | undefined>
  /** When the records were read, the clock every stage time is measured against. */
  at: number
  logs: Map<string, TaskLogRead>
}

/**
 * The task a detail tab shows, as the plans and live records have it now; undefined once the task
 * has left its plan. Its log is read separately, from its own file.
 */
function detailEntry(
  plans: readonly DashboardPlan[],
  live: LiveRecords,
  ref: TaskDetailRef,
): TaskDetailEntry | undefined {
  const plan = plans.find((candidate) => candidate.slug === ref.plan)
  const task = plan?.tasks.find((candidate) => candidate.id === ref.task)
  if (plan === undefined || task === undefined) {
    return undefined
  }
  return {
    task,
    plan: plan.slug,
    status: sidebarTaskStatus(task),
    cause: plan.checkpoint?.tasks[task.id]?.failureReason,
    detail: stageDetail(live.records.get(plan.slug)?.cards[task.id], live.at),
  }
}

/** The live runs of `plans`, with each run's marked tasks and their stage notes. */
function liveRuns(plans: readonly DashboardPlan[], live: LiveRecords): LiveTask[] {
  return plans
    .filter((plan) => executionMayBeLive(plan.execution))
    .flatMap((plan) =>
      plan.tasks
        .filter((task) => task.gated !== true)
        .map((task) => ({
          task,
          plan: plan.slug,
          status: sidebarTaskStatus(task),
          cause: plan.checkpoint?.tasks[task.id]?.failureReason,
          detail: stageDetail(live.records.get(plan.slug)?.cards[task.id], live.at),
          log: live.records.get(plan.slug)?.cards[task.id]?.log ?? [],
        })),
    )
}

/**
 * The full log of one task, read on its own: a task whose file cannot be read reports why in its
 * own detail tab and leaves every other tab and the run view as they are.
 */
async function readDetailLog(root: string, ref: TaskDetailRef): Promise<TaskLogRead> {
  try {
    return { lines: (await readTaskLog(root, ref.plan, ref.task)) ?? [] }
  } catch (error) {
    return { error: errorMessage(error) }
  }
}

/** The host phases, stage records and the full logs of the open detail tabs, read from `root`. */
async function liveRecords(
  root: string,
  plans: readonly DashboardPlan[],
  detailTabs: readonly TaskDetailRef[],
): Promise<LiveRecords> {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  const [activities, records, logs] = await Promise.all([
    Promise.all(live.map((plan) => readFactoryActivity(root, plan.slug))),
    Promise.all(live.map((plan) => readStageRecord(root, plan.slug))),
    Promise.all(detailTabs.map((ref) => readDetailLog(root, ref))),
  ])
  const at = Date.now()
  const phases = live.flatMap((plan, index) => {
    const phase = runPhase(plan, activities[index], at, repairDetail(records[index], at))
    return (phase && [phase]) || []
  })
  return {
    phases,
    records: new Map(live.map((plan, index) => [plan.slug, records[index]])),
    at,
    logs: new Map(
      detailTabs.map((ref, index) => [taskDetailKey(ref), logs[index] ?? { lines: [] }]),
    ),
  }
}

/** The records of a view that has read none yet. */
const NO_RECORDS: LiveRecords = { phases: [], records: new Map(), at: 0, logs: new Map() }

/**
 * The plans of the session's checkout, their live runs' host phases and stage records, the
 * refresh count and the last load error, polled while mounted.
 */
function useLivePlans(
  context: TuiContext,
  sessionId: string,
  detailTabs: () => readonly TaskDetailRef[] = () => [],
) {
  const [plans, setPlans] = createSignal<DashboardPlan[]>([])
  const [live, setLive] = createSignal<LiveRecords>(NO_RECORDS)
  const [frame, setFrame] = createSignal(0)
  const [error, setError] = createSignal("")
  const location = () =>
    context.data.session.get(sessionId)?.location.directory ?? invokingLocation(context).directory
  const load = async () => {
    try {
      const root = await checkoutRoot(location())
      const loaded = await loadDashboardPlans(root)
      const loadedRecords = await liveRecords(root, loaded, detailTabs())
      setPlans(loaded)
      setLive(loadedRecords)
      setError("")
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
    setFrame((value) => value + 1)
  }
  createEffect(() => {
    const timer = setInterval(() => ignoreRejection(load()), SIDEBAR_REFRESH_INTERVAL_MS)
    onCleanup(() => clearInterval(timer))
    ignoreRejection(load())
  })
  return { plans, live, frame, error, reload: load }
}

export type { LiveRecords, TaskDetailEntry, TaskDetailRef, TaskLogRead }
export { detailEntry, liveRuns, OVERVIEW_TAB, taskDetailKey, useLivePlans }
