/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The drawing of the dashboard pane (P5-D1, P5-D7): the mod's ui.render hook for the Pane component
 * returns this tree, built from the element table the platform hands the hook. The tree shows a
 * header with the run state (a spinner while work runs, advanced by the refresh tick), the live
 * runs, a progress bar and tally of their tasks, then a colored card per running task with its stage,
 * clocks and six-cell track, the WAITING and DONE task rows, the PLANNING, PLANS and RECENT sections,
 * and a footer naming the stop command and the press that opens a card's agent. Before the first model arrives, or when reading it failed,
 * the tree shows that state in one line instead.
 */

import { STOP_COMMAND_NAME } from "../commandText.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import {
  EMPTY_CELL,
  FILLED_CELL,
  progressBar,
  progressText,
  RUN_STATE_STYLES,
  SUBTLE_COLOR,
  spinnerFrame,
  stageColor,
  stageTrack,
  TALLY_ORDER,
  TASK_GROUPS,
  TASK_STYLES,
  type TaskRowKind,
  tallyCount,
  tallyTotal,
  tasksWith,
  truncate,
} from "./paneDraw.ts"
import { PANE_TITLE, type PaneModel, type PaneSection, type PaneTask } from "./paneModel.ts"

/** What the pane holds: its model, the line naming why no model is shown, or nothing yet. */
type PaneState = PaneModel | string | undefined

/**
 * How the pane is drawn this time: the refresh tick's count, the body's width in cells, and what a press on a
 * card's agent does, which a drawing with nobody to press leaves out.
 */
interface PaneView {
  readonly frame: number
  readonly columns: number
  /** The rows of a docked body, which the footer sits at the bottom of; an inline frame fits the tree. */
  readonly rows?: number
  readonly openAgent?: (task: PaneTask) => void
}

/** The body width assumed when the surface does not say, and the narrowest the drawing lays out for. */
const DEFAULT_PANE_COLUMNS = 60
const MIN_PANE_COLUMNS = 30

/** The line the pane shows before its first model arrives. */
const LOADING_TEXT = `Loading the ${PANE_TITLE} dashboard...`

/** The footer: how to stop the work the pane shows. */
const FOOTER_TEXT = `/${STOP_COMMAND_NAME} stops every run`
/** What the footer leads with while a card can be pressed. */
const PRESS_HINT_TEXT = "Press a task to open its agent"

/** Cells a task row keeps for its icon and the gaps between its parts. */
const TASK_ROW_GAPS = 4
/** Cells a card's title line keeps for its spinner, its gaps and the card's border. */
const CARD_TITLE_GAPS = 10
/** How far a finished task's note sits under its row. */
const NOTE_INDENT = 2
/** Cells the bar's row keeps for the spaces before its counter and percentage. */
const BAR_GAPS = 3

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

/** A text section's rows, each marked and cut at the body's end by the surface, then its overflow line. */
function textRows(elements: ModElements, section: PaneSection): ModNode[] {
  const { Text } = elements
  const rows: ModNode[] = section.rows.map((row) => <Text wrap="truncate-end">{`· ${row}`}</Text>)
  if (section.overflow !== undefined) {
    rows.push(dimLine(elements, section.overflow))
  }
  return rows
}

/** The parts of `parts` a task has, joined as one dim detail. */
function detailOf(parts: readonly (string | undefined)[]): string {
  return parts.filter((part) => part !== undefined).join(" · ")
}

/**
 * A card's title line: a press on it opens the task's agent where the surface draws buttons and the task has an
 * agent, and it is a plain row otherwise. A surface finds a button again by its key after a redraw.
 */
function cardTitle(
  elements: ModElements,
  task: PaneTask,
  view: PaneView,
  title: readonly ModNode[],
): ModNode {
  const { Box, Text, Button } = elements
  const { openAgent } = view
  if (Button === undefined || openAgent === undefined || task.agentId === undefined) {
    return <Box flexDirection="row">{title}</Box>
  }
  return (
    <Button key={`task-${task.id}`} onPress={() => openAgent(task)}>
      <Text>{title}</Text>
    </Button>
  )
}

