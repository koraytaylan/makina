/**
 * The Makina run sidebar's drawing for OpenCode: the live runs' tasks drawn the way
 * the second host's dashboard pane draws them — a header with the run state, a progress
 * bar with the counter, the percentage and the tally of every status, then the tasks in
 * three groups: a card for the work under way, a dim row for what waits and a row for
 * what is done. The vocabulary and the arithmetic come from the shared run view
 * (`../runTaskView.ts`), so a task reads the same as in the second host's pane.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { type RGBA, TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { countOf } from "../countText.ts"
import { checkoutRoot, loadDashboardPlans } from "../dashboard.ts"
import { executionMayBeLive } from "../dashboardRun.ts"
import type { DashboardPlan, DashboardTask } from "../dashboardTypes.ts"
import { ignoreRejection } from "../noop.ts"
import { formatDuration } from "../progress.ts"
import {
  RUN_TASK_BAR_EMPTY_CELL,
  RUN_TASK_BAR_FILLED_CELL,
  RUN_TASK_GROUPS,
  RUN_TASK_TALLY_ORDER,
  type RunTaskStatus,
  runTaskProgressText,
  runTaskSpinnerFrame,
  runTaskTally,
  runTaskTallyCount,
} from "../runTaskView.ts"
import { formatTokenTotal } from "../tokenUsage.ts"
import {
  progressBar,
  type SidebarPalette,
  sidebarTaskStatus,
  stageColor,
  stageTrack,
  taskStyles,
} from "./taskStageDraw.ts"
import { invokingLocation } from "./tuiCommand.ts"

/** How often the sidebar polls the checkout's plans while it is open. */
const SIDEBAR_REFRESH_INTERVAL_MS = 2000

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

/**
 * The props of one styled run of text inside a `<text>`: OpenTUI's text nodes, which take
 * their color and attributes directly. The props are spread onto the `<span>`, because the
 * host's `SpanProps` type names neither.
 */
function spanProps(
  fg: RGBA | string,
  attributes?: number,
): { fg: RGBA | string; attributes?: number } {
  return attributes === undefined ? { fg } : { fg, attributes }
}

/** One live run's task, with the plan it belongs to. */
interface LiveTask {
  readonly task: DashboardTask
  readonly plan: string
  readonly status: RunTaskStatus
}

/** The live runs of `plans`, with each run's marked tasks. */
function liveRuns(plans: readonly DashboardPlan[]): LiveTask[] {
  return plans
    .filter((plan) => executionMayBeLive(plan.execution))
    .flatMap((plan) =>
      plan.tasks
        .filter((task) => task.gated !== true)
        .map((task) => ({ task, plan: plan.slug, status: sidebarTaskStatus(task) })),
    )
}

