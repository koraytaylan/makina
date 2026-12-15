/** What the blocks of a plan's run share: the step it is at, its stop button, its left-out rows and its draft. */
import { canRequestStop } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import type { NowContext, NowDraft, NowGroup } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { leftEntries, leftRows, rowsSection } from "./nowViewSections.ts"
import type { NowAction, NowBlock, NowSection, NowStep } from "./nowViewTypes.ts"

/** The step a run is at: the final gates once its tasks are landed, else the tasks. */
function runStep(plan: DashboardPlan): NowStep {
  const phase = plan.checkpoint?.phase
  if (phase === "integrating" || phase === "review") {
    return "gates"
  }
  return "implement"
}

/** Whether the plan has an active request: its delivery was recorded and not seen closed. */
function hasRequest(plan: DashboardPlan): boolean {
  return plan.checkpoint?.delivery !== undefined && plan.checkpoint.delivery.closed !== true
}

/** The one stop button of a live run. */
function stopActions(plan: DashboardPlan): NowAction[] {
  if (!canRequestStop(plan)) {
    return []
  }
  return [{ kind: "stop", label: "stop", primary: false, plan: plan.slug }]
}

/** The left-out rows of a plan's item, when the plan has one. */
function leftSections(ctx: NowContext, owner: NowIntake | undefined): NowSection[] {
  if (owner === undefined) {
    return []
  }
  return rowsSection(
    "left-out",
    leftRows(leftEntries(owner, ctx.readings.get(owner.key)), owner.key),
  )
}

/** A block's draft with the plan's slug it shows. */
function draftOf(
  plan: DashboardPlan,
  group: NowGroup,
  block: Omit<NowBlock, "id">,
  at = 0,
): NowDraft {
  return { block: { id: plan.slug, ...block }, group, at, slugs: [plan.slug] }
}

export { draftOf, hasRequest, leftSections, runStep, stopActions }
