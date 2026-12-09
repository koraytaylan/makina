/**
 * The footer's line for work that is not a run: the Now view's band, with the task bar and counter
 * when its block has tasks. A left press toggles the run panel, as the run's progress bar does.
 */

import type { NowBand } from "@makina/core/nowViewTypes.ts"
import { RUN_TASK_BAR_EMPTY_CELL, RUN_TASK_BAR_FILLED_CELL } from "@makina/core/runTaskView.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { TextAttributes } from "@opentui/core"
import { For, Show } from "solid-js"
import { bandHead, bandTail } from "./nowDrawBand.ts"
import { progressBar } from "./taskStageDraw.ts"
import { Pieces } from "./tuiNowLine.tsx"
import { sidebarPalette } from "./tuiPalette.ts"
import { leftClickProps } from "./tuiPress.ts"

/** The columns of the band's task bar. */
const BAND_BAR_WIDTH = 10

/** The band as one line: subject and step, the bar, then the counter and the view's text. */
function WorkBand(props: { band: NowBand; context: TuiContext; onTogglePanel: () => void }) {
  const palette = () => sidebarPalette(props.context)
  return (
    <box flexDirection="row" paddingX={1} {...leftClickProps(props.onTogglePanel)}>
      <text wrapMode="none">
        <Pieces pieces={bandHead(props.band)} palette={palette()} />
      </text>
      <Show when={props.band.progress}>
        {(progress) => (
          <For each={progressBar(progress().tally, BAND_BAR_WIDTH, palette())}>
            {(segment) => {
              let cell = RUN_TASK_BAR_FILLED_CELL
              let attributes: number = TextAttributes.NONE
              if (segment.empty) {
                cell = RUN_TASK_BAR_EMPTY_CELL
                attributes = TextAttributes.DIM
              }
              return (
                <text fg={segment.color} attributes={attributes} wrapMode="none">
                  {cell.repeat(segment.cells)}
                </text>
              )
            }}
          </For>
        )}
      </Show>
      <text wrapMode="none">
        <Pieces pieces={bandTail(props.band)} palette={palette()} />
      </text>
    </box>
  )
}

export { WorkBand }
