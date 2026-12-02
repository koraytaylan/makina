/**
 * The Makina run panel's drawing for OpenCode: the live runs' tasks drawn the way
 * the second host's dashboard pane draws them — a header with the run state, a progress
 * bar with the counter, the percentage and the tally of every status, what the host is
 * doing for a run that works no task (its final plan gates, an automatic repair), then the
 * tasks in three groups: a card for the work under way, a dim row for what waits and a row for
 * what is done. The vocabulary and the arithmetic come from the shared run view
 * (`../runTaskView.ts`), so a task reads the same as in the second host's pane.
 */

import { countOf } from "@makina/core/countText.ts"
import { executionMayBeLive } from "@makina/core/dashboardRun.ts"
import type { DashboardPlan, RunStateLabel } from "@makina/core/dashboardTypes.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { restingRun } from "@makina/core/runPhase.ts"
import {
  RUN_TASK_BAR_EMPTY_CELL,
  RUN_TASK_BAR_FILLED_CELL,
  RUN_TASK_GROUPS,
  RUN_TASK_TALLY_ORDER,
  runTaskProgressText,
  runTaskSpinnerFrame,
  runTaskTally,
  runTaskTallyCount,
} from "@makina/core/runTaskView.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { TextAttributes } from "@opentui/core"
import { createMemo, createSignal, For, Show } from "solid-js"
import { recentStageLines } from "./runStageNotes.ts"
import { progressBarWidth, RUN_VIEW_PADDING, runViewContentWidth } from "./runViewLayout.ts"
import {
  type LiveTask,
  progressBar,
  type SidebarPalette,
  spanProps,
  taskStyles,
} from "./taskStageDraw.ts"
import { type DetailTabs, useDetailTabs } from "./tuiDetailTabs.ts"
import {
  detailEntry,
  type LiveRecords,
  liveRuns,
  OVERVIEW_TAB,
  taskDetailKey,
  useLivePlans,
} from "./tuiSidebarLive.ts"
import { PhaseBlocks, RecentBlock } from "./tuiSidebarPhase.tsx"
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

/** The text the view shows at rest or for a failed read: the error, else the rest message. */
function restTextOf(error: string, restMessage: string | undefined): string {
  if (error !== "") {
    return `makina: ${error}`
  }
  return restMessage ?? ""
}

/**
 * The run view for one session: the live runs' task cards and bars, or nothing at rest unless
 * `restMessage` is given, and a tab per task whose detail is open beside the run tab. It measures
 * its own width and fits its parts to it, so it reads the same in a narrow panel as in a wide one.
 */
function RunSidebarView(props: { context: TuiContext; sessionID: string; restMessage?: string }) {
  const { context } = props
  const detail = useDetailTabs()
  const { plans, live, frame, error, reload } = useLivePlans(context, props.sessionID, detail.refs)
  const [measured, setMeasured] = createSignal(0)
  const width = createMemo(() => runViewContentWidth(measured()))
  const palette = sidebarPalette(context)
  const tasks = createMemo(() => liveRuns(plans(), live()))
  const openDetail = (entry: LiveTask) => {
    detail.open({ plan: entry.plan, task: entry.task.id })
    ignoreRejection(reload())
  }
  return (
    <Show
      when={
        tasks().length > 0 ||
        restTextOf(error(), props.restMessage) !== "" ||
        detail.refs().length > 0
      }
    >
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
          restText={restTextOf(error(), props.restMessage)}
          restFailed={error() !== ""}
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
  restFailed: boolean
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
          restFailed={props.restFailed}
          width={props.width}
          palette={props.palette}
          theme={props.theme}
          onOpen={props.onOpen}
        />
      </Show>
    </>
  )
}

/** The run tab: the live runs' header, bar, phases and task groups, or the rest text when no task is live. */
function RunOverview(props: {
  tasks: readonly LiveTask[]
  plans: readonly DashboardPlan[]
  live: LiveRecords
  frame: number
  restText: string
  restFailed: boolean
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
    if (props.restFailed) {
      return theme.text.feedback.error.base
    }
    return theme.text.muted
  }
  return (
    <Show
      when={props.tasks.length > 0}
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
      <ProgressRows tally={tally()} width={props.width} palette={props.palette} theme={theme} />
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

/** The header: the panel's name and the run state, then the line naming the runs and plans. */
function RunHeader(props: {
  state: RunStateLabel
  runs: number
  plans: number
  frame: number
  theme: TuiContext["theme"]
}) {
  const { theme } = props
  return (
    <box flexDirection="column">
      <box flexDirection="row" justifyContent="space-between">
        <text fg={theme.hue.accent[400]} attributes={TextAttributes.BOLD}>
          ⬢ Makina
        </text>
        <text fg={theme.hue.accent[400]} attributes={TextAttributes.BOLD}>
          {`${runTaskSpinnerFrame(props.frame)} ${props.state}`}
        </text>
      </box>
      <text fg={theme.text.muted}>
        {`${countOf(props.runs, "run")} live; ${countOf(props.plans, "plan")}.`}
      </text>
    </box>
  )
}

/** The progress bar with its counter and percentage, then the tally of every status. */
function ProgressRows(props: {
  tally: ReturnType<typeof runTaskTally>
  width: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { palette, theme } = props
  const styles = taskStyles(palette)
  const progress = () => runTaskProgressText(props.tally)
  const barWidth = () =>
    progressBarWidth(props.width, ` ${progress().counter} ${progress().percent}`)
  const segments = () =>
    progressBar(props.tally, barWidth(), palette).map((segment) => {
      const cell = segment.empty ? RUN_TASK_BAR_EMPTY_CELL : RUN_TASK_BAR_FILLED_CELL
      return (
        <text
          fg={segment.color}
          attributes={segment.empty ? TextAttributes.DIM : TextAttributes.NONE}
        >
          {cell.repeat(segment.cells)}
        </text>
      )
    })
  const tallyRows = () =>
    RUN_TASK_TALLY_ORDER.filter((status) => runTaskTallyCount(props.tally, status) > 0).map(
      (status) => ({
        color: styles[status].color,
        icon: styles[status].icon,
        label: styles[status].label,
        count: runTaskTallyCount(props.tally, status),
      }),
    )
  return (
    <box flexDirection="column" marginTop={1}>
      <box flexDirection="row">
        {segments()}
        <text
          fg={theme.text.base}
          attributes={TextAttributes.BOLD}
        >{` ${progress().counter}`}</text>
        <text fg={theme.text.muted}>{` ${progress().percent}`}</text>
      </box>
      <box flexDirection="row" flexWrap="wrap" columnGap={2}>
        <For each={tallyRows()}>
          {(row) => (
            <text fg={row.color}>
              {`${row.icon} ${row.count} `}
              <span {...spanProps(theme.text.muted)}>{row.label}</span>
            </text>
          )}
        </For>
      </box>
    </box>
  )
}

export { RunSidebarView }
