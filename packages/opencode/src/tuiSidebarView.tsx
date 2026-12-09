/**
 * The Makina run panel's drawing for OpenCode: the live runs' tasks drawn the way
 * the second host's dashboard pane draws them — a header with the run state, a progress
 * bar with the counter, the percentage and the tally of every status, what the host is
 * doing for a run that works no task (its final plan gates, an automatic repair), then the
 * tasks in three groups: a card for the work under way, a dim row for what waits and a row for
 * what is done. The vocabulary and the arithmetic come from the shared run view
 * (`../runTaskView.ts`), so a task reads the same as in the second host's pane.
 */

import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import type { DashboardPlan, RunStateLabel } from "@makina/core/dashboardTypes.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { restingRun } from "@makina/core/runPhase.ts"
import { RUN_TASK_GROUPS, runTaskTally } from "@makina/core/runTaskView.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createMemo, createSignal, For, Show } from "solid-js"
import { recentStageLines } from "./runStageNotes.ts"
import { RUN_VIEW_PADDING, runViewContentWidth } from "./runViewLayout.ts"
import type { LiveTask, SidebarPalette } from "./taskStageDraw.ts"
import { type DetailTabs, useDetailTabs } from "./tuiDetailTabs.ts"
import { ProgressRows, RunHeader } from "./tuiSidebarHeader.tsx"
import {
  detailEntry,
  type LiveRecords,
  liveRuns,
  OVERVIEW_TAB,
  taskDetailKey,
  useLivePlans,
} from "./tuiSidebarLive.ts"
import { PhaseBlocks, ReadFailures, RecentBlock } from "./tuiSidebarPhase.tsx"
import { TaskGroup } from "./tuiSidebarTasks.tsx"
import { RunTabStrip, TaskDetailView } from "./tuiTaskDetail.tsx"

/** The theme tokens the sidebar draws with, resolved once from the active theme. */
function sidebarPalette(context: TuiContext): SidebarPalette {
  const { theme } = context
  return {
    accent: theme.hue.accent[400],
    muted: theme.text.muted,
    success: theme.text.feedback.success.base,
    error: theme.text.feedback.error.base,
    warning: theme.text.feedback.warning.base,
    info: theme.text.feedback.info.base,
    text: theme.text.base,
  }
}

/** What the panel says until its first poll has settled, so it never denies a run it has not read. */
const LOADING_MESSAGE = "Loading Makina runs…"

/**
 * The text the view shows when no run may be live: the error of a failed read, else the loading
 * text before the first poll has settled, else the rest message. A view without a rest message
 * shows nothing at rest.
 */
function restTextOf(error: string, loaded: boolean, restMessage: string | undefined): string {
  if (error !== "") {
    return `makina: ${error}`
  }
  if (restMessage === undefined) {
    return ""
  }
  if (!loaded) {
    return LOADING_MESSAGE
  }
  return restMessage
}

/**
 * The run view for one session: the live runs' task cards and bars, or nothing at rest unless
 * `restMessage` is given, and a tab per task whose detail is open beside the run tab. It measures
 * its own width and fits its parts to it, so it reads the same in a narrow panel as in a wide one.
 */
function RunSidebarView(props: { context: TuiContext; sessionID: string; restMessage?: string }) {
  const { context } = props
  const detail = useDetailTabs()
  const { plans, live, frame, error, loaded, reload } = useLivePlans(
    context,
    props.sessionID,
    detail.refs,
  )
  const [measured, setMeasured] = createSignal(0)
  const width = createMemo(() => runViewContentWidth(measured()))
  const palette = sidebarPalette(context)
  const tasks = createMemo(() => liveRuns(plans(), live()))
  const restText = () => restTextOf(error(), loaded(), props.restMessage)
  const openDetail = (entry: LiveTask) => {
    detail.open({ plan: entry.plan, task: entry.task.id })
    ignoreRejection(reload())
  }
  return (
    <Show when={liveCount(plans()) > 0 || restText() !== "" || detail.refs().length > 0}>
      <box
        flexDirection="column"
        width="100%"
        paddingX={RUN_VIEW_PADDING}
        onSizeChange={function () {
          setMeasured(this.width)
        }}
      >
        <RunPanelBody
          detail={detail}
          tasks={tasks()}
          plans={plans()}
          live={live()}
          frame={frame()}
          restText={restText()}
          error={error()}
          width={width()}
          palette={palette}
          theme={context.theme}
          onOpen={openDetail}
        />
      </box>
    </Show>
  )
}

