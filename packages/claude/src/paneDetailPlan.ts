/**
 * What a plan's detail tab shows of its plan beside the documents: the label of its tab in the strip,
 * and the plan row the held list names for it, which gives the header its title and state. A plan the
 * held rows do not name has none. Pure, so the mod can load it.
 */

import { PLAN_NUMBER_WIDTH, planDirectoryPattern } from "../../core/src/patterns.ts"
import { truncate } from "./paneDraw.ts"
import type { PanePlan, PanePlanIndex } from "./panePlanModel.ts"

/** What a plan tab's label leads with, so it cannot be mistaken for a task's tab, which carries a task id alone. */
const PLAN_TAB_LABEL_LEAD = "plan"

/** Cells a plan tab's label keeps for a slug that carries no plan number. */
const PLAN_TAB_SLUG_CELLS = 12

/** What a plan's detail tab draws its header from. */
interface PaneDetailPlan {
  readonly slug: string
  /** The plan's row in the held list, undefined until the list names it. */
  readonly row?: PanePlan
}

/** The label of a plan's tab: its number when its slug leads with one, else the slug cut. */
function planTabLabel(slug: string): string {
  if (planDirectoryPattern.test(slug)) {
    return `${PLAN_TAB_LABEL_LEAD} ${slug.slice(0, PLAN_NUMBER_WIDTH)}`
  }
  return `${PLAN_TAB_LABEL_LEAD} ${truncate(slug, PLAN_TAB_SLUG_CELLS)}`
}

/** The header inputs of the plan `slug`, with its row when the held list names one. */
function detailPlanOf(plans: PanePlanIndex, slug: string): PaneDetailPlan {
  const row = plans.rows.find((listed) => listed.slug === slug)
  if (row === undefined) {
    return { slug }
  }
  return { slug, row }
}

export type { PaneDetailPlan }
export { detailPlanOf, planTabLabel }
