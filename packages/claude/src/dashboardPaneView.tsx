/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The drawing of the dashboard pane: the mod's ui.render hook for the Pane component returns this tree,
 * built from the element table the platform hands the hook. The tree shows a header with the product
 * name and the view's state word (a spinner while work runs, advanced by the refresh tick), the tab strip
 * (`Now`, `Plans N`, `Queue N`, then the open task details), and the active tab's body: the Now view of
 * the work under way (`paneNowView.tsx`), the PLANS table with its start, resume and stop buttons, the
 * tracker's Queue, or a task's detail. A footer names what the person may press or type next. Before the
 * first model arrives, or when reading it failed, the tree shows that state in one line instead.
 */

import { STOP_COMMAND_NAME, STOP_EVERY_RUN_TEXT } from "../../core/src/commandText.ts"
import { displayWidth } from "../../core/src/displayWidth.ts"
import type { NowAction } from "../../core/src/nowViewTypes.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import type { PaneDetailTask } from "./paneDetailTask.ts"
import {
  detailBody,
  PANE_NOW_TAB,
  PANE_PLANS_TAB,
  PANE_QUEUE_TAB,
  type PaneDetail,
  type PaneDetailTab,
  tabStrip,
} from "./paneDetailView.tsx"
import { PANE_TITLE } from "./paneModel.ts"
import type { PaneNow } from "./paneNowAssemble.ts"
import type { NowDraw, NowTaskRef } from "./paneNowButtons.tsx"
import { stateMark } from "./paneNowDraw.ts"
import { nowNodes } from "./paneNowView.tsx"
import type { PanePlanIndex } from "./panePlanModel.ts"
import { drawsPlanActions, type PlanPress, plansSection } from "./panePlansView.tsx"
import { queueNodes } from "./paneQueueView.tsx"

/** What the pane holds once it has read: the Now view with its queue, and the index of the plans with every row. */
interface PaneShown {
  readonly now: PaneNow
  readonly plans: PanePlanIndex
}

/** What the pane holds: what it read, the line naming why nothing is shown, or nothing yet. */
type PaneState = PaneShown | string | undefined

/**
 * How the pane is drawn this time: the refresh tick's count, the body's width in cells, and what a press
 * on an action, a card, an agent button or a plan row's button does, which a drawing with nobody to press
 * leaves out.
 */
interface PaneView {
  readonly frame: number
  readonly columns: number
  /** The rows of a docked body, which the footer sits at the bottom of; an inline frame fits the tree. */
  readonly rows?: number
  readonly openAgent?: (task: PaneDetailTask) => void
  /** Opens a task's detail tab on a press on its card or row. */
  readonly openDetail?: (ref: NowTaskRef) => void
  /** The tab strip's presses, the detail tabs open and the active tab; a drawing with nobody to press leaves it out. */
  readonly detail?: PaneDetail
  readonly planAction?: PlanPress
  /** Opens a plan's documents in a tab on a press on its row's name. */
  readonly openPlan?: (slug: string) => void
  /** Runs one action of a card, a row or a block of the Now view. */
  readonly action?: (action: NowAction) => void
}

/** The body width assumed when the surface does not say, and the narrowest the drawing lays out for. */
const DEFAULT_PANE_COLUMNS = 60
const MIN_PANE_COLUMNS = 30

/** The line the pane shows before its first model arrives. */
const LOADING_TEXT = `Loading the ${PANE_TITLE} dashboard...`

/** The footer's tail while anything is under way: how to stop it. */
const FOOTER_TEXT = STOP_EVERY_RUN_TEXT
/** What the footer leads with while a plan row draws a button. */
const PLAN_PRESS_HINT_TEXT = "Press start or stop on a plan"

/** The tabs that are always there: the Plans and Queue tabs carry their counts, and no Queue tab without a tracker. */
function fixedTabs(now: PaneNow): PaneDetailTab[] {
  const { counts } = now.view
  const tabs: PaneDetailTab[] = [
    { key: PANE_NOW_TAB, label: "Now", closable: false },
    { key: PANE_PLANS_TAB, label: `Plans ${counts.plans}`, closable: false },
  ]
  if (counts.items !== undefined) {
    let label = `Queue ${counts.items}`
    if (now.queue.nextPage !== undefined) {
      label += "+"
    }
    tabs.push({ key: PANE_QUEUE_TAB, label, closable: false })
  }
  return tabs
}

