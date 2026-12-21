/** What the blocks of a plan's run share: the step it is at, its stop button, its left-out rows and its draft. */
import { ACTIVE_RUN_PHASES } from "./checkpointTypes.ts"
import { canRequestStop, executionRunsTasks } from "./dashboardRun.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import type { NowContext, NowDraft, NowGroup } from "./nowViewContext.ts"
import type { NowIntake } from "./nowViewInputs.ts"
import { leftEntries, leftRows, rowsSection } from "./nowViewSections.ts"
import type { NowAction, NowBlock, NowSection, NowStep } from "./nowViewTypes.ts"
import { formatDuration } from "./progress.ts"

/** The step a run is at: landed, the final gates once its tasks are landed, else the tasks. */
function runStep(plan: DashboardPlan): NowStep {
  const phase = plan.checkpoint?.phase
  if (phase === "landed") {
    return "landed"
  }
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
  return repairStopActions(plan)
}

/**
 * The stop button of a repair a person started, whose plan rests: the repair holds a lock on the
 * plan, which is what a stop reaches, so the button is offered for as long as the repair is live.
 */
function repairStopActions(plan: DashboardPlan): NowAction[] {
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

/** The most recent completed verification work recorded by the live invocation. */
function verificationSection(plan: DashboardPlan): NowSection[] {
  const { checkpoint } = plan
  const totals = checkpoint?.verification
  if (
    !executionRunsTasks(plan.execution) ||
    checkpoint === undefined ||
    !ACTIVE_RUN_PHASES.has(checkpoint.phase) ||
    totals === undefined ||
    Object.values(totals).every((value) => value === 0)
  ) {
    return []
  }
  return rowsSection("verification", [
    {
      id: "verification:scans",
      mark: "done",
      label: `Checkout scans ${totals.scans} · ${formatDuration(totals.scanMs)}`,
      ...(totals.inputMs !== undefined &&
        totals.lookupMs !== undefined && {
          detail: `Inputs ${formatDuration(totals.inputMs)} · lookup ${formatDuration(totals.lookupMs)}`,
        }),
      actions: [],
    },
    {
      id: "verification:commands",
      mark: "done",
      label: `Gate commands ${totals.commands} · ${formatDuration(totals.commandMs)}`,
      detail: `Reused ${totals.reused} · slot wait ${formatDuration(totals.waitMs)}`,
      actions: [],
    },
  ])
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

export {
  draftOf,
  hasRequest,
  leftSections,
  repairStopActions,
  runStep,
  stopActions,
  verificationSection,
}
