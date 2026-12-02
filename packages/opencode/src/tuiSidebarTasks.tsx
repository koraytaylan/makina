/**
 * The task parts of the OpenCode run view: the three groups of a run's tasks, a card for
 * the work under way, a dim row for what waits and a row for what is done. Each part is
 * given the view's content width and fits itself to it, so a card keeps its stage, track
 * and totals on one line when the width allows and stacks them when it does not.
 */

import type { DashboardTask } from "@makina/core/dashboardTypes.ts"
import { displayWidth, truncateLabel } from "@makina/core/dashboardWaveLabels.ts"
import { formatDuration } from "@makina/core/progress.ts"
import { type RunTaskGroup, runTaskSpinnerFrame } from "@makina/core/runTaskView.ts"
import { shownTaskLog, TASK_LOG_GLYPHS } from "@makina/core/taskLog.ts"
import { formatTokenTotal } from "@makina/core/tokenUsage.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { type RGBA, TextAttributes } from "@opentui/core"
import { For, Match, Show, Switch } from "solid-js"
import { CARD_CHROME, cardShape, rowDetail } from "./runViewLayout.ts"
import {
  cellAttributes,
  type LiveTask,
  logLineColor,
  logTextColor,
  type SidebarPalette,
  spanProps,
  stageColor,
  stageTrack,
  type TrackCell,
  taskStyles,
} from "./taskStageDraw.ts"
import { leftClickProps } from "./tuiPress.ts"

/** A task's run time, or the empty string before it has one. */
function elapsedText(task: DashboardTask): string {
  if (task.elapsedMs === undefined) {
    return ""
  }
  return formatDuration(task.elapsedMs)
}

/** A task's run time and token spend, the parts of its detail that are known. */
function taskTotals(task: DashboardTask): string[] {
  const parts: string[] = []
  if (task.elapsedMs !== undefined) {
    parts.push(formatDuration(task.elapsedMs))
  }
  if (task.tokens !== undefined) {
    parts.push(formatTokenTotal(task.tokens))
  }
  return parts
}

/** A task's run time and token spend after `Σ`, or the empty string when it has neither. */
function totalsText(task: DashboardTask): string {
  const parts = taskTotals(task)
  if (parts.length === 0) {
    return ""
  }
  return `Σ ${parts.join(" · ")}`
}

/**
 * `task`'s title cut with a tail ellipsis to what is left of `width` columns after `lead`
 * (the text before it) and `detail` (the text kept at the right), so a row never wraps.
 */
function titleFor(task: DashboardTask, width: number, lead: string, detail: string): string {
  const reserved = displayWidth(`${lead}${task.id} `) + displayWidth(detail)
  return truncateLabel(task.title, width - reserved - Math.min(1, displayWidth(detail)))
}

/** A stage track's cells in their colors, one space between them. */
function Track(props: { cells: readonly TrackCell[] }) {
  return (
    <text>
      <For each={props.cells}>
        {(cell, index) => (
          <span {...spanProps(cell.color, cellAttributes(cell))}>
            <Show when={index() > 0}> </Show>
            {cell.text}
          </span>
        )}
      </For>
    </text>
  )
}

/**
 * A card's stage and plan. The card builds one wherever its shape puts it rather than
 * moving one node between shapes, which the host's renderer cannot re-parent.
 */
function StageLine(props: {
  stage: string
  plan: string
  color: RGBA | string
  theme: TuiContext["theme"]
}) {
  return (
    <text truncate={true} wrapMode="none" flexShrink={1}>
      <span {...spanProps(props.color, TextAttributes.BOLD)}>{props.stage}</span>
      <span {...spanProps(props.theme.text.muted)}>{` · ${props.plan}`}</span>
    </text>
  )
}

/** A card's totals; empty when the task has neither a run time nor a spend. */
function TotalsLine(props: { text: string; theme: TuiContext["theme"] }) {
  return <text fg={props.theme.text.muted}>{props.text}</text>
}

/**
 * A running task's card: its spinner, id and title with its run time, its stage, then its
 * track and totals. The parts share a line when the card is wide enough and stack when not.
 */
