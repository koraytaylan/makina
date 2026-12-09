/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The tabs of the dashboard pane: the strip above the body, `Now`, `Plans` and `Queue` first and then
 * one tab per open task or plan, each detail with its own close button, and a detail's body: a task's
 * header with its stage, cause, clocks and spend, the agent button when the task has an agent, then
 * every line of its full log, oldest first, or a plan's header and its documents (`panePlanDocView.tsx`).
 * A task's detail opens on a press on its card or row, a plan's on a press on its row or on `open the plan`.
 */

import type { ModElements, ModNode } from "./modTypes.js"
import type { PaneDetailPlan } from "./paneDetailPlan.ts"
import type { PaneDetailTask } from "./paneDetailTask.ts"
import { logLineStyle } from "./paneDraw.ts"
import type { PaneLogLine } from "./paneLog.ts"
import { type PaneDetailDocs, planDocBody } from "./panePlanDocView.tsx"

/** The keys of the three tabs that are always there; a task's detail is keyed by its plan and id, which never spell these. */
const PANE_NOW_TAB = "now"
const PANE_PLANS_TAB = "plans"
const PANE_QUEUE_TAB = "queue"

/** The glyph of a detail tab's close button. */
const CLOSE_GLYPH = "×"

/** The heading of a detail's log, before its line count. */
const LOG_HEADING = "LOG"

/** The line a detail's log shows while the task has no log lines. */
const EMPTY_LOG_TEXT = "No log lines yet."

/** The line a detail's log shows while it is read for the first time. */
const READING_LOG_TEXT = "Reading the log..."

/** The line a detail shows when its task has left the view. */
const MISSING_TASK_TEXT = "This task is no longer in the view."

/** The label of a detail's agent button. */
const AGENT_BUTTON_LABEL = "agent"

/** A task's log as the pane shows it: its lines, or why they could not be read. */
type PaneDetailLog = { readonly lines: readonly PaneLogLine[] } | { readonly error: string }

/** One tab the strip draws: its key, its label, and whether it has a close button. */
interface PaneDetailTab {
  readonly key: string
  readonly label: string
  readonly closable: boolean
}

/**
 * The detail tabs the pane draws: the open ones, the active tab, the active detail's task and log or its
 * plan and documents, and the presses.
 */
interface PaneDetail {
  readonly tabs: readonly PaneDetailTab[]
  readonly active: string
  /** The active detail's task, undefined once the view no longer lists it. */
  readonly task?: PaneDetailTask
  /** The active task's log, undefined until it is read. */
  readonly log?: PaneDetailLog
  /** The active detail's plan, present exactly when the active tab is a plan's. */
  readonly plan?: PaneDetailPlan
  /** The active plan's documents, undefined until they are read. */
  readonly docs?: PaneDetailDocs
  readonly onSelect: (key: string) => void
  readonly onClose: (key: string) => void
}

/** The strip's active tab and what a press on a tab or its close button does, where there is one to press. */
interface PaneTabStrip {
  readonly active: string
  readonly onSelect?: (key: string) => void
  readonly onClose?: (key: string) => void
}

/** What a detail's agent button does with its task. */
type AgentPress = (task: PaneDetailTask) => void

/** The weight of a tab's label: bold for the active tab. */
function tabWeight(active: boolean): "bold" | undefined {
  if (active) {
    return "bold"
  }
  return undefined
}

/** The color of a tab's label: the accent for the active tab. */
function tabColor(active: boolean): "claude" | undefined {
  if (active) {
    return "claude"
  }
  return undefined
}

/** One tab's buttons: its label, then its close button unless it is the run tab. Nothing where the surface draws no buttons. */
function tabButtons(elements: ModElements, tab: PaneDetailTab, strip: PaneTabStrip): ModNode[] {
  const { Box, Text, Button } = elements
  const { onSelect, onClose } = strip
  if (Button === undefined || onSelect === undefined || onClose === undefined) {
    return []
  }
  const active = tab.key === strip.active
  const close: ModNode[] = []
  if (tab.closable) {
    close.push(
      <Button key={`close-${tab.key}`} onPress={() => onClose(tab.key)}>
        <Text>{CLOSE_GLYPH}</Text>
      </Button>,
    )
  }
  return [
    <Box flexDirection="row">
      <Button key={`tab-${tab.key}`} onPress={() => onSelect(tab.key)}>
        <Text weight={tabWeight(active)} color={tabColor(active)}>
          {` ${tab.label} `}
        </Text>
      </Button>
      {close}
    </Box>,
  ]
}

