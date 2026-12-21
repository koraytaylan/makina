/**
 * What the OpenCode run view reads while it is open: the Now view of the session's checkout and the
 * records it was built from, polled on a timer. The TUI runs in another process than the runs, so
 * everything comes from disk: the plans, each live run's stage record and activity, the tracker's
 * records and the work cards (`loadNowViewInputs`), and the full log of each open detail tab.
 */

import { stat } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import type { DashboardPlanPoll } from "@makina/core/dashboard.ts"
import { onTrackerRefresh } from "@makina/core/dashboardTracker.ts"
import type { DashboardPlan, DashboardTask, RunStateLabel } from "@makina/core/dashboardTypes.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { nowView } from "@makina/core/nowView.ts"
import { loadNowViewInputs } from "@makina/core/nowViewLoad.ts"
import { isActiveWork } from "@makina/core/nowViewOpen.ts"
import type { NowView } from "@makina/core/nowViewTypes.ts"
import type { StageCard, StageRecord } from "@makina/core/stageRecord.ts"
import type { TaskLogLine } from "@makina/core/taskLog.ts"
import { readTaskLog, taskLogPath } from "@makina/core/taskLogFile.ts"
import { INTEGRATION_CARD, REPAIR_CARD } from "@makina/core/taskStages.ts"
import { followWorkCards, type WorkCardFollower } from "@makina/core/workCardWatch.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { batch, createSignal, onCleanup } from "solid-js"
import { orderedReload } from "./orderedReload.ts"
import { stageDetail } from "./runStageNotes.ts"
import { sidebarTaskStatus } from "./taskStageDraw.ts"
import { createCachedRootResolver } from "./tuiCommand.ts"
import type { DetailTabs } from "./tuiDetailTabs.ts"
import {
  SIDEBAR_IDLE_REFRESH_INTERVAL_MS,
  SIDEBAR_REFRESH_INTERVAL_MS,
  scheduleAdaptiveSidebarPoll,
  sidebarLocation,
  watchSidebarLocation,
} from "./tuiSidebarPoll.ts"

/**
 * How old a look at the tracker the panel still takes. The panel opens by itself and stays open for as
 * long as a session does, and it draws of the tracker only the few open items nobody took yet, so it asks
 * far less often than it polls the disk; where makina has each item is read fresh on every poll.
 */
const TRACKER_LOOK_FRESH_MS = 300_000

/** One task a detail tab draws: the task, its plan, its status, its failure cause and its stage note. */
interface TaskDetailEntry {
  readonly task: DashboardTask
  readonly plan: string
  readonly status: ReturnType<typeof sidebarTaskStatus>
  /** Why the task failed, when its run recorded a cause. */
  readonly cause: string | undefined
  /** The note, model and stage clock of the task's stage, from the run's stage record; empty without one. */
  readonly detail: string
}

/** The tab key of the Now tab, which is the run view itself. */
const OVERVIEW_TAB = "overview"

/** A task a detail tab shows: its plan's slug and its id (or its run's own card, `integration` or `repair`). */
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

interface SidebarOrigin {
  readonly sessionId: string
  readonly root: string
}

/**
 * What one poll read: the Now view, the plans and stage records it was built from (a detail tab reads
 * its task from them), when they were read (the clock every stage time is measured against) and the
 * full logs of the open detail tabs.
 */
interface LiveSnapshot {
  readonly origin: SidebarOrigin
  readonly view: NowView
  readonly plans: readonly DashboardPlan[]
  readonly records: ReadonlyMap<string, StageRecord | undefined>
  readonly at: number
  readonly logs: ReadonlyMap<string, TaskLogRead>
}

/** The title a detail tab gives a run's own card, which no plan task stands for. */
const RUN_CARD_TITLES: Readonly<Record<string, string>> = {
  [INTEGRATION_CARD]: "Final gates",
  [REPAIR_CARD]: "Repair",
}

/** The status a card that ended shows in a detail tab; a stopped one is neither done nor failed. */
const ENDED_STAGES: Readonly<Record<string, DashboardTask["status"]>> = {
  done: "done",
  failed: "failed",
  stopped: "unknown",
}

/** The status a run's own card stands for when no stage card was recorded yet. */
const RUN_EXECUTION_STATUS: Readonly<Record<RunStateLabel, DashboardTask["status"]>> = {
  running: "in_progress",
  "stop requested": "in_progress",
  starting: "in_progress",
  repairing: "in_progress",
  "lock unverified": "unknown",
  unreadable: "unknown",
  "not started": "unknown",
  stopped: "unknown",
  interrupted: "unknown",
  failed: "failed",
  complete: "done",
  "in review": "done",
}

