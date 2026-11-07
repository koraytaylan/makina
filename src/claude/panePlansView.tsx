/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */

/**
 * The dashboard pane's PLANS section: one table row per plan with its state's mark and color, its
 * name, and its status and progress lined up across the rows, the table's rows counted by the heading.
 */

import type { ModElements, ModNode } from "./modTypes.js"
import {
  PLAN_STYLES,
  type PlanColumns,
  planCells,
  planColumns,
  planName,
  planNameRoom,
} from "./panePlanDraw.ts"
import type { PanePlan, PanePlanIndex } from "./panePlanModel.ts"
import { dimLine, noteLine, sectionBox } from "./paneSectionView.tsx"

/** The line the plan section shows until the first rows of its plans arrive. */
const PLANS_LOADING_TEXT = "Loading plans..."

/**
 * One plan's table row: its mark, bold slug and dim title, cut to the room the columns leave so they
 * stay whole, then its status in its state's color and the other columns, with its note under it.
 */
function planRow(
  elements: ModElements,
  plan: PanePlan,
  columns: PlanColumns,
  width: number,
): ModNode {
  const { Box, Text } = elements
  const { icon, color } = PLAN_STYLES[plan.state]
  const { slug, title } = planName(plan, planNameRoom(columns, width))
  const { status, rest } = planCells(plan, columns)
  const rows: ModNode[] = [
    <Box flexDirection="row" justifyContent="space-between">
      <Text wrap="truncate-end">
        <Text color={color}>{`${icon} `}</Text>
        <Text weight="bold">{slug}</Text>
        <Text dimColor={true}>{title}</Text>
      </Text>
      <Text>
        <Text color={color}>{status}</Text>
        <Text dimColor={true}>{rest}</Text>
      </Text>
    </Box>,
  ]
  if (plan.note !== undefined) {
    rows.push(noteLine(elements, color, plan.note))
  }
  return <Box flexDirection="column">{rows}</Box>
}

/** The PLANS section, counting every plan: its table, or why it has no rows to show. */
function plansSection(elements: ModElements, plans: PanePlanIndex, width: number): ModNode {
  let rows: ModNode[] = []
  if (plans.rows.length > 0) {
    const columns = planColumns(plans.rows, width)
    rows = plans.rows.map((plan) => planRow(elements, plan, columns, width))
  } else if (plans.total > 0) {
    rows = [dimLine(elements, PLANS_LOADING_TEXT)]
  } else if (plans.empty !== undefined) {
    rows = [dimLine(elements, plans.empty)]
  }
  return sectionBox(elements, "PLANS", plans.total, rows)
}

export { PLANS_LOADING_TEXT, plansSection }
