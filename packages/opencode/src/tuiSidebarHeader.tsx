/**
 * The head of the OpenCode run panel and of each block under it: the panel's name with the view's
 * state word, and for a block its subject, its rail with the current step lit, its sentence and, once
 * its plan has tasks, the progress bar with its counter and tokens. Every word is the Now view's own.
 */

import type { NowBlock, NowView } from "@makina/core/nowViewTypes.ts"
import { RUN_TASK_BAR_EMPTY_CELL, RUN_TASK_BAR_FILLED_CELL } from "@makina/core/runTaskView.ts"
import { TextAttributes } from "@opentui/core"
import { For, Show } from "solid-js"
import {
  headerLine,
  type ProgressDraw,
  progressDraw,
  railLines,
  sentenceLine,
  subjectLine,
} from "./nowDrawBlock.ts"
import type { Drawing } from "./nowDrawText.ts"
import { progressBar, type SidebarPalette } from "./taskStageDraw.ts"
import { LineView, Pieces } from "./tuiNowLine.tsx"

/** What the parts of the head are given. */
interface HeadProps {
  readonly drawing: Drawing
  readonly palette: SidebarPalette
}

/** The header: the panel's name at left and the view's state word, in its tone, at right. */
function NowHeader(props: HeadProps & { view: NowView }) {
  return <LineView line={headerLine(props.view, props.drawing)} palette={props.palette} />
}

/** The progress bar filling the width its counter leaves, with the counter and tokens at its right. */
function ProgressRow(props: HeadProps & { progress: ProgressDraw }) {
  const segments = () => progressBar(props.progress.tally, props.progress.barWidth, props.palette)
  return (
    <box flexDirection="row" justifyContent="space-between" columnGap={1}>
      <box flexDirection="row">
        <For each={segments()}>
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
      </box>
      <text wrapMode="none" flexShrink={0}>
        <Pieces pieces={props.progress.right} palette={props.palette} />
      </text>
    </box>
  )
}

/** A block's head: its subject, its rail, its sentence and its progress bar. */
function BlockHead(props: HeadProps & { block: NowBlock }) {
  return (
    <box flexDirection="column" marginTop={1}>
      <LineView line={subjectLine(props.block, props.drawing)} palette={props.palette} />
      <box flexDirection="column" marginTop={1}>
        <For each={railLines(props.block.rail, props.drawing)}>
          {(line) => <LineView line={line} palette={props.palette} />}
        </For>
      </box>
      <LineView line={sentenceLine(props.block, props.drawing)} palette={props.palette} />
      <Show when={props.block.progress}>
        {(progress) => (
          <ProgressRow
            drawing={props.drawing}
            palette={props.palette}
            progress={progressDraw(progress(), props.drawing)}
          />
        )}
      </Show>
    </box>
  )
}

export { BlockHead, NowHeader }
