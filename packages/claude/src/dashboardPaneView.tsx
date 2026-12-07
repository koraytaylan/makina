/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The drawing of the dashboard pane (P5-D1, P5-D7): the mod's ui.render hook for the Pane component
 * returns this tree, built from the element table the platform hands the hook. The tree shows a
 * header with the run state (a spinner while work runs, advanced by the refresh tick), a progress
 * bar and tally of the live runs' tasks, a colored card per running task with its stage, clocks and
 * six-cell track, the WAITING and DONE task rows, the PLANNING and RECENT sections, the PLANS table of
 * every plan with its start, resume or stop buttons, and a footer naming the stop command and the
 * presses the pane offers. PLANS is the one section with no row cap: at rest it sits right under the
 * header, and while work runs it comes last, so it never pushes the work out of sight; a body taller
 * than its room scrolls under the surface's control. Before the first model arrives, or when reading it failed, the tree shows that
 * state in one line instead.
 */

import { STOP_COMMAND_NAME } from "../../core/src/commandText.ts"
import {
  RUN_TASK_BAR_EMPTY_CELL,
  RUN_TASK_BAR_FILLED_CELL,
  RUN_TASK_GROUPS,
  RUN_TASK_TALLY_ORDER,
  type RunTaskRowKind,
  runTaskProgressText,
  runTaskSpinnerFrame,
  runTaskTallyCount,
  runTaskTallyTotal,
} from "../../core/src/runTaskView.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import { detailBody, PANE_OVERVIEW_TAB, type PaneDetail, tabStrip } from "./paneDetailView.tsx"
import {
  detailOf,
  logLineStyle,
  progressBar,
  RUN_STATE_STYLES,
  stageColor,
  stageTrack,
  TASK_STYLES,
  tasksWith,
  truncate,
} from "./paneDraw.ts"
import type { PaneLogLine } from "./paneLog.ts"
import { PANE_TITLE, type PaneModel, type PaneSection, type PaneTask } from "./paneModel.ts"
import { drawsPlanActions, type PlanPress, plansSection } from "./panePlansView.tsx"
import {
  drawsRetry,
  RETRY_PRESS_HINT_TEXT,
  retryButton,
  retryRoom,
  type TaskRetryPress,
} from "./paneRetryView.tsx"
import { dimLine, noteLine, sectionBox } from "./paneSectionView.tsx"

/** What the pane holds: its model, the line naming why no model is shown, or nothing yet. */
type PaneState = PaneModel | string | undefined

/**
 * How the pane is drawn this time: the refresh tick's count, the body's width in cells, and what a press on a
 * card's agent or a plan row's button does, which a drawing with nobody to press leaves out.
 */
interface PaneView {
  readonly frame: number
  readonly columns: number
  /** The rows of a docked body, which the footer sits at the bottom of; an inline frame fits the tree. */
  readonly rows?: number
  readonly openAgent?: (task: PaneTask) => void
  /** Opens a task's detail tab on a press on its row. */
  readonly openDetail?: (task: PaneTask) => void
  /** The detail tabs open and the active one, when a detail is open. */
  readonly detail?: PaneDetail
  readonly planAction?: PlanPress
  readonly retryTask?: TaskRetryPress
}

/** The body width assumed when the surface does not say, and the narrowest the drawing lays out for. */
const DEFAULT_PANE_COLUMNS = 60
const MIN_PANE_COLUMNS = 30

/** The line the pane shows before its first model arrives. */
const LOADING_TEXT = `Loading the ${PANE_TITLE} dashboard...`

/** The footer: how to stop the work the pane shows. */
const FOOTER_TEXT = `/${STOP_COMMAND_NAME} stops every run`
/** What the footer leads with while a task row can be pressed. */
const PRESS_HINT_TEXT = "Press a task to open its detail"
/** What the footer leads with while a plan row draws a button. */
const PLAN_PRESS_HINT_TEXT = "Press start or stop on a plan"

/** Cells a task row keeps for its icon and the gaps between its parts. */
const TASK_ROW_GAPS = 4
/** Cells a card's title line keeps for its spinner, its gaps and the card's border. */
const CARD_TITLE_GAPS = 10
/** Cells the bar's row keeps for the spaces before its counter and percentage. */
const BAR_GAPS = 3

/** A text section's rows, each marked and cut at the body's end by the surface, then its overflow line. */
function textRows(elements: ModElements, section: PaneSection): ModNode[] {
  const { Text } = elements
  const rows: ModNode[] = section.rows.map((row) => <Text wrap="truncate-end">{`· ${row}`}</Text>)
  if (section.overflow !== undefined) {
    rows.push(dimLine(elements, section.overflow))
  }
  return rows
}

