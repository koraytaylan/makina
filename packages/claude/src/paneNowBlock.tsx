/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * A block of the Now tab: one piece of work under way. The subject line (the item or plan at the
 * left, its source or slug dim at the right), the rail (one segment per step, done steps in the
 * success color, the current one in the block's tone and bold, the pending ones faint and lighter;
 * under 44 columns the rail keeps its segments and names only the current step), the sentence (the
 * headline bold in the tone's color, the detail after it, the clock at the right) and the progress bar
 * with its count and spend, then the block's sections. The block's own actions (the stop of running
 * work) are buttons after the subject line's aside, or where the surface draws no buttons, a dim line
 * for the command behind each under the head.
 */

import { displayWidth } from "../../core/src/displayWidth.ts"
import type { NowBlock, NowProgress, NowRail } from "../../core/src/nowViewTypes.ts"
import { RUN_TASK_BAR_EMPTY_CELL, RUN_TASK_BAR_FILLED_CELL } from "../../core/src/runTaskView.ts"
import type { ModNode } from "./modTypes.js"
import { progressBar, SUBTLE_COLOR, truncate } from "./paneDraw.ts"
import { actionButtons, actionLines, buttonsRoom, type NowDraw } from "./paneNowButtons.tsx"
import { dotted, NARROW_COLUMNS, padded, segmentWidth, toneColor } from "./paneNowDraw.ts"

/** The cell a rail segment is drawn with once its step is reached, and the lighter one of a step still ahead. */
const RAIL_REACHED_CELL = "━"
const RAIL_PENDING_CELL = "─"

/** The blank cells a progress row keeps between its bar and its counter. */
const BAR_GAP = 1

/** The blank cells between the aside of a subject line and its buttons, and between two buttons. */
const BUTTON_GAP = 1

/** Minimum cells reserved for the block's title before the aside gives way. */
const MIN_SUBJECT_TITLE_CELLS = 12

/** The owner of a block's own buttons, apart from the buttons of the cards it holds. */
function headOwner(block: NowBlock): string {
  return `head-${block.id}`
}

/**
 * The subject line: its label and bold title at the left, its aside dim at the right, and after the
 * aside the block's own buttons (the stop of running work), which the aside gives way to first.
 */
function subjectLine(draw: NowDraw, block: NowBlock): ModNode {
  const { Box, Text } = draw.elements
  const { label, title, aside = "" } = block.subject
  let front = ""
  if (label !== undefined) {
    front = `${label} `
  }
  const buttons = actionButtons(draw, block.actions, headOwner(block))
  let buttonCells = 0
  if (buttons.length > 0) {
    buttonCells = buttonsRoom(draw, block.actions) + BUTTON_GAP
  }
  const titleFloor = Math.min(displayWidth(title), MIN_SUBJECT_TITLE_CELLS)
  const frontWidth = displayWidth(front)
  const shownAside = truncate(
    aside,
    Math.max(0, draw.columns - frontWidth - titleFloor - 1 - buttonCells),
  )
  const room = Math.max(
    titleFloor,
    draw.columns - frontWidth - displayWidth(shownAside) - 1 - buttonCells,
  )
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text>
        <Text dimColor={true}>{front}</Text>
        <Text weight="bold">{truncate(title, room)}</Text>
      </Text>
      <Box flexDirection="row" columnGap={BUTTON_GAP}>
        <Text dimColor={true}>{shownAside}</Text>
        {buttons}
      </Box>
    </Box>
  )
}

/** The color of one rail step: done steps are green, the current one the block's tone, the rest faint. */
function stepColor(rail: NowRail, index: number): string {
  if (index < rail.current) {
    return "success"
  }
  if (index === rail.current) {
    return toneColor(rail.tone)
  }
  return SUBTLE_COLOR
}

/** The cell of one rail step: heavy up to the current step, light after it, so the place reads without color. */
function stepCell(rail: NowRail, index: number): string {
  if (index > rail.current) {
    return RAIL_PENDING_CELL
  }
  return RAIL_REACHED_CELL
}

