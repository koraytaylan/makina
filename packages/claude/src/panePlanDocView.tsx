/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The body of a plan's detail tab: the plan's header with its title and state, then every line of its
 * documents. A document's path is a bold heading in the accent color set off by an empty line, a
 * markdown heading is bold, a note is dim and any other line is plain, wrapped to the body so none is
 * cut. There is no markdown rendering beyond that.
 */

import type { ModElements, ModNode } from "./modTypes.js"
import type { PaneDetailPlan } from "./paneDetailPlan.ts"
import { dotted } from "./paneNowDraw.ts"
import type { PanePlanDocLine } from "./panePlanDocModel.ts"
import { PLAN_STYLES } from "./panePlanDraw.ts"

/** A plan's documents as the pane shows them: their lines, or why they could not be read. */
type PaneDetailDocs = { readonly lines: readonly PanePlanDocLine[] } | { readonly error: string }

/** The line a plan's tab shows while its documents are read for the first time. */
const READING_PLAN_TEXT = "Reading the plan..."

/** The line a plan's tab shows when the plan is not in the dashboard's list. */
const MISSING_PLAN_TEXT = "This plan is no longer listed."

/** A line that is a markdown heading: one to six marks, then a blank. */
const MARKDOWN_HEADING_PATTERN = /^#{1,6}\s/u

/** What a blank line of a document is drawn as: one cell, so it keeps its row. */
const BLANK_LINE_TEXT = " "

/** The header: the plan's mark and title with its slug, status and progress under it, or the slug alone before its row is held. */
function planHeader(elements: ModElements, plan: PaneDetailPlan): ModNode {
  const { Box, Text } = elements
  const { row } = plan
  if (row === undefined) {
    return <Text weight="bold">{plan.slug}</Text>
  }
  const { icon, color } = PLAN_STYLES[row.state]
  const { slug, title } = row
  let named: string | undefined
  if (title !== undefined) {
    named = slug
  }
  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color={color}>{`${icon} `}</Text>
        <Text weight="bold">{title ?? slug}</Text>
      </Box>
      <Text dimColor={true}>{dotted([named, row.status, row.progress])}</Text>
    </Box>
  )
}

/** The weight of a document's line: bold for a markdown heading. */
function textWeight(text: string): "bold" | undefined {
  if (MARKDOWN_HEADING_PATTERN.test(text)) {
    return "bold"
  }
  return undefined
}

/** One line of the documents; a path after the first line has an empty line before it. */
function docLine(elements: ModElements, line: PanePlanDocLine, index: number): ModNode {
  const { Box, Text } = elements
  if (line.kind === "file") {
    let before = 1
    if (index === 0) {
      before = 0
    }
    return (
      <Box marginTop={before}>
        <Text weight="bold" color="claude">
          {line.text}
        </Text>
      </Box>
    )
  }
  if (line.kind === "note") {
    return <Text dimColor={true}>{line.text}</Text>
  }
  if (line.text === "") {
    return <Text>{BLANK_LINE_TEXT}</Text>
  }
  return <Text weight={textWeight(line.text)}>{line.text}</Text>
}

/** Every line of the documents, drawn in order. */
function docRows(elements: ModElements, lines: readonly PanePlanDocLine[]): ModNode[] {
  const rows: ModNode[] = []
  for (const [index, line] of lines.entries()) {
    rows.push(docLine(elements, line, index))
  }
  return rows
}

/** The documents' lines in order, or why there are none to show. */
function docLines(elements: ModElements, docs: PaneDetailDocs | undefined): ModNode[] {
  const { Box, Text } = elements
  if (docs === undefined) {
    return [<Text dimColor={true}>{READING_PLAN_TEXT}</Text>]
  }
  if ("error" in docs) {
    return [<Text>{docs.error}</Text>]
  }
  if (docs.lines.length === 0) {
    return [<Text dimColor={true}>{MISSING_PLAN_TEXT}</Text>]
  }
  return [<Box flexDirection="column">{docRows(elements, docs.lines)}</Box>]
}

/** The body of a plan's detail tab: its header, then its documents. */
function planDocBody(
  elements: ModElements,
  plan: PaneDetailPlan,
  docs: PaneDetailDocs | undefined,
): ModNode {
  const { Box } = elements
  return (
    <Box flexDirection="column">
      {planHeader(elements, plan)}
      <Box flexDirection="column" marginTop={1}>
        {docLines(elements, docs)}
      </Box>
    </Box>
  )
}

export type { PaneDetailDocs }
export { MISSING_PLAN_TEXT, planDocBody, READING_PLAN_TEXT }
