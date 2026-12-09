/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The Now tab: the blocks of the work under way, each with its sections, then the quiet lists, the
 * count of blocks not listed and what could not be read, under the line that says auto mode runs; with
 * no block, what the view says when nothing is running. The words come final from the core's view; the pane chooses only layout, color and marks.
 */

import type { NowSection, NowView } from "../../core/src/nowViewTypes.ts"
import type { ModNode } from "./modTypes.js"
import { truncate } from "./paneDraw.ts"
import { blockHead } from "./paneNowBlock.tsx"
import type { NowDraw } from "./paneNowButtons.tsx"
import { cardsSection, rowsSection } from "./paneNowRows.tsx"

/** The mark a line of what could not be read starts with. */
const FAILURE_MARK = "!"

/** A section of either kind. */
function sectionNode(draw: NowDraw, section: NowSection): ModNode {
  if (section.kind === "cards") {
    return cardsSection(draw, section)
  }
  return rowsSection(draw, section)
}

/** One block: its head, then its sections. */
function blockNode(draw: NowDraw, block: NowView["blocks"][number]): ModNode {
  const { Box } = draw.elements
  const sections = block.sections.map((section) => sectionNode(draw, section))
  return (
    <Box flexDirection="column" marginTop={1}>
      {blockHead(draw, block)}
      {sections}
    </Box>
  )
}

/** What the view says when nothing is running: its headline bold, then its lines. */
function idleNodes(draw: NowDraw, view: NowView): ModNode[] {
  const { Box, Text } = draw.elements
  const { idle } = view
  if (idle === undefined) {
    return []
  }
  const lines = idle.lines.map((line) => <Text>{line}</Text>)
  return [
    <Box flexDirection="column" marginTop={1}>
      <Text weight="bold">{idle.headline}</Text>
      {lines}
    </Box>,
  ]
}

/**
 * The line that says auto mode runs, above the blocks it starts; with no block, the idle view already
 * says it.
 */
function autoNodes(draw: NowDraw, view: NowView): ModNode[] {
  const { Text } = draw.elements
  if (view.auto === undefined || view.idle !== undefined) {
    return []
  }
  return [
    <Text dimColor={true} wrap="truncate-end">
      {truncate(view.auto, draw.columns)}
    </Text>,
  ]
}

/** The lines of what the view could not read, each cut to the body. */
function failureNodes(draw: NowDraw, view: NowView): ModNode[] {
  const { Box, Text } = draw.elements
  if (view.failures.length === 0) {
    return []
  }
  const lines = view.failures.map((line) => (
    <Text color="warning">{`${FAILURE_MARK} ${truncate(line, draw.columns - 2)}`}</Text>
  ))
  return [
    <Box flexDirection="column" marginTop={1}>
      {lines}
    </Box>,
  ]
}

/** The line counting the blocks the view holds and does not list. */
function moreBlocksNodes(draw: NowDraw, view: NowView): ModNode[] {
  const { Text, Box } = draw.elements
  if (view.moreBlocks === 0) {
    return []
  }
  return [
    <Box marginTop={1}>
      <Text dimColor={true}>{`+${view.moreBlocks} more under way`}</Text>
    </Box>,
  ]
}

/** The Now tab's nodes, in the order the view lists its pieces. */
function nowNodes(draw: NowDraw, view: NowView): ModNode[] {
  return [
    ...autoNodes(draw, view),
    ...view.blocks.map((block) => blockNode(draw, block)),
    ...moreBlocksNodes(draw, view),
    ...idleNodes(draw, view),
    ...view.quiet.map((section) => sectionNode(draw, section)),
    ...failureNodes(draw, view),
  ]
}

export { nowNodes }
