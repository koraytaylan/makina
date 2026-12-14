/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The dashboard pane's PLANS section: one table row per plan with its state's mark and color, its
 * name, and its status and progress lined up across the rows, the table's rows counted by the heading.
 * Where the surface draws buttons and the view handles a press, a row with an action ends in its
 * start, resume, stop or blocked button, and a press on a row's name opens the plan's documents.
 */

import { slugPattern } from "../../core/src/patterns.ts"
import type { ModElements, ModNode } from "./modTypes.js"
import {
  PLAN_ACTION_LABELS,
  PLAN_STYLES,
  type PlanColumns,
  planCells,
  planColumns,
  planName,
  planNameRoom,
} from "./panePlanDraw.ts"
import type { PanePlan, PanePlanAction, PanePlanIndex } from "./panePlanModel.ts"
import { dimLine, noteLine, sectionBox } from "./paneSectionView.tsx"

/** The line the plan section shows until the first rows of its plans arrive. */
const PLANS_LOADING_TEXT = "Loading plans..."

/** The button variant of each plan action; a stop and a blocked plan keep the surface's default. */
const PLAN_ACTION_VARIANTS: Readonly<Partial<Record<PanePlanAction, "primary">>> = {
  start: "primary",
  resume: "primary",
}

/** What a press on a plan row's button does. */
type PlanPress = (plan: PanePlan) => void

/** What a press on a plan row's name does: opens the plan's documents, by the plan's slug. */
type PlanOpen = (slug: string) => void

/** How the table's rows are laid out: its columns in a body `width` cells wide, and what a press on a row does. */
interface PlanTable {
  readonly columns: PlanColumns
  readonly width: number
  readonly press: PlanPress | undefined
  readonly open: PlanOpen | undefined
}

/** A row's button, or nothing for a row with no action or a drawing that draws no buttons. */
function actionButton(
  elements: ModElements,
  plan: PanePlan,
  press: PlanPress | undefined,
): ModNode[] {
  const { Button } = elements
  const { action } = plan
  if (Button === undefined || press === undefined || action === undefined) {
    return []
  }
  return [
    <Button
      key={`plan-${plan.slug}-${action}`}
      label={PLAN_ACTION_LABELS[action]}
      variant={PLAN_ACTION_VARIANTS[action]}
      onPress={() => press(plan)}
    />,
  ]
}

/** A row's name, a press on which opens the plan's documents where the surface draws buttons. */
function nameCell(
  elements: ModElements,
  plan: PanePlan,
  name: ModNode,
  open: PlanOpen | undefined,
) {
  const { Button } = elements
  if (Button === undefined || open === undefined || !slugPattern.test(plan.slug)) {
    return name
  }
  return (
    <Button key={`plan-name-${plan.slug}`} onPress={() => open(plan.slug)}>
      {name}
    </Button>
  )
}

/** The line under a plan that has dependencies: what it needs and what still waits on it. */
function dependencyNote(plan: PanePlan): string | undefined {
  const parts: string[] = []
  if (plan.needs !== undefined) {
    parts.push(`needs ${plan.needs}`)
  }
  if (plan.frees !== undefined) {
    parts.push(`unblocks ${plan.frees}`)
  }
  if (parts.length === 0) {
    return undefined
  }
  return parts.join("  ·  ")
}

/**
 * One plan's table row: its mark, bold slug and dim title, cut to the room the columns leave so they
 * stay whole, then its status in its state's color, the other columns and any button, with its note
 * under it.
 */
function planRow(elements: ModElements, plan: PanePlan, table: PlanTable): ModNode {
  const { Box, Text } = elements
  const { columns, width, press, open } = table
  const { icon, color } = PLAN_STYLES[plan.state]
  const { slug, title } = planName(plan, planNameRoom(columns, width))
  const { status, rest } = planCells(plan, columns)
  let cells: ModNode = (
    <Text>
      <Text color={color}>{status}</Text>
      <Text dimColor={true}>{rest}</Text>
    </Text>
  )
  const button = actionButton(elements, plan, press)
  if (button.length > 0) {
    cells = (
      <Box flexDirection="row">
        {cells}
        {button}
      </Box>
    )
  }
  const name = (
    <Text wrap="truncate-end">
      <Text color={color}>{`${icon} `}</Text>
      <Text weight="bold">{slug}</Text>
      <Text dimColor={true}>{title}</Text>
    </Text>
  )
  const rows: ModNode[] = [
    <Box flexDirection="row" justifyContent="space-between">
      {nameCell(elements, plan, name, open)}
      {cells}
    </Box>,
  ]
  if (plan.note !== undefined) {
    rows.push(noteLine(elements, color, plan.note))
  }
  const links = dependencyNote(plan)
  if (links !== undefined) {
    rows.push(noteLine(elements, color, links))
  }
  return <Box flexDirection="column">{rows}</Box>
}

/** Whether a drawing with `press` draws the rows' buttons: the surface must draw buttons too. */
function drawsPlanActions(elements: ModElements, press: PlanPress | undefined): boolean {
  return elements.Button !== undefined && press !== undefined
}

/** What a press on the PLANS section does: on a row's button, and on a row's name. */
interface PlanPresses {
  readonly press?: PlanPress
  readonly open?: PlanOpen
}

/**
 * The PLANS section, counting every plan: its table, or why it has no rows to show. A press on a
 * row's button runs `press`, and without it no row draws one; a press on a row's name runs `open`.
 */
function plansSection(
  elements: ModElements,
  plans: PanePlanIndex,
  width: number,
  { press, open }: PlanPresses = {},
): ModNode {
  let rows: ModNode[] = []
  if (plans.rows.length > 0) {
    const columns = planColumns(plans.rows, width, drawsPlanActions(elements, press))
    rows = plans.rows.map((plan) => planRow(elements, plan, { columns, width, press, open }))
  } else if (plans.total > 0) {
    rows = [dimLine(elements, PLANS_LOADING_TEXT)]
  } else if (plans.empty !== undefined) {
    rows = [dimLine(elements, plans.empty)]
  }
  return sectionBox(elements, "PLANS", plans.total, rows)
}

export type { PlanOpen, PlanPress, PlanPresses }
export { drawsPlanActions, PLANS_LOADING_TEXT, plansSection }
