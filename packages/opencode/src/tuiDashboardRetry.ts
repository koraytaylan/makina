import { runIsStoppable } from "@makina/core/checkpointLock.ts"
import { loadDashboardPlans } from "@makina/core/dashboard.ts"
import type { DashboardPlan, DashboardTask } from "@makina/core/dashboardTypes.ts"
import { retryLiveTask } from "@makina/core/liveTaskRetry.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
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

/** Whether the plan's saved run records `task` as failed, which a resume retries. */
async function savedTaskFailed(root: string, slug: string, taskId: string): Promise<boolean> {
  const plan = (await loadDashboardPlans(root)).find((candidate) => candidate.slug === slug)
  return plan?.tasks.some((task) => task.id === taskId && task.status === "failed") === true
}

/**
 * Whether a selected task row may be retried: a failed, non-gated task of a plan the dashboard
 * knows. The key binding enables itself from this, so a row that is not failed never runs one.
 */
function retryableTask(plan: DashboardPlan | undefined, task: DashboardTask | undefined): boolean {
  return task !== undefined && task.status === "failed" && task.gated !== true && plan !== undefined
}

/**
 * Retry one failed task with a fresh budget, after a confirmation. A live run takes the task back
 * into its task pool at once; with no run live, the run is resumed through the same
 * `/makina-implement` the dashboard's run action sends, which retries every failed task. A task
 * the run does not know, one that has not failed, and a run that is live but can no longer take
 * a task back are refused with a toast, retrying nothing.
 */
async function retryDashboardTask(options: DashboardTaskRetry): Promise<void> {
  const { props, plan, task, reload } = options
  const { slug } = plan
  const confirmed = await props.context.ui.dialog.confirm({
    title: `Retry ${task.id} of ${slug}?`,
    message:
      "The failed task retries with a fresh budget: inside its live run while that run can still take it back, else by resuming the run, which retries every failed task.",
    label: { confirm: "Retry it ✓", cancel: "Cancel" },
  })
  if (!confirmed) {
    return
  }
  const root = props.root
  const outcome = await retryLiveTask(root, slug, task.id)
  if (outcome === "retried") {
    props.context.ui.toast.show({
      title: "Task retry requested",
      message: `Retrying ${task.id} of ${slug} in its live run with a fresh budget.`,
      variant: "success",
      duration: READABLE_TOAST_DURATION_MS,
    })
    await reload()
    return
  }
  if (outcome === "unknown-task") {
    props.context.ui.toast.show({
      title: "Could not retry task",
      message: `${slug} has no task ${task.id} that its run runs.`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  if (outcome === "not-failed") {
    props.context.ui.toast.show({
      title: "Could not retry task",
      message: `Task ${task.id} of ${slug} has not failed in its live run; nothing was retried.`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  if (await runIsStoppable(root, slug)) {
    props.context.ui.toast.show({
      title: "Could not retry task",
      message: `The run of ${slug} is stopping or past its task stage; retry ${task.id} once it has ended.`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  if (!(await savedTaskFailed(root, slug, task.id))) {
    props.context.ui.toast.show({
      title: "Could not retry task",
      message: `Task ${task.id} of ${slug} has not failed; nothing was retried.`,
      variant: "error",
      duration: READABLE_TOAST_DURATION_MS,
    })
    return
  }
  // No live run can take the task back, so resume the run; the dashboard's own run action
  // sends the same command to the same session.
  ignoreRejection(startDashboardRun({ props, plan, reload }))
}

export type { DashboardTaskRetry }
export { retryableTask, retryDashboardTask }
