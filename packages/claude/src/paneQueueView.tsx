/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The Queue tab of the dashboard pane: the tracker's open items and where makina has each, a blocked
 * item's cause under it, and each sub-item left out of an item with its reason, under that item.
 */

import type { ModElements, ModNode } from "./modTypes.js"
import { truncate } from "./paneDraw.ts"
import type { PaneQueue } from "./paneNowAssemble.ts"
import type { PaneQueueItem } from "./paneNowModel.ts"
import { dimLine, noteLine, sectionBox } from "./paneSectionView.tsx"

/** The mark that starts a left-out sub-item's line. */
const LEFT_MARK = "⊘"

/** The cells a left-out line keeps for its indent and its mark. */
const LEFT_INDENT = 4

/** The cells an item's row keeps for the blank between its text and its state. */
const ITEM_GAPS = 1

/** The state a blocked item shows, in the error color. */
const BLOCKED_STATE = "blocked"

/** The color of an item's state: a blocked item's, else none. */
function stateColor(state: string): string | undefined {
  if (state === BLOCKED_STATE) {
    return "error"
  }
  return undefined
}

/** One item: its key and title at the left, its state at the right, then its cause and left-out lines. */
function itemRow(elements: ModElements, item: PaneQueueItem, columns: number): ModNode {
  const { Box, Text } = elements
  const room = columns - item.state.length - ITEM_GAPS
  const rows: ModNode[] = [
    <Box flexDirection="row" justifyContent="space-between">
      <Text>
        <Text weight="bold">{truncate(item.key, room)}</Text>
        <Text>{truncate(` ${item.title}`, Math.max(0, room - item.key.length))}</Text>
      </Text>
      <Text color={stateColor(item.state)} dimColor={item.state !== BLOCKED_STATE}>
        {item.state}
      </Text>
    </Box>,
  ]
  if (item.cause !== undefined) {
    rows.push(noteLine(elements, "error", truncate(item.cause, columns - 2)))
  }
  for (const line of item.left) {
    rows.push(
      noteLine(elements, "warning", `${LEFT_MARK} ${truncate(line, columns - LEFT_INDENT)}`),
    )
  }
  return <Box flexDirection="column">{rows}</Box>
}

/** The Queue tab's nodes: the tracker's heading over its items, then the note and the count left out. */
function queueNodes(elements: ModElements, queue: PaneQueue, columns: number): ModNode[] {
  const rows = queue.items.map((item) => itemRow(elements, item, columns))
  let title = queue.title.toUpperCase()
  let more = `+${queue.more} more`
  if (queue.nextPage !== undefined) {
    title += " (KNOWN)"
    more += " known"
  }
  if (queue.more > 0) {
    rows.push(dimLine(elements, more))
  }
  if (queue.note !== undefined) {
    rows.push(dimLine(elements, truncate(queue.note, columns)))
  }
  return [sectionBox(elements, title, queue.items.length + queue.more, rows)]
}

export { queueNodes }