/** The weight of one rail step's name: bold for the current step. */
function stepWeight(rail: NowRail, index: number): "bold" | undefined {
  if (index === rail.current) {
    return "bold"
  }
  return undefined
}

/** The rail: its segments, then the steps' names, or only the current step under 44 columns. */
function railLines(draw: NowDraw, rail: NowRail): ModNode[] {
  const { Box, Text } = draw.elements
  const width = segmentWidth(draw.columns, rail.steps.length)
  const segments = rail.steps.map((_step, index) => (
    <Text color={stepColor(rail, index)} dimColor={index > rail.current}>
      {stepCell(rail, index).repeat(width)}
    </Text>
  ))
  const lines: ModNode[] = [
    <Box flexDirection="row" columnGap={1}>
      {segments}
    </Box>,
  ]
  if (draw.columns < NARROW_COLUMNS) {
    const current = rail.steps[rail.current] ?? ""
    lines.push(
      <Text wrap="truncate-end">
        <Text weight="bold">{current}</Text>
        <Text dimColor={true}>{` · step ${rail.current + 1} of ${rail.steps.length}`}</Text>
      </Text>,
    )
    return lines
  }
  const names = rail.steps.map((step, index) => (
    <Text weight={stepWeight(rail, index)} dimColor={index > rail.current}>
      {padded(step, width)}
    </Text>
  ))
  lines.push(
    <Box flexDirection="row" columnGap={1}>
      {names}
    </Box>,
  )
  return lines
}

/** The sentence: its headline in the tone's color, its detail after it, its clock at the right. */
function sentenceLine(draw: NowDraw, block: NowBlock): ModNode {
  const { Box, Text } = draw.elements
  const clock = block.clock ?? ""
  const room = draw.columns - displayWidth(block.headline) - displayWidth(clock) - 2
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text>
        <Text color={toneColor(block.rail.tone)} weight="bold">
          {block.headline}
        </Text>
        <Text>{` ${truncate(block.sentence, room)}`}</Text>
      </Text>
      <Text dimColor={true}>{clock}</Text>
    </Box>
  )
}

/** The spend as the progress row says it, absent when the block has none. */
function spendText(tokens: string | undefined): string | undefined {
  if (tokens === undefined) {
    return undefined
  }
  return `Σ ${tokens}`
}

/** The progress row: the bar in the colors of the tally, then the counter and the spend at the right. */
function progressLine(draw: NowDraw, progress: NowProgress): ModNode {
  const { Box, Text } = draw.elements
  const { counter: count, tokens } = progress
  let counter = count
  if (draw.columns >= NARROW_COLUMNS) {
    counter = dotted([count, spendText(tokens)])
  }
  const bar = progressBar(progress.tally, draw.columns - displayWidth(counter) - BAR_GAP).map(
    (segment) => {
      let cell = RUN_TASK_BAR_FILLED_CELL
      if (segment.empty) {
        cell = RUN_TASK_BAR_EMPTY_CELL
      }
      return (
        <Text color={segment.color} dimColor={segment.empty}>
          {cell.repeat(segment.cells)}
        </Text>
      )
    },
  )
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Box flexDirection="row">{bar}</Box>
      <Text dimColor={true}>{counter}</Text>
    </Box>
  )
}

/** The head of a block: its subject, rail, sentence and progress; its sections are drawn after it. */
function blockHead(draw: NowDraw, block: NowBlock): ModNode[] {
  const nodes: ModNode[] = [
    subjectLine(draw, block),
    ...railLines(draw, block.rail),
    sentenceLine(draw, block),
  ]
  if (block.progress !== undefined) {
    nodes.push(progressLine(draw, block.progress))
  }
  nodes.push(...actionLines(draw, block.actions, draw.columns))
  return nodes
}

export { blockHead }
