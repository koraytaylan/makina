/**
 * The host phase of a live run, for the OpenCode run panel: what the host itself is
 * doing when no task is being worked. A run whose tasks are all landed still runs its
 * final plan gates for many minutes, and a failed run is repaired for longer; without
 * this the panel shows every task done under a header that says running. Pure: the
 * panel reads the plan and its activity record and draws what this returns.
 */
import type { DashboardPlan } from "../dashboardTypes.ts"
import { type FactoryActivity, formatDuration, formatRemaining } from "../progress.ts"

/** What a phase means for its color: host work, a repair, or waiting on something. */
type RunPhaseTone = "work" | "repair" | "wait"

/** One live run's host phase: a headline and the lines that explain it. */
interface RunPhase {
  plan: string
  tone: RunPhaseTone
  headline: string
  /** What the phase is on and how long it has run, then why, when there is a cause. */
  detail: string[]
}

/** Activity stages the host reports, as the panel names them. */
const STAGE_HEADLINES: Record<FactoryActivity["stage"], string> = {
  gates: "Final plan gates",
  review: "Review",
  fix: "Fix",
  landing: "Landing the plan",
}

/** The headline of an activity: its stage with its position when the total is known. */
function activityHeadline(activity: FactoryActivity): string {
  const stage = STAGE_HEADLINES[activity.stage]
  if (activity.total <= 0) {
    return stage
  }
  // The gate under way is the one after those completed.
  const position = Math.min(activity.total, activity.completed + 1)
  return `${stage} ${position}/${activity.total}`
}

/** The phase of a run whose host is working: its final plan gates or its landing. */
function workPhase(plan: DashboardPlan, activity: FactoryActivity, now: number): RunPhase {
  return {
    plan: plan.slug,
    tone: "work",
    headline: activityHeadline(activity),
    detail: [
      activity.label,
      `${formatDuration(now - activity.startedAt)} elapsed · ${formatRemaining(activity, now)}`,
    ],
  }
}

/** The phase of a run under automatic repair: how long, and the blocker being repaired. */
function repairPhase(plan: DashboardPlan, now: number): RunPhase {
  const detail: string[] = []
  const failedAt = plan.checkpoint?.updatedAt
  if (failedAt !== undefined) {
    detail.push(`repairing for ${formatDuration(now - failedAt)}; the run resumes by itself`)
  }
  const blocker = plan.checkpoint?.failureReason
  if (blocker !== undefined) {
    detail.push(`Blocker: ${blocker}`)
  }
  return { plan: plan.slug, tone: "repair", headline: "Automatic repair", detail }
}

/**
 * The host phase of `plan`'s live run, or undefined while its tasks are the work under
 * way (the task cards show that) and for a run that is not live. `activity` is the
 * run's activity record; it is read only for a run in its integrating phase, because
 * the record outlives the sweep that wrote it.
 */
function runPhase(
  plan: DashboardPlan,
  activity: FactoryActivity | undefined,
  now: number,
): RunPhase | undefined {
  switch (plan.execution) {
    case "repairing":
      return repairPhase(plan, now)
    case "starting":
      return {
        plan: plan.slug,
        tone: "wait",
        headline: "Starting",
        detail: ["proving readiness: the preflight and execution witnesses in fresh checkouts"],
      }
    case "stop requested":
      return {
        plan: plan.slug,
        tone: "wait",
        headline: "Stopping",
        detail: ["interrupting role work and saving the run"],
      }
    case "running":
      if (plan.checkpoint?.phase === "integrating" && activity !== undefined) {
        return workPhase(plan, activity, now)
      }
      return undefined
    default:
      return undefined
  }
}

export type { RunPhase, RunPhaseTone }
export { runPhase }
