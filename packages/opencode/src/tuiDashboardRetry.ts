import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { retryEffect } from "@makina/core/nowAction.ts"
import { canOfferTaskRetry } from "@makina/core/taskRetryHistory.ts"
import type { MakinaDashboardProps } from "./tuiDashboardModel.tsx"

/**
 * Whether a selected task row may be retried: a failed, non-gated task of a plan the dashboard
 * knows. The key binding enables itself from this, so a row that is not failed never runs one.
 */
function retryableTask(plan: DashboardPlan | undefined, task: DashboardTask | undefined): boolean {
  return plan !== undefined && task !== undefined && canOfferTaskRetry(plan, task)
}

/** The server checks which retry is possible when the confirmed command arrives. */
async function confirmTaskRetry(
  props: MakinaDashboardProps,
  plan: DashboardPlan,
  task: string,
): Promise<boolean> {
  const confirmed = await props.context.ui.dialog.confirm({
    title: `Retry ${task} of ${plan.slug}?`,
    message: retryEffect(
      plan.tasks.filter((candidate) => candidate.status === "failed" && !candidate.gated).length,
    ),
    label: { confirm: "Retry it ✓", cancel: "Cancel" },
  })
  return confirmed === true
}

export { confirmTaskRetry, retryableTask }
