/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/** The dashboard pane's small shared drawings: a section's heading, a dim line and a row's note. */

import type { ModElements, ModNode } from "./modTypes.js"
import { SUBTLE_COLOR } from "./paneDraw.ts"

/** How far a row's note sits under its row. */
const NOTE_INDENT = 2

/** A section: its bold heading and count, then its rows. */
function sectionBox(elements: ModElements, title: string, count: number, rows: ModNode[]): ModNode {
  const { Box, Text } = elements
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text weight="bold" dimColor={true}>
        {`${title} `}
        <Text color={SUBTLE_COLOR}>{String(count)}</Text>
      </Text>
      {rows}
    </Box>
  )
}

/** One dim, end-truncated line, for an empty text or an overflow line. */
function dimLine(elements: ModElements, text: string): ModNode {
  const { Text } = elements
  return (
    <Text dimColor={true} wrap="truncate-end">
      {text}
    </Text>
  )
}

/** A row's dim note under it, in the row's color. */
function noteLine(elements: ModElements, color: string, note: string): ModNode {
  const { Box, Text } = elements
  return (
    <Box paddingLeft={NOTE_INDENT}>
      <Text color={color} dimColor={true} wrap="truncate-end">
        {note}
      </Text>
    </Box>
  )
}

export { dimLine, noteLine, sectionBox }
