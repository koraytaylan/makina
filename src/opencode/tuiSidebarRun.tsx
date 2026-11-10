/**
 * The Makina run sidebar for OpenCode: a `sidebar.content` slot that lists each live run's tasks
 * the way the second host's dashboard pane draws them — a colored mark per status, the current
 * stage in its own color beside a six-stage track, and a progress bar with the tally of every
 * status. The slot renders only while at least one run may be live, so at rest the host's sidebar
 * is untouched. The host's own sidebar toggle shows and hides it; the plugin adds no key of its
 * own, so no plain letter is stolen from the prompt editor.
 */

import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { type RGBA, TextAttributes } from "@opentui/core"
import {
  createComponent,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js"
import { checkoutRoot, loadDashboardPlans } from "../dashboard.ts"
import { executionMayBeLive } from "../dashboardRun.ts"
import type { DashboardPlan, DashboardTask } from "../dashboardTypes.ts"
import { ignoreRejection } from "../noop.ts"
import { formatDuration } from "../progress.ts"
import { formatTokenTotal } from "../tokenUsage.ts"
import {
  EMPTY_CELL,
  FILLED_CELL,
  progressBar,
  progressText,
  type SidebarPalette,
  sidebarTaskStatus,
  stageTrack,
  TALLY_ORDER,
  tallyOf,
  taskStyles,
} from "./taskStageDraw.ts"
import { invokingLocation } from "./tuiCommand.ts"

/** How often the sidebar polls the checkout's plans while it is open. */
const SIDEBAR_REFRESH_INTERVAL_MS = 2000

/** The spinner's frames; the poll advances it one frame per tick. */
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const

/** The host's own sidebar-toggle command, which the plugin's key dispatches. */
const SESSION_SIDEBAR_TOGGLE_COMMAND = "session.sidebar.toggle"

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
  }
}

/** The spinner frame of one refresh count; any integer, negative included, picks a frame. */
function spinnerFrame(frame: number): string {
  const index = ((Math.trunc(frame) % SPINNER.length) + SPINNER.length) % SPINNER.length
  return SPINNER[index]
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

/** One live run's row set: its tasks, marked and in the order the work has them. */
interface LiveRunView {
  readonly slug: string
  readonly tasks: readonly DashboardTask[]
  readonly tally: ReturnType<typeof tallyOf>
}

/** The live runs of `plans`, with each run's marked tasks, newest first. */
function liveRuns(plans: readonly DashboardPlan[]): LiveRunView[] {
  return plans
    .filter((plan) => executionMayBeLive(plan.execution))
    .map((plan) => ({
      slug: plan.slug,
      tasks: plan.tasks.filter((task) => task.gated !== true),
      tally: tallyOf(
        plan.tasks
          .filter((task) => task.gated !== true)
          .map((task) => ({ status: sidebarTaskStatus(task) })),
      ),
    }))
}

/** Register the run sidebar slot and its toggle key; returns both cleanups. */
export function registerRunSidebar(context: TuiContext): () => void {
  const unregisterSlot = context.ui.slot({
    append: "sidebar.content",
    render: ({ sessionID }) => createComponent(RunSidebar, { context, sessionID }),
  })
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "makina.sidebar.toggle",
        title: "Toggle the sidebar with the Makina run view",
        // No automatic binding: a bare letter in a global layer is swallowed
        // before the prompt editor sees it, so plain `b` would never be typed.
        // The host's own `session.sidebar.toggle` stays the way to show the sidebar.
        palette: true,
        run: () => context.keymap.dispatch(SESSION_SIDEBAR_TOGGLE_COMMAND),
      },
    ],
  }))
  return () => {
    unregisterSlot()
  }
}

/** The sidebar's content for one session: the live runs' task cards and bars, or nothing at rest. */
function RunSidebar(props: { context: TuiContext; sessionID: string }) {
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
  const runs = createMemo(() => liveRuns(plans()))
  return (
    <Show when={runs().length > 0 || error() !== ""}>
      <box flexDirection="column" width="100%" paddingX={1}>
        <Show
          when={runs().length > 0}
          fallback={<text fg={theme.text.feedback.error.base}>{`makina: ${error()}`}</text>}
        >
          <text fg={theme.text.muted}>Makina</text>
          <For each={runs()}>
            {(run) => <RunSection run={run} frame={frame()} palette={palette} theme={theme} />}
          </For>
        </Show>
      </box>
    </Show>
  )
}

/** One live run's section: its heading with the spinner, a bar and tally, then its task rows. */
function RunSection(props: {
  run: LiveRunView
  frame: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { palette, theme } = props
  const styles = taskStyles(palette)
  const { counter, percent } = progressText(props.run.tally)
  const barWidth = 24
  const segments = () =>
    progressBar(props.run.tally, barWidth, palette).map((segment) => {
      const cell = segment.empty ? EMPTY_CELL : FILLED_CELL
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
    TALLY_ORDER.filter((status) => (props.run.tally[status] ?? 0) > 0).map((status) => {
      const count =
        status === "running"
          ? (props.run.tally.running ?? 0) + (props.run.tally.review ?? 0)
          : (props.run.tally[status] ?? 0)
      return {
        color: styles[status].color,
        icon: styles[status].icon,
        label: styles[status].label,
        count,
      }
    })
  return (
    <box flexDirection="column" marginTop={1}>
      <text>
        <span {...spanProps(palette.accent)}>{`${spinnerFrame(props.frame)} `}</span>
        <span {...spanProps(theme.text.base, TextAttributes.BOLD)}>{props.run.slug}</span>
      </text>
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
      <For each={props.run.tasks}>
        {(task) => (
          <TaskRow
            task={task}
            frame={props.frame}
            palette={palette}
            theme={theme}
            styles={styles}
          />
        )}
      </For>
    </box>
  )
}

/** One task's row: its status mark and id, its stage in its color with the track, then its clocks. */
function TaskRow(props: {
  task: DashboardTask
  frame: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
  styles: ReturnType<typeof taskStyles>
}) {
  const { task, palette, theme, styles } = props
  const status = sidebarTaskStatus(task)
  const style = styles[status]
  const stage = task.stage
  const cells = () => stageTrack(stage, palette, theme.text.base)
  const metrics: string[] = []
  if (task.elapsedMs !== undefined) {
    metrics.push(formatDuration(task.elapsedMs))
  }
  if (task.tokens !== undefined) {
    metrics.push(formatTokenTotal(task.tokens))
  }
  return (
    <box flexDirection="column">
      <text fg={theme.text.base} truncate={true}>
        <span {...spanProps(style.color)}>{`${style.icon} `}</span>
        <span {...spanProps(theme.text.base, TextAttributes.BOLD)}>{task.id}</span>
        <span {...spanProps(theme.text.muted)}>{` ${task.title}`}</span>
      </text>
      <box flexDirection="row" justifyContent="space-between">
        <text>
          {stage !== undefined && stage !== "" && (
            <span {...spanProps(palette.accent, TextAttributes.BOLD)}>{`${stage} `}</span>
          )}
          <span {...spanProps(theme.text.muted)}>
            <For each={cells()}>
              {(cell) => (
                <span
                  {...spanProps(cell.color, cell.dim ? TextAttributes.DIM : TextAttributes.NONE)}
                >
                  {`${cell.text} `}
                </span>
              )}
            </For>
          </span>
        </text>
        <text fg={theme.text.muted}>{metrics.join(" · ")}</text>
      </box>
    </box>
  )
}
