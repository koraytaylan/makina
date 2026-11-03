/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The drawing of the dashboard pane (P5-D1, P5-D7): the mod's ui.render hook for the Pane component
 * returns this tree, built from the element table the platform hands the hook. The tree shows the
 * pane model's header, then its plan and run sections, each with its rows or its empty text and the
 * overflow line. Before the first model arrives, or when reading it failed, the tree shows that
 * state in one line instead.
 */

import { PRODUCT_NAME } from "../commandText.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import type { PaneModel, PaneSection } from "./paneModel.ts"

/** What the pane holds: its model, the line naming why no model is shown, or nothing yet. */
type PaneState = PaneModel | string | undefined

/** The line the pane shows before its first model arrives. */
const LOADING_TEXT = `Loading the ${PRODUCT_NAME} dashboard...`

/** The heading above the plan section and above the run section. */
const PLANS_HEADING = "Plans"
const RUNS_HEADING = "Runs"

/** The rows of one section, then its empty text or overflow line; a list of nodes the caller spreads in. */
function sectionNodes(elements: ModElements, section: PaneSection): ModNode[] {
  const { Text } = elements
  const nodes: ModNode[] = section.rows.map((row) => <Text>{row}</Text>)
  if (section.empty !== undefined) {
    nodes.push(<Text dimColor={true}>{section.empty}</Text>)
  }
  if (section.overflow !== undefined) {
    nodes.push(<Text dimColor={true}>{section.overflow}</Text>)
  }
  return nodes
}

/** The pane's whole tree for one state, drawn with the element table of its render hook. */
function dashboardPaneTree(elements: ModElements, state: PaneState): ModNode {
  const { Box, Text } = elements
  if (state === undefined) {
    return <Text dimColor={true}>{LOADING_TEXT}</Text>
  }
  if (typeof state === "string") {
    return <Text>{state}</Text>
  }
  return (
    <Box flexDirection="column" gap={1}>
      <Text weight="bold">{state.header}</Text>
      <Box flexDirection="column">
        <Text weight="bold">{PLANS_HEADING}</Text>
        {sectionNodes(elements, state.plans)}
      </Box>
      <Box flexDirection="column">
        <Text weight="bold">{RUNS_HEADING}</Text>
        {sectionNodes(elements, state.runs)}
      </Box>
    </Box>
  )
}

export type { PaneState }
export { dashboardPaneTree, LOADING_TEXT }
