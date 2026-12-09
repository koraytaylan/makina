/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * A card of the Now tab: one piece of work in flight, or one that needs a person. A rounded border in
 * its tone, a head line (mark, bold title, dim sub-title, clock at the right), a meta line (stage, who,
 * and the card's total time and spend at the right), the track as words with marks, one row per agent,
 * the cause wrapped, up to two log lines and the buttons. Under 44 columns a card drops its track and
 * totals, never its agent rows.
 */

import type { NowAgent, NowCard } from "../../core/src/nowViewTypes.ts"
import type { ModNode } from "./modTypes.js"
import { truncate } from "./paneDraw.ts"
import { actionButtons, actionLines, type NowDraw } from "./paneNowButtons.tsx"
import {
  afterDot,
  agentGlyph,
  agentNoteColor,
  CARD_GAPS,
  cardColor,
  cardMark,
  dotted,
  NARROW_COLUMNS,
  padded,
  spaced,
  totalsText,
  trackWord,
} from "./paneNowDraw.ts"

/** The cells a meta line keeps for the blank before its totals and the dot before its who. */
const META_GAPS = 4

/** The widest an agent's name column is, as a share of the card's width. */
const NAME_COLUMN_SHARE = 0.5

/** The title segments of a card's head line: the mark, then the tag and title bold and the sub-title dim. */
function titleSegments(draw: NowDraw, head: NowCard, room: number): ModNode[] {
  const { Text } = draw.elements
  const color = cardColor(head.tone, head.stage)
  const bold = truncate([head.tag, head.title].filter((part) => part !== undefined).join(" "), room)
  const rest = Math.max(0, room - bold.length - 1)
  const side = truncate(dotted([head.subtitle, head.ref]), rest)
  return [
    <Text color={color}>{`${cardMark(head.tone, draw.frame)} `}</Text>,
    <Text weight="bold">{bold}</Text>,
    <Text dimColor={true}>{spaced(side)}</Text>,
  ]
}

/** The head line: the title, a press on which opens the task's detail where the surface draws buttons. */
function headLine(draw: NowDraw, head: NowCard, inner: number): ModNode {
  const { Box, Text, Button } = draw.elements
  const clock = head.clock ?? ""
  const room = inner - 2 - clock.length - 1
  const title = titleSegments(draw, head, room)
  const { plan, task } = head
  const { openDetail } = draw
  let left: ModNode = <Box flexDirection="row">{title}</Box>
  if (
    Button !== undefined &&
    openDetail !== undefined &&
    plan !== undefined &&
    task !== undefined
  ) {
    left = (
      <Button key={`card-${plan}-${task}`} onPress={() => openDetail({ plan, task })}>
        <Text>{title}</Text>
      </Button>
    )
  }
  return (
    <Box flexDirection="row" justifyContent="space-between">
      {left}
      <Text dimColor={true}>{clock}</Text>
    </Box>
  )
}

/** The meta line: the stage word in the card's color, who, and the totals at the right when there is room. */
function metaLine(draw: NowDraw, head: NowCard, inner: number): ModNode {
  const { Box, Text } = draw.elements
  let totals = ""
  if (draw.columns >= NARROW_COLUMNS) {
    totals = totalsText(head.elapsed, head.tokens)
  }
  const who = truncate(
    head.who ?? "",
    Math.max(0, inner - head.stage.length - totals.length - META_GAPS),
  )
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text>
        <Text color={cardColor(head.tone, head.stage)} weight="bold">
          {head.stage}
        </Text>
        <Text dimColor={true}>{afterDot(who)}</Text>
      </Text>
      <Text dimColor={true}>{totals}</Text>
    </Box>
  )
}

