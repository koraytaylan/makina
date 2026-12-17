import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import { retryEffect } from "@makina/core/nowAction.ts"
import { canOfferTaskRetry } from "@makina/core/taskRetryHistory.ts"
import { requestTaskRetry } from "@makina/core/taskRetryRequest.ts"
import { READABLE_TOAST_DURATION_MS } from "./tuiCommand.ts"
import type { DashboardReload, MakinaDashboardProps } from "./tuiDashboardModel.tsx"
import { startDashboardRun } from "./tuiDashboardRun.tsx"

/** A dashboard task retry being handled, with the reload that observes its effect. */
interface DashboardTaskRetry {
  props: MakinaDashboardProps
  plan: DashboardPlan
  task: DashboardTask
  reload: DashboardReload
}

/**
 * Whether a selected task row may be retried: a failed, non-gated task of a plan the dashboard
 * knows. The key binding enables itself from this, so a row that is not failed never runs one.
 */
function retryableTask(plan: DashboardPlan | undefined, task: DashboardTask | undefined): boolean {
  return plan !== undefined && task !== undefined && canOfferTaskRetry(plan, task)
}

/**
 * Retry one failed task with a fresh budget, after a confirmation. A live run takes the task back
 * into its task pool at once; with no run live, the run is resumed through the same
 * dashboard's normal run-session dispatch, which checks the requested retry again when it arrives. A task
 * the run does not know, one that has not failed, one its live run refuses to take back, and a
 * run that is live but can no longer take a task back are refused with a toast, retrying nothing.
 */
async function retryDashboardTask(options: DashboardTaskRetry): Promise<void> {
  const { props, plan, task, reload } = options
  const { slug } = plan
  const confirmed = await props.context.ui.dialog.confirm({
    title: `Retry ${task.id} of ${slug}?`,
    message: retryEffect(
      plan.tasks.filter((candidate) => candidate.status === "failed" && !candidate.gated).length,
    ),
    label: { confirm: "Retry it ✓", cancel: "Cancel" },
  })
  if (!confirmed) {
    return
  }
  const request = await requestTaskRetry(props.root, slug, task.id)
  if (request.kind === "refused") {
    props.context.ui.toast.show({
      title: "Could not retry task",
      message: request.text,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  if (request.kind === "retried") {
    props.context.ui.toast.show({
      title: "Task retry requested",
      message: request.text,
      variant: "success",
      duration: READABLE_TOAST_DURATION_MS,
    })
    await reload()
    return
  }
  ignoreRejection(startDashboardRun({ props, plan, reload, retryTask: task.id }))
}

export { retryableTask, retryDashboardTask }
