/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * A section of the Now tab and its rows: a heading in capitals with its count, then its cards or its
 * rows, then the line counting what the section holds and does not list. A row is a mark, its text, a
 * dim value at the right and, where the surface draws buttons, its actions; its detail and its address
 * each follow on a dim line of their own, and where the surface draws no buttons, so does the command
 * behind each action.
 */

import { displayWidth } from "../../core/src/displayWidth.ts"
import type { NowRow, NowSection } from "../../core/src/nowViewTypes.ts"
import type { ModNode } from "./modTypes.js"
import { truncate } from "./paneDraw.ts"
import { actionButtons, actionTexts, buttonsRoom, type NowDraw } from "./paneNowButtons.tsx"
import { nowCard } from "./paneNowCard.tsx"
import { dotted, rowGlyph } from "./paneNowDraw.ts"
import { dimLine, noteLine, sectionBox } from "./paneSectionView.tsx"

/** The cells a row keeps for its mark and the blanks around its value. */
const ROW_GAPS = 3

/** Minimum cells reserved for the row's left label before right-side value gives way. */
const MIN_ROW_LABEL_CELLS = 12

/** The cells a row's second line keeps for its indent. */
const NOTE_CELLS = 2

/** The value at a row's right: its sub-item, its note, then its clock and spend. */
function rowValue(row: NowRow): string {
  return dotted([row.ref, row.note, row.clock, row.tokens])
}

/** The full left text of a row: its tag, then its label. */
function fullRowText(row: NowRow): string {
  return [row.tag, row.label].filter((part) => part !== undefined).join(" ")
}

/** A row's left part, a press on which opens its task's detail where the surface draws buttons. */
function rowLeft(draw: NowDraw, row: NowRow, text: string): ModNode {
  const { Box, Text, Button } = draw.elements
  const { glyph, color } = rowGlyph(row.mark, draw.frame)
  const parts = [<Text color={color}>{`${glyph} `}</Text>, <Text>{text}</Text>]
  const { plan, task } = row
  const { openDetail } = draw
  if (
    Button === undefined ||
    openDetail === undefined ||
    plan === undefined ||
    task === undefined
  ) {
    return <Box flexDirection="row">{parts}</Box>
  }
  return (
    <Button key={`row-${plan}-${task}`} onPress={() => openDetail({ plan, task })}>
      <Text>{parts}</Text>
    </Button>
  )
}

/** One row of a list, with its detail line under it. */
function nowRow(draw: NowDraw, row: NowRow): ModNode {
  const { Box, Text } = draw.elements
  const fullText = fullRowText(row)
  const labelFloor = Math.min(displayWidth(fullText), MIN_ROW_LABEL_CELLS)
  const buttonsWidth = buttonsRoom(draw, row.actions)
  let valueGap = 0
  if (buttonsWidth > 0) {
    valueGap = 1
  }
  const valueRoom = Math.max(0, draw.columns - ROW_GAPS - labelFloor - buttonsWidth - valueGap)
  const value = truncate(rowValue(row), valueRoom)
  const room = Math.max(labelFloor, draw.columns - ROW_GAPS - displayWidth(value) - buttonsWidth)
  const buttons = actionButtons(draw, row.actions, row.id)
  const nodes: ModNode[] = [
    <Box flexDirection="row" justifyContent="space-between">
      {rowLeft(draw, row, truncate(fullText, room))}
      <Box flexDirection="row" columnGap={1}>
        <Text dimColor={true}>{value}</Text>
        {buttons}
      </Box>
    </Box>,
  ]
  if (row.detail !== undefined) {
    nodes.push(noteLine(draw.elements, "text", truncate(row.detail, draw.columns - NOTE_CELLS)))
  }
  if (row.url !== undefined) {
    nodes.push(noteLine(draw.elements, "text", truncate(row.url, draw.columns - NOTE_CELLS)))
  }
  for (const text of actionTexts(draw, row.actions)) {
    nodes.push(noteLine(draw.elements, "text", truncate(text, draw.columns - NOTE_CELLS)))
  }
  return <Box flexDirection="column">{nodes}</Box>
}

/** The line counting the entries of a section that are not listed. */
function moreLine(draw: NowDraw, more: number): ModNode[] {
  if (more === 0) {
    return []
  }
  return [dimLine(draw.elements, `+${more} more`)]
}

/** A rows section as the tab draws it. */
function rowsSection(draw: NowDraw, section: Extract<NowSection, { kind: "rows" }>): ModNode {
  const rows = [...section.rows.map((row) => nowRow(draw, row)), ...moreLine(draw, section.more)]
  return sectionBox(draw.elements, section.title, section.count, rows)
}

/** A cards section as the tab draws it. */
function cardsSection(draw: NowDraw, section: Extract<NowSection, { kind: "cards" }>): ModNode {
  const cards = section.cards.map((card) => nowCard(draw, card))
  return sectionBox(draw.elements, section.title, section.count, [
    ...cards,
    ...moreLine(draw, section.more),
  ])
}

export { cardsSection, rowsSection }
