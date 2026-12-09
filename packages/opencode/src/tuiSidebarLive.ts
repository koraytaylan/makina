/**
 * What the OpenCode run view reads while it is open: the plans of the session's checkout,
 * each live run's host phase and stage record, polled on a timer.
 */

import { checkoutRoot, loadDashboardPlans } from "@makina/core/dashboard.ts"
import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import type { DashboardPlan } from "@makina/core/dashboardTypes.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { type FactoryActivity, readFactoryActivity } from "@makina/core/progress.ts"
import { type RunPhase, runPhase } from "@makina/core/runPhase.ts"
import { readStageRecord, type StageRecord } from "@makina/core/stageRecord.ts"
import type { TaskLogLine } from "@makina/core/taskLog.ts"
import { readTaskLog } from "@makina/core/taskLogFile.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createSignal, onCleanup, onMount } from "solid-js"
import { orderedReload } from "./orderedReload.ts"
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

/**
 * What the view reads beside the plans: each live run's host phase and stage record, why a live
 * run's activity snapshot or stage record could not be read, and the full logs of its open detail
 * tabs.
 */
interface LiveRecords {
  phases: RunPhase[]
  records: Map<string, StageRecord | undefined>
  /** Each live run whose activity snapshot or stage record could not be read, by slug, and why. */
  recordErrors: Map<string, string>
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

/**
 * A live run's records as they were read: its activity snapshot and stage record, each undefined
 * when it could not be read, and why, its causes joined as the progress footer joins them.
 */
interface RunRecordsRead {
  readonly activity: FactoryActivity | undefined
  readonly record: StageRecord | undefined
  readonly error?: string
}

/** The value `read` settles with, or undefined and the cause when it rejects. */
async function settled<Value>(
  read: Promise<Value | undefined>,
): Promise<{ value: Value | undefined; error?: string }> {
  try {
    return { value: await read }
  } catch (error) {
    return { value: undefined, error: errorMessage(error) }
  }
}

/**
 * The activity snapshot and stage record of one run, read on their own: a file that cannot be read
 * reports why for its own plan and leaves every other run's records as they are.
 */
async function readRunRecords(root: string, slug: string): Promise<RunRecordsRead> {
  const [activity, record] = await Promise.all([
    settled(readFactoryActivity(root, slug)),
    settled(readStageRecord(root, slug)),
  ])
  const causes = [activity.error, record.error].filter((cause) => cause !== undefined)
  return {
    activity: activity.value,
    record: record.value,
    ...(causes.length > 0 && { error: causes.join("; ") }),
  }
}

/** The host phases, stage records and the full logs of the open detail tabs, read from `root`. */
async function liveRecords(
  root: string,
  plans: readonly DashboardPlan[],
  detailTabs: readonly TaskDetailRef[],
): Promise<LiveRecords> {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  const [reads, logs] = await Promise.all([
    Promise.all(live.map((plan) => readRunRecords(root, plan.slug))),
    Promise.all(detailTabs.map((ref) => readDetailLog(root, ref))),
  ])
  const at = Date.now()
  const records = reads.map((read) => read.record)
  const phases = live.flatMap((plan, index) => {
    const phase = runPhase(plan, reads[index]?.activity, at, repairDetail(records[index], at))
    return (phase && [phase]) || []
  })
  return {
    phases,
    records: new Map(live.map((plan, index) => [plan.slug, records[index]])),
    recordErrors: new Map(
      live.flatMap((plan, index) => {
        const error = reads[index]?.error
        if (error === undefined) {
          return []
        }
        return [[plan.slug, error] as const]
      }),
    ),
    at,
    logs: new Map(
      detailTabs.map((ref, index) => [taskDetailKey(ref), logs[index] ?? { lines: [] }]),
    ),
  }
}

/** The records of a view that has read none yet. */
const NO_RECORDS: LiveRecords = {
  phases: [],
  records: new Map(),
  recordErrors: new Map(),
  at: 0,
  logs: new Map(),
}

/**
 * The plans of the session's checkout, their live runs' host phases and stage records, the
 * refresh count, whether a poll has settled yet and the last load error, polled while mounted.
 * Loads publish in call order and a timer poll waits for the load in flight (`./orderedReload.ts`).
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
  const [loaded, setLoaded] = createSignal(false)
  const location = () =>
    context.data.session.get(sessionId)?.location.directory ?? invokingLocation(context).directory
  const reload = orderedReload({
    load: async () => {
      const root = await checkoutRoot(location())
      const loadedPlans = await loadDashboardPlans(root)
      return { plans: loadedPlans, live: await liveRecords(root, loadedPlans, detailTabs()) }
    },
    publish: (snapshot) => {
      setPlans(snapshot.plans)
      setLive(snapshot.live)
      setError("")
      setLoaded(true)
    },
    fail: (cause) => {
      setError(errorMessage(cause))
      setLoaded(true)
    },
    settled: () => setFrame((value) => value + 1),
  })
  onMount(() => {
    const timer = setInterval(
      () => ignoreRejection(reload({ poll: true })),
      SIDEBAR_REFRESH_INTERVAL_MS,
    )
    onCleanup(() => clearInterval(timer))
    ignoreRejection(reload())
  })
  return { plans, live, frame, error, loaded, reload: () => reload() }
}

export type { LiveRecords, TaskDetailEntry, TaskDetailRef, TaskLogRead }
export {
  detailEntry,
  liveRuns,
  OVERVIEW_TAB,
  SIDEBAR_REFRESH_INTERVAL_MS,
  taskDetailKey,
  useLivePlans,
}
