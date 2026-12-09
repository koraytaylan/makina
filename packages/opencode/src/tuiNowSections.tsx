/**
 * The lists of the Now view in OpenTUI: a section's heading over its cards or rows. A card is a rounded
 * border in its tone's color around its lines; the commands of its actions are dim lines under it. A
 * press on a card or row that names a task opens that task's detail tab.
 */

import type { NowAction, NowCard, NowRow, NowSection } from "@makina/core/nowViewTypes.ts"
import { For, Show } from "solid-js"
import { headingLine } from "./nowDrawBlock.ts"
import { cardDraw } from "./nowDrawCard.ts"
import { commandLines } from "./nowDrawCommand.ts"
import { rowLines } from "./nowDrawRow.ts"
import { type Drawing, drawLine, piece } from "./nowDrawText.ts"
import { CARD_CHROME } from "./runViewLayout.ts"
import type { SidebarPalette } from "./taskStageDraw.ts"
import { LineView } from "./tuiNowLine.tsx"
import type { ListProps } from "./tuiNowTypes.ts"
import { leftClickProps } from "./tuiPress.ts"
import type { TaskDetailRef } from "./tuiSidebarLive.ts"

/** The task a card or row names, when it names one: what a press on it opens. */
function pressed(target: { plan?: string; task?: string }): TaskDetailRef | undefined {
  if (target.plan === undefined || target.task === undefined) {
    return undefined
  }
  return { plan: target.plan, task: target.task }
}

/** The click props of a card or row: a press opens its task, and one that names none does nothing. */
function pressProps(target: { plan?: string; task?: string }, onOpen: ListProps["onOpen"]) {
  const ref = pressed(target)
  if (ref === undefined) {
    return leftClickProps(undefined)
  }
  return leftClickProps(() => onOpen(ref))
}

/** The dim lines of the commands of `actions` under a card. */
function CommandLines(props: {
  actions: readonly NowAction[]
  drawing: Drawing
  indent: string
  palette: SidebarPalette
}) {
  return (
    <For each={commandLines(props.actions, props.drawing.width, props.indent)}>
      {(line) => <LineView line={line} palette={props.palette} />}
    </For>
  )
}

/** A card: a rounded border in its tone's color around its lines, its commands under it. */
function CardView(props: ListProps & { card: NowCard }) {
  const inner = () => ({ ...props.drawing, width: props.drawing.width - CARD_CHROME })
  const drawn = () => cardDraw(props.card, inner())
  return (
    <box flexDirection="column" marginTop={1}>
      <box
        {...pressProps(props.card, props.onOpen)}
        flexDirection="column"
        paddingX={1}
        border={true}
        borderStyle="rounded"
        borderColor={props.palette[drawn().hue]}
      >
        <For each={drawn().lines}>{(line) => <LineView line={line} palette={props.palette} />}</For>
      </box>
      <CommandLines
        actions={props.card.actions}
        drawing={props.drawing}
        indent=" "
        palette={props.palette}
      />
    </box>
  )
}

/** A row of a list. */
function RowView(props: ListProps & { row: NowRow }) {
  return (
    <box flexDirection="column" {...pressProps(props.row, props.onOpen)}>
      <For each={rowLines(props.row, props.drawing)}>
        {(line) => <LineView line={line} palette={props.palette} />}
      </For>
    </box>
  )
}

/** The cards of a section; none when it lists rows. */
function cardsOf(section: NowSection): readonly NowCard[] {
  if (section.kind === "cards") {
    return section.cards
  }
  return []
}

/** The rows of a section; none when it lists cards. */
function rowsOf(section: NowSection): readonly NowRow[] {
  if (section.kind === "rows") {
    return section.rows
  }
  return []
}

/** A section: its heading with the count, its cards or rows, and how many more were cut. */
function SectionView(props: ListProps & { section: NowSection }) {
  const more = () =>
    drawLine(props.drawing.width, [piece(`+${props.section.more} more`, "muted", { dim: true })])
  return (
    <box flexDirection="column" marginTop={1}>
      <LineView line={headingLine(props.section, props.drawing)} palette={props.palette} />
      <For each={cardsOf(props.section)}>{(card) => <CardView {...props} card={card} />}</For>
      <For each={rowsOf(props.section)}>{(row) => <RowView {...props} row={row} />}</For>
      <Show when={props.section.more > 0}>
        <LineView line={more()} palette={props.palette} />
      </Show>
    </box>
  )
}

export { SectionView }