/** The task a run's own card stands for in a detail tab, or undefined when its id is not a run card. */
function runCardTask(
  id: string,
  card: StageCard | undefined,
  plan: DashboardPlan,
): DashboardTask | undefined {
  const title = RUN_CARD_TITLES[id]
  if (title === undefined) {
    return undefined
  }
  let status: DashboardTask["status"]
  let stage: string
  if (card === undefined) {
    status = RUN_EXECUTION_STATUS[plan.execution]
    stage = plan.execution
  } else {
    ;({ stage } = card)
    status = ENDED_STAGES[stage] ?? "in_progress"
  }
  return {
    id,
    title,
    status,
    stage,
    dependsOn: [],
    filePath: "",
  }
}

/**
 * The task a detail tab shows, as the plans and stage records have it now; undefined once the task
 * has left its plan. Its log is read separately, from its own file.
 */
function detailEntry(snapshot: LiveSnapshot, ref: TaskDetailRef): TaskDetailEntry | undefined {
  const plan = snapshot.plans.find((candidate) => candidate.slug === ref.plan)
  if (plan === undefined) {
    return undefined
  }
  const card = snapshot.records.get(plan.slug)?.cards[ref.task]
  const task =
    plan.tasks.find((candidate) => candidate.id === ref.task) ?? runCardTask(ref.task, card, plan)
  if (task === undefined) {
    return undefined
  }
  const runCard = RUN_CARD_TITLES[task.id] !== undefined
  let cause = plan.checkpoint?.tasks[task.id]?.failureReason
  if (cause === undefined && runCard) {
    cause = plan.checkpoint?.failureReason ?? plan.checkpoint?.stopReason
  }
  return {
    task,
    plan: plan.slug,
    status: sidebarTaskStatus(task),
    cause,
    detail: stageDetail(card, snapshot.at),
  }
}

const MAX_CACHED_DETAIL_LOGS = 64
const RACY_LOG_WINDOW_MS = 50
const NANOSECONDS_PER_MILLISECOND = 1_000_000n

interface CachedTaskLog {
  readonly signature: string
  readonly read: TaskLogRead
}

function logStatSignature(st: {
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}): string {
  return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}

async function probeTaskLogStat(
  path: string,
): Promise<{ readonly signature: string; readonly racyClean: boolean } | undefined> {
  try {
    const st = await stat(path, { bigint: true })
    if (!st.isFile()) {
      return undefined
    }
    return {
      signature: logStatSignature(st),
      racyClean:
        Date.now() - Number(st.mtimeNs / NANOSECONDS_PER_MILLISECOND) >= RACY_LOG_WINDOW_MS,
    }
  } catch {
    return undefined
  }
}

function storeCachedLog(
  cache: Map<string, CachedTaskLog>,
  path: string,
  entry: CachedTaskLog,
): void {
  if (cache.size >= MAX_CACHED_DETAIL_LOGS && !cache.has(path)) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      cache.delete(oldest)
    }
  }
  cache.set(path, entry)
}

/**
 * The full log of one task, read on its own: a task whose file cannot be read reports why in its
 * own detail tab and leaves every other tab and the run view as they are.
 */
async function readDetailLog(
  root: string,
  ref: TaskDetailRef,
  cache?: Map<string, CachedTaskLog>,
): Promise<TaskLogRead> {
  const path = taskLogPath(root, ref.plan, ref.task)
  let probed: { readonly signature: string; readonly racyClean: boolean } | undefined
  if (cache !== undefined) {
    probed = await probeTaskLogStat(path)
    const cached = cache.get(path)
    if (
      probed?.racyClean === true &&
      cached !== undefined &&
      cached.signature === probed.signature
    ) {
      return cached.read
    }
  }
  try {
    const read: TaskLogRead = { lines: (await readTaskLog(root, ref.plan, ref.task)) ?? [] }
    if (cache !== undefined && probed?.racyClean === true) {
      storeCachedLog(cache, path, { signature: probed.signature, read })
    }
    return read
  } catch (error) {
    cache?.delete(path)
    return { error: errorMessage(error) }
  }
}

function hasLiveClockBlock(view: NowView): boolean {
  return view.blocks.some(isActiveWork)
}

function sameIdleSnapshot(left: LiveSnapshot, right: LiveSnapshot): boolean {
  const { at: _leftClock, ...leftContent } = left
  const { at: _rightClock, ...rightContent } = right
  return (
    !(hasLiveClockBlock(left.view) || hasLiveClockBlock(right.view)) &&
    isDeepStrictEqual(leftContent, rightContent)
  )
}

/** The Now view of a session's checkout, the records it was built from and the open detail logs. */
async function liveSnapshot(
  origin: SidebarOrigin,
  detailTabs: readonly TaskDetailRef[],
  planPoll: DashboardPlanPoll,
  logCache?: Map<string, CachedTaskLog>,
): Promise<LiveSnapshot> {
  const { root } = origin
  const [inputs, logs] = await Promise.all([
    loadNowViewInputs(root, {
      planPoll,
      workFreshMs: TRACKER_LOOK_FRESH_MS,
      backgroundTracker: true,
      ...(detailTabs.length > 0 && { taskDetails: new Set(detailTabs.map((ref) => ref.plan)) }),
    }),
    Promise.all(detailTabs.map((ref) => readDetailLog(root, ref, logCache))),
  ])
  const at = Date.now()
  return {
    origin,
    view: nowView(inputs, at),
    plans: inputs.plans,
    records: new Map(inputs.runs.map((run) => [run.slug, run.record])),
    at,
    logs: new Map(
      detailTabs.map((ref, index) => [taskDetailKey(ref), logs[index] ?? { lines: [] }]),
    ),
  }
}

