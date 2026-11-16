/**
 * What the OpenCode run view reads while it is open: the plans of the session's checkout,
 * each live run's host phase and stage record, polled on a timer.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createEffect, createSignal, onCleanup } from "solid-js"
import { checkoutRoot, loadDashboardPlans } from "../dashboard.ts"
import { executionMayBeLive } from "../dashboardRun.ts"
import type { DashboardPlan } from "../dashboardTypes.ts"
import { ignoreRejection } from "../noop.ts"
import { readFactoryActivity } from "../progress.ts"
import { type RunPhase, runPhase } from "../runPhase.ts"
import { readStageRecord, type StageRecord } from "../stageRecord.ts"
import { repairDetail, stageDetail } from "./runStageNotes.ts"
import { type LiveTask, sidebarTaskStatus } from "./taskStageDraw.ts"
import { invokingLocation } from "./tuiCommand.ts"

/** How often the sidebar polls the checkout's plans while it is open. */
const SIDEBAR_REFRESH_INTERVAL_MS = 2000

/** What the view reads beside the plans: each live run's host phase and stage record. */
interface LiveRecords {
  phases: RunPhase[]
  records: Map<string, StageRecord | undefined>
  /** When the records were read, the clock every stage time is measured against. */
  at: number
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

/** The host phases and stage records of the live runs among `plans`. */
async function liveRecords(root: string, plans: readonly DashboardPlan[]): Promise<LiveRecords> {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  const [activities, records] = await Promise.all([
    Promise.all(live.map((plan) => readFactoryActivity(root, plan.slug))),
    Promise.all(live.map((plan) => readStageRecord(root, plan.slug))),
  ])
  const at = Date.now()
  const phases = live.flatMap((plan, index) => {
    const phase = runPhase(plan, activities[index], at, repairDetail(records[index], at))
    return (phase && [phase]) || []
  })
  return { phases, records: new Map(live.map((plan, index) => [plan.slug, records[index]])), at }
}

/** The records of a view that has read none yet. */
const NO_RECORDS: LiveRecords = { phases: [], records: new Map(), at: 0 }

/**
 * The plans of the session's checkout, their live runs' host phases and stage records, the
 * refresh count and the last load error, polled while mounted.
 */
function useLivePlans(context: TuiContext, sessionId: string) {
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
      const loadedRecords = await liveRecords(root, loaded)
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
  return { plans, live, frame, error }
}

export type { LiveRecords }
export { liveRuns, useLivePlans }