function TaskCard(props: {
  entry: LiveTask
  width: number
  frame: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { entry, palette, theme } = props
  const stage = entry.task.stage ?? ""
  const color = stageColor(stage, palette)
  const status = taskStyles(palette)[entry.status]
  const cells = stageTrack(stage, palette)
  const totals = totalsText(entry.task)
  const elapsed = elapsedText(entry.task)
  const title = () =>
    titleFor(entry.task, props.width - CARD_CHROME, `${runTaskSpinnerFrame(props.frame)} `, elapsed)
  const shape = () =>
    cardShape(props.width - CARD_CHROME, {
      stage: `${stage} · ${entry.plan}`,
      track: cells.map((cell) => cell.text).join(" "),
      totals,
    })
  return (
    <box
      flexDirection="column"
      marginTop={1}
      paddingX={1}
      border={true}
      borderStyle="rounded"
      borderColor={color}
    >
      <box flexDirection="row" justifyContent="space-between" columnGap={1}>
        <text wrapMode="none" flexShrink={1}>
          <span {...spanProps(status.color)}>{`${runTaskSpinnerFrame(props.frame)} `}</span>
          <span {...spanProps(theme.text.base, TextAttributes.BOLD)}>{entry.task.id}</span>
          <span {...spanProps(theme.text.base)}>{` ${title()}`}</span>
        </text>
        <text fg={theme.text.muted} flexShrink={0}>
          {elapsed}
        </text>
      </box>
      <Show when={entry.detail !== ""}>
        <text fg={theme.text.muted} wrapMode="none">
          {truncateLabel(entry.detail, props.width - CARD_CHROME)}
        </text>
      </Show>
      <For each={shownTaskLog(entry.log)}>
        {(line) => (
          <text wrapMode="none" truncate={true}>
            <span {...spanProps(logLineColor(line.kind, palette))}>
              {`${TASK_LOG_GLYPHS[line.kind]} `}
            </span>
            <span {...spanProps(logTextColor(line.kind, palette))}>
              {truncateLabel(
                line.text,
                props.width - CARD_CHROME - displayWidth(TASK_LOG_GLYPHS[line.kind]) - 1,
              )}
            </span>
          </text>
        )}
      </For>
      <Switch>
        <Match when={shape() === "inline"}>
          <box flexDirection="row" justifyContent="space-between" columnGap={2}>
            <StageLine stage={stage} plan={entry.plan} color={color} theme={theme} />
            <box flexDirection="row" columnGap={2} flexShrink={0}>
              <Track cells={cells} />
              <TotalsLine text={totals} theme={theme} />
            </box>
          </box>
        </Match>
        <Match when={shape() === "stacked"}>
          <StageLine stage={stage} plan={entry.plan} color={color} theme={theme} />
          <box flexDirection="row" justifyContent="space-between" columnGap={2}>
            <Track cells={cells} />
            <TotalsLine text={totals} theme={theme} />
          </box>
        </Match>
        <Match when={shape() === "tall"}>
          <StageLine stage={stage} plan={entry.plan} color={color} theme={theme} />
          <Track cells={cells} />
          <TotalsLine text={totals} theme={theme} />
        </Match>
      </Switch>
    </box>
  )
}

/** A waiting task's dim row. */
function WaitingRow(props: {
  entry: LiveTask
  width: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { entry } = props
  const { icon } = taskStyles(props.palette)[entry.status]
  return (
    <text fg={props.theme.text.muted} attributes={TextAttributes.DIM} wrapMode="none">
      {`${icon} ${entry.task.id} ${titleFor(entry.task, props.width, `${icon} `, "")}`}
    </text>
  )
}

/** The indent of a failed task's cause under its row. */
const CAUSE_INDENT = "  "

/**
 * A finished task's row: its icon, id and title, then its run time and spend at right. The
 * detail gives up its spend and then its run time before the title is squeezed. A failed
 * task's cause sits dim under its row, cut to the width.
 */
function FinishedRow(props: {
  entry: LiveTask
  width: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
}) {
  const { entry, theme } = props
  const status = taskStyles(props.palette)[entry.status]
  const parts = taskTotals(entry.task)
  const detail = () =>
    rowDetail(props.width, `${status.icon} ${entry.task.id}`, [
      parts.join(" · "),
      parts.slice(0, 1).join(" · "),
    ])
  const cause = () => truncateLabel(entry.cause ?? "", props.width - CAUSE_INDENT.length)
  return (
    <box flexDirection="column">
      <box flexDirection="row" justifyContent="space-between" columnGap={1}>
        <text wrapMode="none" flexShrink={1}>
          <span {...spanProps(status.color)}>{`${status.icon} `}</span>
          <span {...spanProps(theme.text.base, TextAttributes.BOLD)}>{entry.task.id}</span>
          <span {...spanProps(theme.text.base)}>
            {` ${titleFor(entry.task, props.width, `${status.icon} `, detail())}`}
          </span>
        </text>
        <text fg={theme.text.muted} flexShrink={0}>
          {detail()}
        </text>
      </box>
      <Show when={entry.cause !== undefined}>
        <text fg={theme.text.muted} attributes={TextAttributes.DIM} wrapMode="none">
          {`${CAUSE_INDENT}${cause()}`}
        </text>
      </Show>
    </box>
  )
}

/** One group of tasks: its heading with the count, then its rows in the group's own shape. */
function TaskGroup(props: {
  group: RunTaskGroup
  tasks: readonly LiveTask[]
  width: number
  frame: number
  palette: SidebarPalette
  theme: TuiContext["theme"]
  /** Opens the detail tab of a task whose row is pressed. */
  onOpen: (entry: LiveTask) => void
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
          {(entry) => (
            <box {...leftClickProps(() => props.onOpen(entry))}>
              <Switch>
                <Match when={props.group.row === "card"}>
                  <TaskCard
                    entry={entry}
                    width={props.width}
                    frame={props.frame}
                    palette={props.palette}
                    theme={props.theme}
                  />
                </Match>
                <Match when={props.group.row === "waiting"}>
                  <WaitingRow
                    entry={entry}
                    width={props.width}
                    palette={props.palette}
                    theme={props.theme}
                  />
                </Match>
                <Match when={props.group.row === "finished"}>
                  <FinishedRow
                    entry={entry}
                    width={props.width}
                    palette={props.palette}
                    theme={props.theme}
                  />
                </Match>
              </Switch>
            </box>
          )}
        </For>
      </box>
    </Show>
  )
}

export { TaskGroup }