/** The tab strip above the body, then either the active detail tab or the run tab. */
function RunPanelBody(props: {
  detail: DetailTabs
  tasks: readonly LiveTask[]
  plans: readonly DashboardPlan[]
  live: LiveRecords
  frame: number
  restText: string
  error: string
  width: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
  onOpen: (entry: LiveTask) => void
}) {
  const activeEntry = createMemo(() => {
    const ref = props.detail.activeRef()
    return ref && detailEntry(props.plans, props.live, ref)
  })
  const activeRead = createMemo(() => {
    const ref = props.detail.activeRef()
    return ref && props.live.logs.get(taskDetailKey(ref))
  })
  return (
    <>
      <Show when={props.detail.refs().length > 0}>
        <RunTabStrip
          tabs={props.detail.tabs()}
          active={props.detail.active()}
          theme={props.theme}
          onSelect={props.detail.setActive}
          onClose={props.detail.close}
        />
      </Show>
      <Show
        when={props.detail.active() === OVERVIEW_TAB}
        fallback={
          <TaskDetailView
            entry={activeEntry()}
            read={activeRead()}
            width={props.width}
            frame={props.frame}
            palette={props.palette}
            theme={props.theme}
          />
        }
      >
        <RunOverview
          tasks={props.tasks}
          plans={props.plans}
          live={props.live}
          frame={props.frame}
          restText={props.restText}
          error={props.error}
          width={props.width}
          palette={props.palette}
          theme={props.theme}
          onOpen={props.onOpen}
        />
      </Show>
    </>
  )
}

/**
 * The run tab: while a run may be live, its header, what could not be read, its bar, phases and
 * task groups; otherwise the rest text and the run that last came to rest.
 */
function RunOverview(props: {
  tasks: readonly LiveTask[]
  plans: readonly DashboardPlan[]
  live: LiveRecords
  frame: number
  restText: string
  error: string
  width: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
  onOpen: (entry: LiveTask) => void
}) {
  const { theme } = props
  const tally = createMemo(() => runTaskTally(props.tasks.map((entry) => entry.status)))
  const resting = createMemo(() => {
    const run = restingRun(props.plans)
    return (run && [run]) || []
  })
  const recent = createMemo(() => recentStageLines([...props.live.records.values()], props.live.at))
  const restColor = () => {
    if (props.error !== "") {
      return theme.text.feedback.error.base
    }
    return theme.text.muted
  }
  return (
    <Show
      when={liveCount(props.plans) > 0}
      fallback={
        <box flexDirection="column">
          <text fg={restColor()}>{props.restText}</text>
          <PhaseBlocks
            phases={resting()}
            width={props.width}
            palette={props.palette}
            theme={theme}
          />
        </box>
      }
    >
      <RunHeader
        state={liveState(props.plans)}
        runs={liveCount(props.plans)}
        plans={props.plans.length}
        frame={props.frame}
        theme={theme}
      />
      <ReadFailures
        error={props.error}
        recordErrors={props.live.recordErrors}
        width={props.width}
        theme={theme}
      />
      <Show when={props.tasks.length > 0}>
        <ProgressRows tally={tally()} width={props.width} palette={props.palette} theme={theme} />
      </Show>
      <PhaseBlocks
        phases={props.live.phases}
        width={props.width}
        palette={props.palette}
        theme={theme}
      />
      <For each={RUN_TASK_GROUPS}>
        {(group) => (
          <TaskGroup
            group={group}
            tasks={props.tasks}
            width={props.width}
            frame={props.frame}
            palette={props.palette}
            theme={theme}
            onOpen={props.onOpen}
          />
        )}
      </For>
      <RecentBlock lines={recent()} width={props.width} theme={theme} />
    </Show>
  )
}

/** How many of `plans` have a run that may be live. */
function liveCount(plans: readonly DashboardPlan[]): number {
  return plans.filter((plan) => executionMayBeLive(plan.execution)).length
}

/**
 * The state the header names: `running` when a live run works its tasks, otherwise the state
 * of the first live run, such as a repair that holds its plan while no task is worked.
 */
function liveState(plans: readonly DashboardPlan[]): RunStateLabel {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  return (live.find((plan) => plan.execution === "running") ?? live[0])?.execution ?? "running"
}

export { RunSidebarView }
