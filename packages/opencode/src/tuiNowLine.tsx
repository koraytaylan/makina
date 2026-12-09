/**
 * One drawn line of the Now view in OpenTUI: its pieces as colored spans in one `<text>` that never
 * wraps, and its value, when it has one, in a second `<text>` at the right. The pieces were cut to the
 * line's columns by the drawing, so nothing here measures or cuts.
 */

import { TextAttributes } from "@opentui/core"
import { For, Show } from "solid-js"
import type { DrawLine, Piece } from "./nowDrawText.ts"
import { type SidebarPalette, spanProps } from "./taskStageDraw.ts"

/** The text attributes of a piece: bold, dim, both or neither. */
function weightOf(entry: Piece): number {
  let attributes: number = TextAttributes.NONE
  if (entry.bold === true) {
    attributes += TextAttributes.BOLD
  }
  if (entry.dim === true) {
    attributes += TextAttributes.DIM
  }
  return attributes
}

/** The spans of `pieces`, each in its palette color and weight. */
function Pieces(props: { pieces: readonly Piece[]; palette: SidebarPalette }) {
  return (
    <For each={props.pieces}>
      {(entry) => (
        <span {...spanProps(props.palette[entry.hue], weightOf(entry))}>{entry.text}</span>
      )}
    </For>
  )
}

/** A line: its text from the left and its value, if any, at the right. */
function LineView(props: { line: DrawLine; palette: SidebarPalette }) {
  return (
    <box flexDirection="row" justifyContent="space-between" columnGap={1}>
      <text wrapMode="none" flexShrink={1}>
        <Pieces pieces={props.line.left} palette={props.palette} />
      </text>
      <Show when={props.line.right}>
        {(right) => (
          <text wrapMode="none" flexShrink={0}>
            <Pieces pieces={right()} palette={props.palette} />
          </text>
        )}
      </Show>
    </box>
  )
}

export { LineView, Pieces }