function watchTracker(resolve: () => Promise<string>, reload: () => Promise<void>): void {
  onCleanup(
    onTrackerRefresh((changed) => {
      ignoreRejection(
        resolve().then(async (root) => {
          if (root === changed) {
            await reload()
          }
        }),
      )
    }),
  )
}

/**
 * Reload as soon as a card of the followed checkout changes, so work another process just accepted,
 * as a repair, does not wait for the idle poll.
 */
function watchWorkOfCheckout(reload: () => Promise<void>): WorkCardFollower {
  const cards = followWorkCards(() => ignoreRejection(reload()))
  onCleanup(cards.stop)
  return cards
}

function useSnapshotSignals() {
  const [snapshot, setSnapshot] = createSignal<LiveSnapshot>()
  const [frame, setFrame] = createSignal(0)
  const [error, setError] = createSignal("")
  const [loaded, setLoaded] = createSignal(false)
  return {
    snapshot,
    frame,
    error,
    reset: () => {
      setSnapshot(undefined)
      setError("")
      setLoaded(false)
    },
    publish: (next: LiveSnapshot) => {
      batch(() => {
        const prev = snapshot()
        if (prev === undefined || !sameIdleSnapshot(prev, next)) {
          setSnapshot(next)
        }
        setError("")
        setLoaded(true)
      })
    },
    fail: (cause: unknown) => {
      batch(() => {
        setError(errorMessage(cause))
        setLoaded(true)
      })
    },
    settled: () => {
      const current = snapshot()
      if (current !== undefined && hasLiveClockBlock(current.view)) {
        setFrame((value) => value + 1)
      }
    },
    pollDelay: () => {
      const current = snapshot()
      if (
        !loaded() ||
        error() !== "" ||
        (current !== undefined && hasLiveClockBlock(current.view))
      ) {
        return SIDEBAR_REFRESH_INTERVAL_MS
      }
      return SIDEBAR_IDLE_REFRESH_INTERVAL_MS
    },
  }
}

function useLiveView(context: TuiContext, sessionId: () => string, detail: DetailTabs) {
  const view = useSnapshotSignals()
  let planPoll: DashboardPlanPoll = {}
  let logCache = new Map<string, CachedTaskLog>()
  const roots = createCachedRootResolver()
  const location = () => sidebarLocation(context, sessionId())
  let currentLocation = location()
  const cards = watchWorkOfCheckout(() => triggerReload(reload, poke))
  const read = orderedReload({
    load: () => {
      const { sessionId: id, directory } = currentLocation
      const [tabs, poll, logs] = [detail.refs(), planPoll, logCache]
      return roots.resolve(directory).then(async (root) => {
        await cards.follow(root)
        return liveSnapshot({ sessionId: id, root }, tabs, poll, logs)
      })
    },
    publish: (next) => {
      if (!refreshMoved(location())) {
        view.publish(next)
      }
    },
    fail: (cause) => {
      if (!refreshMoved(location())) {
        view.fail(cause)
      }
    },
    settled: view.settled,
  })
  const refreshMoved = (next: typeof currentLocation): Promise<void> | undefined => {
    if (
      next.sessionId === currentLocation.sessionId &&
      next.directory === currentLocation.directory
    ) {
      return undefined
    }
    currentLocation = next
    read.invalidate()
    roots.reset()
    planPoll = {}
    logCache = new Map()
    batch(() => {
      detail.reset()
      view.reset()
    })
    return triggerReload(read, poke)
  }
  const reload = (options?: { poll?: boolean }) => refreshMoved(location()) ?? read(options)
  watchTracker(() => roots.resolve(location().directory), reload)
  const { poke } = scheduleAdaptiveSidebarPoll(view.pollDelay, () => reload({ poll: true }), reload)
  watchSidebarLocation(location, refreshMoved)
  return {
    snapshot: view.snapshot,
    frame: view.frame,
    error: view.error,
    reload: () => {
      roots.reset()
      return triggerReload(reload, poke)
    },
  }
}

function triggerReload(reload: () => Promise<void>, poke: () => void): Promise<void> {
  const next = reload()
  poke()
  return next
}

export type { LiveSnapshot, SidebarOrigin, TaskDetailEntry, TaskDetailRef, TaskLogRead }
export { detailEntry, OVERVIEW_TAB, TRACKER_LOOK_FRESH_MS, taskDetailKey, useLiveView }
