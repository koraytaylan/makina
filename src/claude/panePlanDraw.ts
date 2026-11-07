/**
 * What the dashboard pane's plan table draws, as plain values: each plan state's mark and color, the
 * columns that line the rows up, and the cut of a plan's name. Pure, so the mod can load it and the
 * arithmetic is tested without a surface.
 */

import { detailOf, type StatusStyle, SUBTLE_COLOR, truncate } from "./paneDraw.ts"
import type { PanePlan, PanePlanState } from "./panePlanModel.ts"

/** Cells a plan row keeps for its icon. */
const PLAN_ICON_CELLS = 2
/** What separates a plan row's name and columns. */
const PLAN_COLUMN_GAP = "  "
/** The share of a row its name must keep for the table to show its run time and spend. */
const PLAN_NAME_SHARE = 0.5
/** Fewest cells a plan's name is cut to, which still show its number; the surface cuts a row wider than its body. */
const MIN_PLAN_NAME_CELLS = 8

/** A plan row's mark and color per plan state. */
const PLAN_STYLES: Readonly<Record<PanePlanState, Pick<StatusStyle, "icon" | "color">>> = {
  running: { icon: "●", color: "suggestion" },
  stopping: { icon: "◼", color: "warning" },
  done: { icon: "✓", color: "success" },
  failed: { icon: "✗", color: "error" },
  stopped: { icon: "⏸", color: "warning" },
  waiting: { icon: "○", color: SUBTLE_COLOR },
  pending: { icon: "◇", color: "planMode" },
  unknown: { icon: "?", color: "warning" },
}

/** The cells of the plan table's columns; a column of zero cells is not drawn. */
interface PlanColumns {
  readonly status: number
  readonly progress: number
  readonly detail: number
}

/** The longest of `texts` in characters. */
function widestOf(texts: readonly string[]): number {
  return texts.reduce((widest, text) => Math.max(widest, text.length), 0)
}

/** A plan row's run time and spend. */
function planDetail(plan: PanePlan): string {
  return detailOf([plan.elapsed, plan.tokens])
}

/** The cells a row of the table keeps for its plan's name in a body `width` cells wide. */
function planNameRoom(columns: PlanColumns, width: number): number {
  const right = [columns.progress, columns.detail]
    .filter((cells) => cells > 0)
    .reduce((sum, cells) => sum + PLAN_COLUMN_GAP.length + cells, columns.status)
  return width - PLAN_ICON_CELLS - PLAN_COLUMN_GAP.length - right
}

/**
 * The table's columns, each as wide as its widest row, so the rows line up. The run time and spend
 * show for the whole table or not at all, and only while every row keeps its share for its name.
 */
function planColumns(plans: readonly PanePlan[], width: number): PlanColumns {
  const columns = {
    status: widestOf(plans.map((plan) => plan.status)),
    progress: widestOf(plans.map((plan) => plan.progress ?? "")),
    detail: widestOf(plans.map(planDetail)),
  }
  if (planNameRoom(columns, width) >= width * PLAN_NAME_SHARE) {
    return columns
  }
  return { ...columns, detail: 0 }
}

/** A plan's slug and title cut to `room` cells, slug first; the title leads with its gap and may be empty. */
function planName(plan: PanePlan, room: number): { slug: string; title: string } {
  const cells = Math.max(MIN_PLAN_NAME_CELLS, room)
  const slug = truncate(plan.slug, cells)
  if (plan.title === undefined) {
    return { slug, title: "" }
  }
  return { slug, title: truncate(` ${plan.title}`, cells - slug.length) }
}

/** A plan's right side padded to the table's columns: its status, then the rest with their gaps. */
function planCells(plan: PanePlan, columns: PlanColumns): { status: string; rest: string } {
  const rest: string[] = []
  if (columns.progress > 0) {
    rest.push((plan.progress ?? "").padStart(columns.progress))
  }
  if (columns.detail > 0) {
    rest.push(planDetail(plan).padStart(columns.detail))
  }
  return {
    status: plan.status.padEnd(columns.status),
    rest: rest.map((cell) => `${PLAN_COLUMN_GAP}${cell}`).join(""),
  }
}

export type { PlanColumns }
export { PLAN_STYLES, planCells, planColumns, planName, planNameRoom }
