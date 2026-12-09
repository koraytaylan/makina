/**
 * The head of the OpenCode run view's run tab: the panel's name and the live runs' state, the
 * line naming the runs and plans, then the progress bar with its counter and percentage and the
 * tally of every status, drawn from the shared run view (`@makina/core/runTaskView.ts`).
 */

import { countOf } from "@makina/core/countText.ts"
import type { RunStateLabel } from "@makina/core/dashboardTypes.ts"
import {
  RUN_TASK_BAR_EMPTY_CELL,
  RUN_TASK_BAR_FILLED_CELL,
  RUN_TASK_TALLY_ORDER,
  runTaskProgressText,
  runTaskSpinnerFrame,
  type runTaskTally,
  runTaskTallyCount,
} from "@makina/core/runTaskView.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { TextAttributes } from "@opentui/core"
import { For } from "solid-js"
import { progressBarWidth } from "./runViewLayout.ts"
import { progressBar, type SidebarPalette, spanProps, taskStyles } from "./taskStageDraw.ts"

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

export { ProgressRows, RunHeader }
