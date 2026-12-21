/**
 * The host phase of a live run, for the OpenCode run panel: what the host itself is
 * doing when no task is being worked. A run whose tasks are all landed still runs its
 * final plan gates for many minutes, and a failed run is repaired for longer; without
 * this the panel shows every task done under a header that says running. Pure: the
 * panel reads the plan and its activity record and draws what this returns.
 */
import { IMPLEMENT_COMMAND_NAME } from "./commandText.ts"
import type { DashboardPlan } from "./dashboardTypes.ts"
import { type FactoryActivity, formatDuration, formatRemaining } from "./progress.ts"

/** What a phase means for its color: host work, a repair, waiting on something, or a failed run. */
type RunPhaseTone = "work" | "repair" | "wait" | "failed"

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
  preflight: "Readiness proof",
  setup: "Setting up",
  gates: "Final plan gates",
  review: "Review",
  fix: "Fix",
  landing: "Landing the plan",
  delivering: "Delivering the plan",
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

/** The phase of a run under automatic repair: how long, what the repair is on, and the blocker being repaired. */
function repairPhase(plan: DashboardPlan, now: number, stage: string): RunPhase {
  const detail: string[] = []
  const failedAt = plan.checkpoint?.updatedAt
  if (failedAt !== undefined) {
    detail.push(`repairing for ${formatDuration(now - failedAt)}; the run resumes by itself`)
  }
  if (stage !== "") {
    detail.push(stage)
  }
  const blocker = plan.checkpoint?.failureReason
  if (blocker !== undefined) {
    detail.push(`Blocker: ${blocker}`)
  }
  return { plan: plan.slug, tone: "repair", headline: "Automatic repair", detail }
}

/**
 * What a starting run proves before its work: a feedback round on a delivered plan admits on the
 * repository checks alone, any other run proves readiness in fresh checkouts.
 */
function startingDetail(plan: DashboardPlan): string {
  const saved = plan.checkpoint
  if (saved?.phase === "review" || saved?.delivery?.round !== undefined) {
    return "starting a feedback round on the delivered request: checking the repository, with no readiness proof"
  }
  return "proving readiness: the preflight and execution witnesses in fresh checkouts"
}

/**
 * The host phase of `plan`'s live run, or undefined while its tasks are the work under
 * way (the task cards show that) and for a run that is not live. `activity` is the
 * run's activity record; it is read for a run that is starting, setting up before its
 * first task or integrating, because the record outlives the work that wrote it. `repairStage` is what the run's stage record
 * says its repair is doing, or the empty string.
 */
function runPhase(
  plan: DashboardPlan,
  activity: FactoryActivity | undefined,
  now: number,
  repairStage = "",
): RunPhase | undefined {
  switch (plan.execution) {
    case "repairing":
      if (plan.manualRepair) {
        return {
          plan: plan.slug,
          tone: "repair",
          headline: "Repairing",
          detail: [repairStage].filter(Boolean),
        }
      }
      return repairPhase(plan, now, repairStage)
    case "starting":
      if (activity?.stage === "preflight") {
        return workPhase(plan, activity, now)
      }
      return {
        plan: plan.slug,
        tone: "wait",
        headline: "Starting",
        detail: [startingDetail(plan)],
      }
    case "stop requested":
      return {
        plan: plan.slug,
        tone: "wait",
        headline: "Stopping",
        detail: ["interrupting role work and saving the run"],
      }
    case "running":
      if (activity?.stage === "setup") {
        return { plan: plan.slug, tone: "wait", headline: "Starting", detail: [activity.label] }
      }
      if (plan.checkpoint?.phase === "integrating" && activity !== undefined) {
        return workPhase(plan, activity, now)
      }
      return undefined
    default:
      return undefined
  }
}

/** Run states at rest that wait for a person, with the headline each is shown under. */
const RESTING_HEADLINES: Partial<Record<DashboardPlan["execution"], string>> = {
  failed: "Run failed",
  stopped: "Run stopped",
  interrupted: "Run interrupted",
}

/**
 * The run a person most likely has to act on while nothing is live: the most recently
 * saved run that failed, stopped or was interrupted, with its cause and how to resume
 * it. A run that stopped because its automatic repairs were spent ends here, so the
 * panel names it instead of only saying that nothing runs. Older such runs are left to
 * the dashboard.
 */
function restingRun(plans: readonly DashboardPlan[]): RunPhase | undefined {
  const [latest] = plans
    .filter((plan) => RESTING_HEADLINES[plan.execution] !== undefined && plan.checkpoint)
    .toSorted(
      (left, right) => (right.checkpoint?.updatedAt ?? 0) - (left.checkpoint?.updatedAt ?? 0),
    )
  const headline = latest && RESTING_HEADLINES[latest.execution]
  if (latest === undefined || headline === undefined) {
    return undefined
  }
  const cause = latest.checkpoint?.stopReason ?? latest.checkpoint?.failureReason
  const detail = [`/${IMPLEMENT_COMMAND_NAME} ${latest.slug} resumes it`]
  if (cause !== undefined) {
    detail.unshift(cause)
  }
  let tone: RunPhaseTone = "wait"
  if (latest.execution === "failed") {
    tone = "failed"
  }
  return { plan: latest.slug, tone, headline, detail }
}

export type { RunPhase, RunPhaseTone }
export { restingRun, runPhase }
