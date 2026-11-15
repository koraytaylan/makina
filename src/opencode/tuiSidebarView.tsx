/**
 * The Makina run panel's drawing for OpenCode: the live runs' tasks drawn the way
 * the second host's dashboard pane draws them — a header with the run state, a progress
 * bar with the counter, the percentage and the tally of every status, what the host is
 * doing for a run that works no task (its final plan gates, an automatic repair), then the
 * tasks in three groups: a card for the work under way, a dim row for what waits and a row for
 * what is done. The vocabulary and the arithmetic come from the shared run view
 * (`../runTaskView.ts`), so a task reads the same as in the second host's pane.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { countOf } from "../countText.ts"
import { checkoutRoot, loadDashboardPlans } from "../dashboard.ts"
import { executionMayBeLive } from "../dashboardRun.ts"
import type { DashboardPlan, RunStateLabel } from "../dashboardTypes.ts"
import { ignoreRejection } from "../noop.ts"
import { type FactoryActivity, readFactoryActivity } from "../progress.ts"
import {
  RUN_TASK_BAR_EMPTY_CELL,
  RUN_TASK_BAR_FILLED_CELL,
  RUN_TASK_GROUPS,
  RUN_TASK_TALLY_ORDER,
  runTaskProgressText,
  runTaskSpinnerFrame,
  runTaskTally,
  runTaskTallyCount,
} from "../runTaskView.ts"
import { type RunPhase, restingRun, runPhase } from "./runPhase.ts"
import { progressBarWidth, RUN_VIEW_PADDING, runViewContentWidth } from "./runViewLayout.ts"
import {
  type LiveTask,
  progressBar,
  type SidebarPalette,
  sidebarTaskStatus,
  spanProps,
  taskStyles,
} from "./taskStageDraw.ts"
import { invokingLocation } from "./tuiCommand.ts"
import { PhaseBlocks } from "./tuiSidebarPhase.tsx"
import { TaskGroup } from "./tuiSidebarTasks.tsx"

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

/** The live runs of `plans`, with each run's marked tasks. */
function liveRuns(plans: readonly DashboardPlan[]): LiveTask[] {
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
        })),
    )
}

/** The host phases of the live runs among `plans`, read with each run's activity record. */
async function livePhases(root: string, plans: readonly DashboardPlan[]): Promise<RunPhase[]> {
  const live = plans.filter((plan) => executionMayBeLive(plan.execution))
  const activities = await Promise.all(
    live.map((plan): Promise<FactoryActivity | undefined> => readFactoryActivity(root, plan.slug)),
  )
  const now = Date.now()
  return live.flatMap((plan, index) => {
    const phase = runPhase(plan, activities[index], now)
    return (phase && [phase]) || []
  })
}

/**
 * The plans of the session's checkout, their live runs' host phases, the refresh count and
 * the last load error, polled while mounted.
 */
function useLivePlans(context: TuiContext, sessionId: string) {
  const [plans, setPlans] = createSignal<DashboardPlan[]>([])
  const [phases, setPhases] = createSignal<RunPhase[]>([])
  const [frame, setFrame] = createSignal(0)
  const [error, setError] = createSignal("")
  const location = () =>
    context.data.session.get(sessionId)?.location.directory ?? invokingLocation(context).directory
  const load = async () => {
    try {
      const root = await checkoutRoot(location())
      const loaded = await loadDashboardPlans(root)
      const loadedPhases = await livePhases(root, loaded)
      setPlans(loaded)
      setPhases(loadedPhases)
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
  return { plans, phases, frame, error }
}

/**
 * The run view for one session: the live runs' task cards and bars, or nothing at rest
 * unless `restMessage` is given. It measures its own width and fits its parts to it, so it
 * reads the same in a narrow panel as in a wide one.
 */
export function RunSidebarView(props: {
  context: TuiContext
  sessionID: string
  restMessage?: string
}) {
  const { context } = props
  const { plans, phases, frame, error } = useLivePlans(context, props.sessionID)
  const [measured, setMeasured] = createSignal(0)
  const width = createMemo(() => runViewContentWidth(measured()))
  const palette = sidebarPalette(context)
  const theme = context.theme
  const tasks = createMemo(() => liveRuns(plans()))
  const tally = createMemo(() => runTaskTally(tasks().map((entry) => entry.status)))
  const resting = createMemo(() => {
    const run = restingRun(plans())
    return (run && [run]) || []
  })
  const restText = () => {
    if (error() !== "") {
      return `makina: ${error()}`
    }
    return props.restMessage ?? ""
  }
  const restColor = () => {
    if (error() !== "") {
      return theme.text.feedback.error.base
    }
    return theme.text.muted
  }
  return (
    <Show when={tasks().length > 0 || restText() !== ""}>
      <box
        flexDirection="column"
        width="100%"
        paddingX={RUN_VIEW_PADDING}
        onSizeChange={function () {
          setMeasured(this.width)
        }}
      >
        <Show
          when={tasks().length > 0}
          fallback={
            <box flexDirection="column">
              <text fg={restColor()}>{restText()}</text>
              <PhaseBlocks phases={resting()} width={width()} palette={palette} theme={theme} />
            </box>
          }
        >
          <RunHeader
            state={liveState(plans())}
            runs={liveCount(plans())}
            plans={plans().length}
            frame={frame()}
            theme={theme}
          />
          <ProgressRows tally={tally()} width={width()} palette={palette} theme={theme} />
          <PhaseBlocks phases={phases()} width={width()} palette={palette} theme={theme} />
          <For each={RUN_TASK_GROUPS}>
            {(group) => (
              <TaskGroup
                group={group}
                tasks={tasks()}
                width={width()}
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
          {"⬢ Makina"}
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
