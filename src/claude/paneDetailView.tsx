/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The task detail tabs of the dashboard pane: the strip of tabs above the body, the run tab first and then
 * one tab per open task, each detail with its own close button, and a detail's body: the task's header
 * with its stage, note, model, clocks and spend, the agent button when the task has an agent, then every
 * line of its full log, oldest first. A task's detail opens on a press on its row.
 */

import type { ModElements, ModNode } from "./modTypes.js"
import { detailOf, logLineStyle, TASK_STYLES } from "./paneDraw.ts"
import type { PaneLogLine } from "./paneLog.ts"
import type { PaneTask } from "./paneModel.ts"

/** The key of the run tab, which is the dashboard itself rather than a task's detail. */
const PANE_OVERVIEW_TAB = "overview"

/** The label of the run tab. */
const OVERVIEW_TAB_LABEL = "Run"

/** The glyph of a detail tab's close button. */
const CLOSE_GLYPH = "×"

/** The heading of a detail's log, before its line count. */
const LOG_HEADING = "LOG"

/** The line a detail's log shows while the task has no log lines. */
const EMPTY_LOG_TEXT = "No log lines yet."

/** The line a detail's log shows while it is read for the first time. */
const READING_LOG_TEXT = "Reading the log..."

/** The line a detail shows when its task has left the model. */
const MISSING_TASK_TEXT = "This task is no longer in its plan."

/** The label of a detail's agent button. */
const AGENT_BUTTON_LABEL = "agent"

/** A task's log as the pane shows it: its lines, or why they could not be read. */
type PaneDetailLog = { readonly lines: readonly PaneLogLine[] } | { readonly error: string }

/** One detail tab the strip draws: its key and its label. */
interface PaneDetailTab {
  readonly key: string
  readonly label: string
}

/** The detail tabs the pane draws: the open tabs, the active one, the active task's row and log, and the presses. */
interface PaneDetail {
  readonly tabs: readonly PaneDetailTab[]
  readonly active: string
  /** The active task's row, undefined once the task has left the model. */
  readonly task?: PaneTask
  /** The active task's log, undefined until it is read. */
  readonly log?: PaneDetailLog
  readonly onSelect: (key: string) => void
  readonly onClose: (key: string) => void
}

/** What a detail's agent button does with its task. */
type AgentPress = (task: PaneTask) => void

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
function tabButtons(elements: ModElements, tab: PaneDetailTab, detail: PaneDetail): ModNode[] {
  const { Box, Text, Button } = elements
  if (Button === undefined) {
    return []
  }
  const active = tab.key === detail.active
  const close: ModNode[] = []
  if (tab.key !== PANE_OVERVIEW_TAB) {
    close.push(
      <Button key={`close-${tab.key}`} onPress={() => detail.onClose(tab.key)}>
        <Text>{CLOSE_GLYPH}</Text>
      </Button>,
    )
  }
  return [
    <Box flexDirection="row">
      <Button key={`tab-${tab.key}`} onPress={() => detail.onSelect(tab.key)}>
        <Text weight={tabWeight(active)} color={tabColor(active)}>
          {` ${tab.label} `}
        </Text>
      </Button>
      {close}
    </Box>,
  ]
}

/** The tab strip: the run tab, then one tab per open detail, each detail with its own close button. Nothing where the surface draws no buttons. */
function tabStrip(elements: ModElements, detail: PaneDetail): ModNode[] {
  const { Box, Button } = elements
  if (Button === undefined) {
    return []
  }
  const tabs: PaneDetailTab[] = [{ key: PANE_OVERVIEW_TAB, label: OVERVIEW_TAB_LABEL }]
  for (const tab of detail.tabs) {
    tabs.push(tab)
  }
  const buttons: ModNode[] = []
  for (const tab of tabs) {
    buttons.push(...tabButtons(elements, tab, detail))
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
  task: PaneTask,
  openAgent: AgentPress | undefined,
): ModNode[] {
  const { Text, Button } = elements
  if (Button === undefined || openAgent === undefined || task.agentId === undefined) {
    return []
  }
  return [
    <Button key={`agent-${task.id}`} onPress={() => openAgent(task)}>
      <Text>{AGENT_BUTTON_LABEL}</Text>
    </Button>,
  ]
}

/** The header of a detail: the task's id and title, its stage, plan and status, then its note, model, clocks and spend. */
function detailHeader(
  elements: ModElements,
  task: PaneTask,
  openAgent: AgentPress | undefined,
): ModNode {
  const { Box, Text } = elements
  const { icon, color, label } = TASK_STYLES[task.status]
  const totals = detailOf([task.elapsed, task.tokens])
  const model = detailOf([task.model])
  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color={color}>{`${icon} `}</Text>
        <Text weight="bold">{task.id}</Text>
        <Text>{` ${task.title}`}</Text>
      </Box>
      <Text dimColor={true}>{`${task.stage ?? ""} · ${task.plan ?? ""} · ${label}`}</Text>
      {task.note !== undefined && <Text>{task.note}</Text>}
      {model !== "" && <Text dimColor={true}>{model}</Text>}
      {totals !== "" && <Text dimColor={true}>{`Σ ${totals}`}</Text>}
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

/** The body of the active detail: its header, then its log; a task that left the model says so. */
function detailBody(
  elements: ModElements,
  detail: PaneDetail,
  openAgent: AgentPress | undefined,
): ModNode {
  const { Box, Text } = elements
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

export type { PaneDetail, PaneDetailLog, PaneDetailTab }
export { detailBody, PANE_OVERVIEW_TAB, tabStrip }