/** The tab labels as plain text where the surface draws no buttons, the active one bold. */
function tabLabels(
  elements: ModElements,
  tabs: readonly PaneDetailTab[],
  strip: PaneTabStrip,
): ModNode {
  const { Box, Text } = elements
  const labels = tabs.map((tab) => (
    <Text weight={tabWeight(tab.key === strip.active)} color={tabColor(tab.key === strip.active)}>
      {` ${tab.label} `}
    </Text>
  ))
  return <Box flexDirection="row">{labels}</Box>
}

/** The tab strip: the fixed tabs, then one tab per open detail, each detail with its own close button. */
function tabStrip(
  elements: ModElements,
  tabs: readonly PaneDetailTab[],
  strip: PaneTabStrip,
): ModNode[] {
  const { Box } = elements
  const buttons: ModNode[] = []
  for (const tab of tabs) {
    buttons.push(...tabButtons(elements, tab, strip))
  }
  if (buttons.length === 0) {
    return [tabLabels(elements, tabs, strip)]
  }
  return [
    <Box flexDirection="row" flexWrap="wrap" columnGap={1}>
      {buttons}
    </Box>,
  ]
}

/** The agent button of a detail, where the surface draws buttons and the task has an agent. */
function agentButton(
  elements: ModElements,
  task: PaneDetailTask,
  openAgent: AgentPress | undefined,
): ModNode[] {
  const { Text, Button } = elements
  if (Button === undefined || openAgent === undefined || task.agentId === undefined) {
    return []
  }
  return [
    <Button key={`agent-${task.plan}-${task.task}`} onPress={() => openAgent(task)}>
      <Text>{AGENT_BUTTON_LABEL}</Text>
    </Button>,
  ]
}

/** The header of a detail: the task's mark and title, its stage, round and plan, then its cause and spend. */
function detailHeader(
  elements: ModElements,
  task: PaneDetailTask,
  openAgent: AgentPress | undefined,
): ModNode {
  const { Box, Text } = elements
  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color={task.color}>{`${task.glyph} `}</Text>
        <Text weight="bold">{task.title}</Text>
      </Box>
      <Text dimColor={true}>{task.meta}</Text>
      {task.note !== undefined && <Text>{task.note}</Text>}
      {task.totals !== undefined && <Text dimColor={true}>{task.totals}</Text>}
      {agentButton(elements, task, openAgent)}
    </Box>
  )
}

/** One line of a detail's log: its glyph and color, then its text, wrapped to the body so none is cut. */
function logLine(elements: ModElements, line: PaneLogLine): ModNode {
  const { Box, Text } = elements
  const style = logLineStyle(line.kind)
  return (
    <Box flexDirection="row">
      <Text color={style.color}>{`${style.glyph} `}</Text>
      <Text color={style.color} dimColor={line.kind === "output"}>
        {line.text}
      </Text>
    </Box>
  )
}

/** The log lines of a detail, in order. */
function logRows(elements: ModElements, lines: readonly PaneLogLine[]): ModNode[] {
  const rows: ModNode[] = []
  for (const line of lines) {
    rows.push(logLine(elements, line))
  }
  return rows
}

/** A detail's log: a heading with the count of its lines, then every line in order, or why it is not there. */
function detailLog(elements: ModElements, log: PaneDetailLog | undefined): ModNode[] {
  const { Box, Text } = elements
  if (log === undefined) {
    return [<Text dimColor={true}>{READING_LOG_TEXT}</Text>]
  }
  if ("error" in log) {
    return [<Text>{log.error}</Text>]
  }
  if (log.lines.length === 0) {
    return [<Text dimColor={true}>{EMPTY_LOG_TEXT}</Text>]
  }
  return [
    <Text weight="bold">
      {`${LOG_HEADING} `}
      <Text dimColor={true}>{String(log.lines.length)}</Text>
    </Text>,
    <Box flexDirection="column">{logRows(elements, log.lines)}</Box>,
  ]
}

/** The body of the active detail: a plan's header and documents, or a task's header and log; a task that left the model says so. */
function detailBody(
  elements: ModElements,
  detail: PaneDetail,
  openAgent: AgentPress | undefined,
): ModNode {
  const { Box, Text } = elements
  if (detail.plan !== undefined) {
    return planDocBody(elements, detail.plan, detail.docs)
  }
  if (detail.task === undefined) {
    return <Text dimColor={true}>{MISSING_TASK_TEXT}</Text>
  }
  return (
    <Box flexDirection="column">
      {detailHeader(elements, detail.task, openAgent)}
      <Box flexDirection="column" marginTop={1}>
        {detailLog(elements, detail.log)}
      </Box>
    </Box>
  )
}

export type { PaneDetail, PaneDetailLog, PaneDetailTab, PaneTabStrip }
export { detailBody, PANE_NOW_TAB, PANE_PLANS_TAB, PANE_QUEUE_TAB, tabStrip }