/** The sidebar's content for one session: the live runs' task cards and bars, or nothing at rest. */
export function RunSidebarView(props: { context: TuiContext; sessionID: string }) {
  const { context } = props
  const [plans, setPlans] = createSignal<DashboardPlan[]>([])
  const [frame, setFrame] = createSignal(0)
  const [error, setError] = createSignal("")
  const palette = sidebarPalette(context)
  const theme = context.theme
  const location = () =>
    context.data.session.get(props.sessionID)?.location.directory ??
    invokingLocation(context).directory
  const load = async () => {
    try {
      const root = await checkoutRoot(location())
      setPlans(await loadDashboardPlans(root))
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
  const tasks = createMemo(() => liveRuns(plans()))
  const tally = createMemo(() => runTaskTally(tasks().map((entry) => entry.status)))
  return (
    <Show when={tasks().length > 0 || error() !== ""}>
      <box flexDirection="column" width="100%" paddingX={1}>
        <Show
          when={tasks().length > 0}
          fallback={<text fg={theme.text.feedback.error.base}>{`makina: ${error()}`}</text>}
        >
          <RunHeader
            runs={liveCount(plans())}
            plans={plans().length}
            frame={frame()}
            theme={theme}
          />
          <ProgressRows tally={tally()} palette={palette} theme={theme} />
          <For each={RUN_TASK_GROUPS}>
            {(group) => (
              <TaskGroup
                group={group}
                tasks={tasks()}
                frame={frame()}
                palette={palette}
                theme={theme}
              />
            )}
          </For>
        </Show>
      </box>
    </Show>
  )
}

/** How many of `plans` have a run that may be live. */
function liveCount(plans: readonly DashboardPlan[]): number {
  return plans.filter((plan) => executionMayBeLive(plan.execution)).length
}

/** The header: the panel's name and the run state, then the line naming the runs and plans. */
function RunHeader(props: {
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
          {"⬢ Makina"}
        </text>
        <text fg={theme.hue.accent[400]} attributes={TextAttributes.BOLD}>
          {`${runTaskSpinnerFrame(props.frame)} running`}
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
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { palette, theme } = props
  const styles = taskStyles(palette)
  const { counter, percent } = runTaskProgressText(props.tally)
  const barWidth = 24
  const segments = () =>
    progressBar(props.tally, barWidth, palette).map((segment) => {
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
        <text fg={theme.text.base} attributes={TextAttributes.BOLD}>{` ${counter}`}</text>
        <text fg={theme.text.muted}>{` ${percent}`}</text>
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

/** One group of tasks: its heading with the count, then its rows in the group's own shape. */
function TaskGroup(props: {
  group: (typeof RUN_TASK_GROUPS)[number]
  tasks: readonly LiveTask[]
  frame: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const rows = () => props.tasks.filter((entry) => props.group.statuses.includes(entry.status))
  return (
    <Show when={rows().length > 0}>
      <box flexDirection="column" marginTop={1}>
        <text attributes={TextAttributes.BOLD}>
          {`${props.group.title} `}
          <span {...spanProps(props.theme.text.muted, TextAttributes.DIM)}>
            {String(rows().length)}
          </span>
        </text>
        <For each={rows()}>
          {(entry) =>
            props.group.row === "card" ? (
              <TaskCard
                entry={entry}
                frame={props.frame}
                palette={props.palette}
                theme={props.theme}
              />
            ) : props.group.row === "waiting" ? (
              <WaitingRow entry={entry} palette={props.palette} theme={props.theme} />
            ) : (
              <FinishedRow entry={entry} palette={props.palette} theme={props.theme} />
            )
          }
        </For>
      </box>
    </Show>
  )
}

/** A running task's card: its spinner, id and title, its stage, then its track and totals. */
function TaskCard(props: {
  entry: LiveTask
  frame: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { entry, palette, theme } = props
  const stage = entry.task.stage ?? ""
  const color = stageColor(stage, palette)
  const styles = taskStyles(palette)
  const status = styles[entry.status]
  const cells = () => stageTrack(stage, palette)
  const totals = [
    entry.task.elapsedMs === undefined ? undefined : formatDuration(entry.task.elapsedMs),
    entry.task.tokens === undefined ? undefined : formatTokenTotal(entry.task.tokens),
  ].filter((part): part is string => part !== undefined)
  return (
    <box
      flexDirection="column"
      marginTop={1}
      paddingLeft={1}
      border={true}
      borderStyle="rounded"
      borderColor={color}
    >
      <text truncate={true}>
        <span {...spanProps(status.color)}>{`${runTaskSpinnerFrame(props.frame)} `}</span>
        <span {...spanProps(theme.text.base, TextAttributes.BOLD)}>{entry.task.id}</span>
        <span {...spanProps(theme.text.base)}>{` ${entry.task.title}`}</span>
      </text>
      <box flexDirection="row" justifyContent="space-between">
        <text truncate={true}>
          <span {...spanProps(color, TextAttributes.BOLD)}>{stage}</span>
          <span {...spanProps(theme.text.muted)}>{` · ${entry.plan}`}</span>
        </text>
        <text fg={theme.text.muted}>
          {entry.task.elapsedMs === undefined ? "" : formatDuration(entry.task.elapsedMs)}
        </text>
      </box>
      <box flexDirection="row" justifyContent="space-between">
        <text>
          <For each={cells()}>
            {(cell) => (
              <span {...spanProps(cell.color, cell.dim ? TextAttributes.DIM : TextAttributes.NONE)}>
                {`${cell.text} `}
              </span>
            )}
          </For>
        </text>
        <text fg={theme.text.muted}>{totals.length === 0 ? "" : `Σ ${totals.join(" · ")}`}</text>
      </box>
    </box>
  )
}

/** A waiting task's dim row. */
function WaitingRow(props: {
  entry: LiveTask
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { entry } = props
  const styles = taskStyles(props.palette)
  return (
    <text fg={props.theme.text.muted} attributes={TextAttributes.DIM} truncate={true}>
      {`${styles[entry.status].icon} ${entry.task.id} ${entry.task.title}`}
    </text>
  )
}

/** A finished task's row: its icon, id and title, then its run time and spend. */
function FinishedRow(props: {
  entry: LiveTask
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { entry, theme } = props
  const styles = taskStyles(props.palette)
  const status = styles[entry.status]
  const detail = [
    entry.task.elapsedMs === undefined ? undefined : formatDuration(entry.task.elapsedMs),
    entry.task.tokens === undefined ? undefined : formatTokenTotal(entry.task.tokens),
  ].filter((part): part is string => part !== undefined)
  return (
    <box flexDirection="row" justifyContent="space-between">
      <text truncate={true}>
        <span {...spanProps(status.color)}>{`${status.icon} `}</span>
        <span {...spanProps(theme.text.base, TextAttributes.BOLD)}>{entry.task.id}</span>
        <span {...spanProps(theme.text.base)}>{` ${entry.task.title}`}</span>
      </text>
      <text fg={theme.text.muted}>{detail.join(" · ")}</text>
    </box>
  )
}