/** The header: the product name at the left, the view's state word at the right in its tone. */
function headerRow(elements: ModElements, shown: PaneShown, frame: number): ModNode {
  const { Box, Text } = elements
  const { view } = shown.now
  const failed = view.band?.tone === "failed"
  const { mark, color } = stateMark(view.state, failed, frame)
  return (
    <Box flexDirection="row" justifyContent="space-between">
      <Text weight="bold" color="claude">{`⬢ ${PANE_TITLE}`}</Text>
      <Text weight="bold" color={color}>
        {`${mark} ${view.state}`}
      </Text>
    </Box>
  )
}

/** The active tab: a detail's, else a fixed tab; a Queue tab with no tracker falls back to Now. */
function activeTab(shown: PaneShown, view: PaneView): string {
  const active = view.detail?.active ?? PANE_NOW_TAB
  if (active === PANE_QUEUE_TAB && shown.now.view.counts.items === undefined) {
    return PANE_NOW_TAB
  }
  return active
}

/** The body of the active tab. */
function bodyNodes(
  elements: ModElements,
  shown: PaneShown,
  view: PaneView,
  active: string,
): ModNode[] {
  const draw: NowDraw = {
    elements,
    frame: view.frame,
    columns: Math.max(MIN_PANE_COLUMNS, view.columns),
    press: view.action,
    openDetail: view.openDetail,
  }
  if (active === PANE_PLANS_TAB) {
    return [
      plansSection(elements, shown.plans, draw.columns, {
        press: view.planAction,
        open: view.openPlan,
      }),
    ]
  }
  if (active === PANE_QUEUE_TAB) {
    return queueNodes(elements, shown.now.queue, draw.columns)
  }
  if (active === PANE_NOW_TAB || view.detail === undefined) {
    return nowNodes(draw, shown.now.view)
  }
  return [detailBody(elements, view.detail, view.openAgent)]
}

/** The states of the view in which work is running, which is when the footer says how to stop it. */
const RUNNING_STATES: readonly string[] = ["working", "repairing"]

/**
 * The footer: the view's own hint, what the plan buttons offer, then how to stop the work while any is
 * running. One line where it fits the width, else a line for each part, so a narrow pane cuts neither.
 */
function footerLines(
  elements: ModElements,
  shown: PaneShown,
  view: PaneView,
  active: string,
): string[] {
  const { hint, state } = shown.now.view
  const parts: string[] = []
  if (active === PANE_PLANS_TAB) {
    if (
      drawsPlanActions(elements, view.planAction) &&
      shown.plans.rows.some((plan) => plan.action !== undefined)
    ) {
      parts.push(PLAN_PRESS_HINT_TEXT)
    }
  } else if (active === PANE_NOW_TAB && hint !== "") {
    parts.push(hint)
  }
  // A hint of the view that already says how to stop is not followed by the same words.
  const said = active === PANE_NOW_TAB && hint.includes(`/${STOP_COMMAND_NAME}`)
  if (RUNNING_STATES.includes(state) && !said) {
    parts.push(FOOTER_TEXT)
  }
  if (parts.length === 0) {
    return []
  }
  const line = parts.join(" · ")
  if (displayWidth(line) <= view.columns) {
    return [line]
  }
  return parts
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
  const active = activeTab(state, view)
  const tabs = [...fixedTabs(state.now), ...(view.detail?.tabs ?? [])]
  const strip = { active, onSelect: view.detail?.onSelect, onClose: view.detail?.onClose }
  const footer = footerLines(elements, state, view, active).map((line) => (
    <Text dimColor={true} italic={true} wrap="truncate-end">
      {line}
    </Text>
  ))
  const base = [
    headerRow(elements, state, view.frame),
    tabStrip(elements, tabs, strip),
    bodyNodes(elements, state, view, active),
  ]
  if (footer.length > 0) {
    base.push(
      <Box flexGrow={1} />,
      <Box flexDirection="column" marginTop={1}>
        {footer}
      </Box>,
    )
  }
  return (
    <Box flexDirection="column" minHeight={view.rows}>
      {base}
    </Box>
  )
}

export type { PaneShown, PaneState, PaneView }
export { DEFAULT_PANE_COLUMNS, dashboardPaneTree, FOOTER_TEXT, PLAN_PRESS_HINT_TEXT }