/** The track as words with marks, `develop ✓  gates ●  review ○`; a card without one, or in a narrow body, draws none. */
function trackLine(draw: NowDraw, head: NowCard): ModNode[] {
  const { Text } = draw.elements
  if (head.track === undefined || head.track.length === 0 || draw.columns < NARROW_COLUMNS) {
    return []
  }
  const color = cardColor(head.tone, head.stage)
  const words = head.track.map((step) => {
    const word = trackWord(step, color)
    return (
      <Text color={word.color} weight={word.weight} dimColor={word.color === undefined}>
        {`${word.text}  `}
      </Text>
    )
  })
  return [<Text>{words}</Text>]
}

/** The blanks between an agent's name column and its note, so the notes read as a column of their own. */
const NOTE_GAP = 2

/** An agent's note after the gap that sets it off from the name column, or nothing when it has none. */
function afterGap(note: string): string {
  if (note === "") {
    return ""
  }
  return " ".repeat(NOTE_GAP) + note
}

/** The width of the agents' name column: the longest name, within a share of the card. */
function nameColumn(agents: readonly NowAgent[], inner: number): number {
  const longest = Math.max(0, ...agents.map((agent) => agent.name.length))
  return Math.min(longest, Math.floor(inner * NAME_COLUMN_SHARE))
}

/** One agent's row: its mark, its name in the name column, its note, and its clock at the right. */
function agentRow(draw: NowDraw, agent: NowAgent, column: number, inner: number): ModNode {
  const { Box, Text } = draw.elements
  const { glyph, color } = agentGlyph(agent, draw.frame)
  const clock = agent.clock ?? ""
  const room = Math.max(0, inner - 2 - column - NOTE_GAP - clock.length - 1)
  const note = truncate(agent.note ?? "", room)
  const noteColor = agentNoteColor(agent)
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text>
        <Text color={color}>{`${glyph} `}</Text>
        <Text dimColor={agent.state === "next"}>{padded(agent.name, column)}</Text>
        <Text color={noteColor} dimColor={noteColor === undefined}>
          {afterGap(note)}
        </Text>
      </Text>
      <Text dimColor={true}>{clock}</Text>
    </Box>
  )
}

/** The agent rows of a card, then the line counting the agents it holds and does not list. */
function agentRows(draw: NowDraw, card: NowCard, inner: number): ModNode[] {
  const { Text } = draw.elements
  const column = nameColumn(card.agents, inner)
  const rows = card.agents.map((agent) => agentRow(draw, agent, column, inner))
  if (card.moreAgents > 0) {
    rows.push(<Text dimColor={true}>{`+${card.moreAgents} more`}</Text>)
  }
  return rows
}

/** The card's cause, wrapped; its log lines, dim and cut to the card's width. */
function causeAndLog(draw: NowDraw, head: NowCard, inner: number): ModNode[] {
  const { Text } = draw.elements
  const nodes: ModNode[] = []
  if (head.cause !== undefined) {
    nodes.push(<Text>{head.cause}</Text>)
  }
  for (const line of head.log) {
    nodes.push(
      <Text dimColor={true} wrap="truncate-end">
        {truncate(line, inner)}
      </Text>,
    )
  }
  return nodes
}

/** The card's buttons in a row, or the lines of the commands behind them where the drawing draws none. */
function buttonRow(draw: NowDraw, head: NowCard, inner: number): ModNode[] {
  const { Box } = draw.elements
  const buttons = actionButtons(draw, head.actions, head.id)
  if (buttons.length === 0) {
    return actionLines(draw, head.actions, inner)
  }
  return [
    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
      {buttons}
    </Box>,
  ]
}

/** One card as the tab draws it. */
function nowCard(draw: NowDraw, head: NowCard): ModNode {
  const { Box } = draw.elements
  const inner = draw.columns - CARD_GAPS
  return (
    <Box
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      borderStyle="round"
      borderColor={cardColor(head.tone, head.stage)}
      borderDimColor={true}
    >
      {headLine(draw, head, inner)}
      {metaLine(draw, head, inner)}
      {trackLine(draw, head)}
      {agentRows(draw, head, inner)}
      {causeAndLog(draw, head, inner)}
      {buttonRow(draw, head, inner)}
    </Box>
  )
}

export { nowCard }