/**
 * A running task's card: its spinner, id and title in a border of its stage's color, then its stage,
 * note and model with the stage clock, then its track with the total clock and spend.
 */
function taskCard(elements: ModElements, task: PaneTask, view: PaneView): ModNode {
  const { Box, Text } = elements
  const stage = task.stage ?? ""
  const color = stageColor(stage)
  const detail = detailOf([task.note, task.model])
  const totals = detailOf([task.elapsed, task.tokens])
  const room = view.columns - task.id.length - CARD_TITLE_GAPS
  const track = stageTrack(stage).map((cell) => (
    <Text color={cell.color} dimColor={cell.dim}>{`${cell.text} `}</Text>
  ))
  return (
    <Box
      flexDirection="column"
      marginTop={1}
      paddingLeft={1}
      borderStyle="round"
      borderColor={color}
      borderDimColor={true}
    >
      {cardTitle(elements, task, view, [
        <Text color={color}>{`${spinnerFrame(view.frame)} `}</Text>,
        <Text weight="bold">{task.id}</Text>,
        <Text>{` ${truncate(task.title, room)}`}</Text>,
      ])}
      <Box flexDirection="row" justifyContent="space-between">
        <Text>
          <Text color={color} weight="bold">
            {stage}
          </Text>
          <Text dimColor={true} wrap="truncate-end">
            {detail && ` · ${detail}`}
          </Text>
        </Text>
        <Text dimColor={true}>{task.stageElapsed ?? ""}</Text>
      </Box>
      <Box flexDirection="row" justifyContent="space-between">
        <Text>{track}</Text>
        <Text dimColor={true}>{totals && `Σ ${totals}`}</Text>
      </Box>
    </Box>
  )
}

/** A waiting task's dim row. */
function waitingRow(elements: ModElements, task: PaneTask, view: PaneView): ModNode {
  const { Text } = elements
  const room = view.columns - task.id.length - TASK_ROW_GAPS
  return (
    <Text dimColor={true} wrap="truncate-end">
      {`${TASK_STYLES[task.status].icon} ${task.id} ${truncate(task.title, room)}`}
    </Text>
  )
}

/** A finished task's row: its icon, id and title, its run time and spend, then the note naming its failure. */
function finishedRow(elements: ModElements, task: PaneTask, view: PaneView): ModNode {
  const { Box, Text } = elements
  const { icon, color } = TASK_STYLES[task.status]
  const detail = detailOf([task.elapsed, task.tokens])
  const room = view.columns - task.id.length - detail.length - TASK_ROW_GAPS
  const rows: ModNode[] = [
    <Box flexDirection="row" justifyContent="space-between">
      <Text wrap="truncate-end">
        <Text color={color}>{`${icon} `}</Text>
        <Text weight="bold">{task.id}</Text>
        {` ${truncate(task.title, room)}`}
      </Text>
      <Text dimColor={true}>{detail}</Text>
    </Box>,
  ]
  if (task.note !== undefined) {
    rows.push(
      <Box paddingLeft={NOTE_INDENT}>
        <Text color={color} dimColor={true} wrap="truncate-end">
          {task.note}
        </Text>
      </Box>,
    )
  }
  return <Box flexDirection="column">{rows}</Box>
}

/** How each task group draws its rows. */
const GROUP_ROWS: Readonly<
  Record<TaskRowKind, (elements: ModElements, task: PaneTask, view: PaneView) => ModNode>
> = { card: taskCard, waiting: waitingRow, finished: finishedRow }

/** The progress bar with its counter and percentage, then the tally of every status. */
function progressRows(elements: ModElements, model: PaneModel, columns: number): ModNode {
  const { Box, Text } = elements
  const { counter, percent } = progressText(model.tally)
  const width = columns - counter.length - percent.length - BAR_GAPS
  const segments = progressBar(model.tally, width).map((segment) => {
    let cell = FILLED_CELL
    if (segment.empty) {
      cell = EMPTY_CELL
    }
    return (
      <Text color={segment.color} dimColor={segment.empty}>
        {cell.repeat(segment.cells)}
      </Text>
    )
  })
  const tally = TALLY_ORDER.filter((status) => tallyCount(model.tally, status) > 0).map(
    (status) => (
      <Text color={TASK_STYLES[status].color}>
        {`${TASK_STYLES[status].icon} ${tallyCount(model.tally, status)} `}
        <Text dimColor={true}>{TASK_STYLES[status].label}</Text>
      </Text>
    ),
  )
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="row">
        {segments}
        <Text weight="bold">{` ${counter}`}</Text>
        <Text dimColor={true}>{` ${percent}`}</Text>
      </Box>
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        {tally}
      </Box>
    </Box>
  )
}