/**
 * A task's title segment: a press on it opens the task's detail where the surface draws buttons, the pane
 * offers the press and the task names its plan, and it is a plain row otherwise. A surface finds a button
 * again by its key after a redraw.
 */
function pressableTitle(
  elements: ModElements,
  task: PaneTask,
  view: PaneView,
  title: readonly ModNode[],
): ModNode {
  const { Box, Text, Button } = elements
  const { openDetail } = view
  if (Button === undefined || openDetail === undefined || task.plan === undefined) {
    return <Box flexDirection="row">{title}</Box>
  }
  return (
    <Button key={`task-${task.id}`} onPress={() => openDetail(task)}>
      <Text>{title}</Text>
    </Button>
  )
}

/** A card's log lines, each a colored glyph and its text, the newest last. */
function logRows(elements: ModElements, log: readonly PaneLogLine[]): ModNode[] {
  const { Box, Text } = elements
  const rows: ModNode[] = []
  for (const line of log) {
    const style = logLineStyle(line.kind)
    rows.push(
      <Box flexDirection="row">
        <Text color={style.color}>{`${style.glyph} `}</Text>
        <Text color={style.color} dimColor={line.kind === "output"} wrap="truncate-end">
          {line.text}
        </Text>
      </Box>,
    )
  }
  return rows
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
      {pressableTitle(elements, task, view, [
        <Text color={color}>{`${runTaskSpinnerFrame(view.frame)} `}</Text>,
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
      {logRows(elements, task.log ?? [])}
    </Box>
  )
}

/** A waiting task's dim row. */
function waitingRow(elements: ModElements, task: PaneTask, view: PaneView): ModNode {
  const { Text } = elements
  const room = view.columns - task.id.length - TASK_ROW_GAPS
  return pressableTitle(elements, task, view, [
    <Text dimColor={true} wrap="truncate-end">
      {`${TASK_STYLES[task.status].icon} ${task.id} ${truncate(task.title, room)}`}
    </Text>,
  ])
}

/**
 * A finished task's row: its icon, id and title, its run time and spend and a failed task's retry
 * button, then the note naming its failure.
 */
function finishedRow(elements: ModElements, task: PaneTask, view: PaneView): ModNode {
  const { Box, Text } = elements
  const { icon, color } = TASK_STYLES[task.status]
  const detail = detailOf([task.elapsed, task.tokens])
  const button = retryButton(elements, task, view.retryTask)
  const room = view.columns - task.id.length - detail.length - TASK_ROW_GAPS - retryRoom(button)
  const rows: ModNode[] = [
    <Box flexDirection="row" justifyContent="space-between">
      {pressableTitle(elements, task, view, [
        <Text color={color}>{`${icon} `}</Text>,
        <Text weight="bold">{task.id}</Text>,
        <Text>{` ${truncate(task.title, room)}`}</Text>,
      ])}
      <Box flexDirection="row">
        <Text dimColor={true}>{detail}</Text>
        {button}
      </Box>
    </Box>,
  ]
  if (task.note !== undefined) {
    rows.push(noteLine(elements, color, task.note))
  }
  return <Box flexDirection="column">{rows}</Box>
}

/** How each task group draws its rows. */
const GROUP_ROWS: Readonly<
  Record<RunTaskRowKind, (elements: ModElements, task: PaneTask, view: PaneView) => ModNode>
> = { card: taskCard, waiting: waitingRow, finished: finishedRow }

/** The progress bar with its counter and percentage, then the tally of every status. */
function progressRows(elements: ModElements, model: PaneModel, columns: number): ModNode {
  const { Box, Text } = elements
  const { counter, percent } = runTaskProgressText(model.tally)
  const width = columns - counter.length - percent.length - BAR_GAPS
  const segments = progressBar(model.tally, width).map((segment) => {
    let cell = RUN_TASK_BAR_FILLED_CELL
    if (segment.empty) {
      cell = RUN_TASK_BAR_EMPTY_CELL
    }
    return (
      <Text color={segment.color} dimColor={segment.empty}>
        {cell.repeat(segment.cells)}
      </Text>
    )
  })
  const tally = RUN_TASK_TALLY_ORDER.filter(
    (status) => runTaskTallyCount(model.tally, status) > 0,
  ).map((status) => (
    <Text color={TASK_STYLES[status].color}>
      {`${TASK_STYLES[status].icon} ${runTaskTallyCount(model.tally, status)} `}
      <Text dimColor={true}>{TASK_STYLES[status].label}</Text>
    </Text>
  ))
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

/** The header: the pane's name and the run state, then the summary line. */
function headerRows(elements: ModElements, model: PaneModel, view: PaneView): ModNode {
  const { Box, Text } = elements
  const { mark = runTaskSpinnerFrame(view.frame), label, color } = RUN_STATE_STYLES[model.state]
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" justifyContent="space-between">
        <Text weight="bold" color="claude">{`⬢ ${PANE_TITLE}`}</Text>
        <Text weight="bold" color={color}>
          {`${mark} ${label}`}
        </Text>
      </Box>
      {dimLine(elements, model.header)}
    </Box>
  )
}

/** The task groups that hold any task, then the line counting the tasks left out; the run's own cards lead. */
function taskSections(elements: ModElements, model: PaneModel, view: PaneView): ModNode[] {
  const runCards = model.tasks.rows
    .filter((task) => task.scope !== undefined)
    .map((task) => sectionBox(elements, task.id.toUpperCase(), 1, [taskCard(elements, task, view)]))
  const nodes = RUN_TASK_GROUPS.flatMap((group) => {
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

/** A text section under its heading when it has rows, else nothing. */
function textSection(elements: ModElements, title: string, section: PaneSection): ModNode[] {
  const rows = textRows(elements, section)
  if (rows.length === 0) {
    return []
  }
  return [sectionBox(elements, title, section.rows.length, rows)]
}

/** The tracker's work under a heading naming the tracker and its selection, when the settings name one. */
function trackerWork(elements: ModElements, model: PaneModel): ModNode[] {
  if (model.work.title === "") {
    return []
  }
  return textSection(elements, `WORK · ${model.work.title}`.toUpperCase(), model.work)
}

/** The sections of the work under way, in the pane's order. */
function workSections(elements: ModElements, model: PaneModel, view: PaneView): ModNode[] {
  const nodes: ModNode[] = []
  if (runTaskTallyTotal(model.tally) > 0) {
    nodes.push(progressRows(elements, model, view.columns))
  }
  nodes.push(
    ...textSection(elements, "PHASE", model.phases),
    ...taskSections(elements, model, view),
    ...textSection(elements, "PLANNING", model.planning),
    ...trackerWork(elements, model),
    ...textSection(elements, "RECENT", model.events),
  )
  return nodes
}

/** The run tab's body: the header, the work under way and the plans, in the order the run state asks for. */
function overviewNodes(elements: ModElements, state: PaneModel, view: PaneView): ModNode[] {
  const plans = plansSection(elements, state.plans, view.columns, view.planAction)
  const work = workSections(elements, state, view)
  const header = headerRows(elements, state, view)
  if (state.state === "running" || state.state === "stopping") {
    return [header, ...work, plans]
  }
  return [header, plans, ...work]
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
  const nodes: ModNode[] = []
  if (view.detail !== undefined) {
    nodes.push(...tabStrip(elements, view.detail))
  }
  if (view.detail !== undefined && view.detail.active !== PANE_OVERVIEW_TAB) {
    nodes.push(detailBody(elements, view.detail, view.openAgent))
  } else {
    nodes.push(...overviewNodes(elements, state, fitted))
  }
  return (
    <Box flexDirection="column" minHeight={view.rows}>
      {nodes}
      <Box flexGrow={1} />
      <Box marginTop={1}>
        <Text dimColor={true} italic={true}>
          {footerText(elements, state, view)}
        </Text>
      </Box>
    </Box>
  )
}

/** The footer: the presses the drawing offers, a card's then a plan row's, then the stop command. */
function footerText(elements: ModElements, model: PaneModel, view: PaneView): string {
  const hints: string[] = []
  const pressable =
    elements.Button !== undefined &&
    view.openDetail !== undefined &&
    model.tasks.rows.some((task) => task.plan !== undefined)
  if (pressable) {
    hints.push(PRESS_HINT_TEXT)
  }
  if (
    drawsPlanActions(elements, view.planAction) &&
    model.plans.rows.some((plan) => plan.action !== undefined)
  ) {
    hints.push(PLAN_PRESS_HINT_TEXT)
  }
  if (model.tasks.rows.some((task) => drawsRetry(elements, task, view.retryTask))) {
    hints.push(RETRY_PRESS_HINT_TEXT)
  }
  return [...hints, FOOTER_TEXT].join(" · ")
}

export type { PaneState, PaneView }
export {
  DEFAULT_PANE_COLUMNS,
  dashboardPaneTree,
  FOOTER_TEXT,
  LOADING_TEXT,
  PLAN_PRESS_HINT_TEXT,
  PRESS_HINT_TEXT,
}