/** The header: the pane's name and the run state, then the summary line and one line per live run. */
function headerRows(elements: ModElements, model: PaneModel, view: PaneView): ModNode {
  const { Box, Text } = elements
  const { mark = spinnerFrame(view.frame), label, color } = RUN_STATE_STYLES[model.state]
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" justifyContent="space-between">
        <Text weight="bold" color="claude">{`⬢ ${PANE_TITLE}`}</Text>
        <Text weight="bold" color={color}>
          {`${mark} ${label}`}
        </Text>
      </Box>
      {dimLine(elements, model.header)}
      {textRows(elements, model.runs)}
    </Box>
  )
}

/** The task groups that hold any task, then the line counting the tasks left out; the run's own cards lead. */
function taskSections(elements: ModElements, model: PaneModel, view: PaneView): ModNode[] {
  const runCards = model.tasks.rows
    .filter((task) => task.scope !== undefined)
    .map((task) => sectionBox(elements, task.id.toUpperCase(), 1, [taskCard(elements, task, view)]))
  const nodes = TASK_GROUPS.flatMap((group) => {
    const tasks = tasksWith(model.tasks.rows, group.statuses)
    if (tasks.length === 0) {
      return []
    }
    const rows = tasks.map((task) => GROUP_ROWS[group.row](elements, task, view))
    return [sectionBox(elements, group.title, tasks.length, rows)]
  })
  if (model.tasks.overflow !== undefined) {
    nodes.push(dimLine(elements, model.tasks.overflow))
  }
  return [...runCards, ...nodes]
}

/** A text section under its heading when it has rows or an empty text, else nothing. */
function textSection(elements: ModElements, title: string, section: PaneSection): ModNode[] {
  const rows = textRows(elements, section)
  if (section.empty !== undefined) {
    rows.push(dimLine(elements, section.empty))
  }
  if (rows.length === 0) {
    return []
  }
  return [sectionBox(elements, title, section.rows.length, rows)]
}

/** The pane's whole tree for one state, drawn with the element table of its render hook. */
function dashboardPaneTree(
  elements: ModElements,
  state: PaneState,
  view: PaneView = { frame: 0, columns: DEFAULT_PANE_COLUMNS },
): ModNode {
  const { Box, Text } = elements
  if (state === undefined) {
    return <Text dimColor={true}>{LOADING_TEXT}</Text>
  }
  if (typeof state === "string") {
    return <Text>{state}</Text>
  }
  const fitted = { ...view, columns: Math.max(MIN_PANE_COLUMNS, view.columns) }
  const nodes: ModNode[] = [headerRows(elements, state, fitted)]
  if (tallyTotal(state.tally) > 0) {
    nodes.push(progressRows(elements, state, fitted.columns))
  }
  nodes.push(
    ...taskSections(elements, state, fitted),
    ...textSection(elements, "PLANNING", state.planning),
    ...textSection(elements, "PLANS", state.plans),
    ...textSection(elements, "RECENT", state.events),
  )
  const running = tasksWith(state.tasks.rows, ["in_progress", "in_review"])
  const pressable = running.some((task) => task.agentId !== undefined)
  return (
    <Box flexDirection="column" minHeight={view.rows}>
      {nodes}
      <Box flexGrow={1} />
      <Box marginTop={1}>
        <Text dimColor={true} italic={true}>
          {(pressable && `${PRESS_HINT_TEXT} · ${FOOTER_TEXT}`) || FOOTER_TEXT}
        </Text>
      </Box>
    </Box>
  )
}

export type { PaneState, PaneView }
export { DEFAULT_PANE_COLUMNS, dashboardPaneTree, FOOTER_TEXT, LOADING_TEXT, PRESS_HINT_TEXT }
