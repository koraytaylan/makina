import { type ActivityInput, factoryActivity, writeRunActivity } from "./factoryActivity.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import type { GateProgress } from "./gateResult.ts"
import { ignoreRejection } from "./noop.ts"
import { type FactoryActivity, formatDuration, formatRemaining } from "./progress.ts"
import { roleMilestone } from "./sessionActivity.ts"

/** A long final plan gate sweep reports progress often enough to look alive without flooding the chat. */
const INTEGRATION_MILESTONE_INTERVAL_MS = 30_000

/** One progress report: its activity snapshot, whether it is final, and its chat milestone. */
interface ThrottledReport {
  activity: ActivityInput
  final: boolean
  milestone: (
    activity: FactoryActivity,
    now: number,
  ) => {
    text: string
    metadata: Record<string, string | number | boolean | null>
  }
}

/**
 * Publish every progress snapshot, but post a chat milestone only for the
 * first and final reports and at most once per
 * {@link INTEGRATION_MILESTONE_INTERVAL_MS} between them. Delivery failures
 * never interrupt the host work being reported.
 */
function throttledReporter<T>(
  deps: FactoryDeps,
  describe: (progress: T) => ThrottledReport,
): (progress: T) => void {
  let last = 0
  return (progress) => {
    const now = Date.now()
    const report = describe(progress)
    const activity = factoryActivity(report.activity)
    ignoreRejection(writeRunActivity(deps, activity))
    if (!report.final && now - last < INTEGRATION_MILESTONE_INTERVAL_MS) {
      return
    }
    last = now
    const { text, metadata } = report.milestone(activity, now)
    ignoreRejection(roleMilestone(deps.api, deps.invokingSessionID, text, metadata))
  }
}

/**
 * A gate reporter that acts only on a command's start: an output event is display-only progress
 * for a live view, never a new gate, so it must not post milestones or count toward activity.
 */
function startsOnly(report: (progress: GateProgress) => void): (progress: GateProgress) => void {
  return (progress) => {
    if (progress.kind === "start") {
      report(progress)
    }
  }
}

/**
 * Report each readiness gate as it starts: its name in the run view and a chat
 * milestone at most once per interval, plus the first and last gate of each sweep.
 * The total is unknown across the proof's sweeps, so the view shows no position.
 */
export function preflightGateReporter(
  deps: FactoryDeps,
  started: number,
): (progress: GateProgress) => void {
  return startsOnly(
    throttledReporter(deps, (progress: GateProgress) => ({
      activity: {
        stage: "preflight",
        label: progress.gate.name,
        completed: 0,
        total: 0,
        startedAt: started,
      },
      final: progress.index >= progress.total,
      milestone: (_activity, now) => ({
        text: `Readiness proof: ${progress.gate.name} (${formatDuration(now - started)} elapsed).`,
        metadata: {
          stage: "preflight",
          gate: progress.gate.name,
          index: progress.index,
          total: progress.total,
        },
      }),
    })),
  )
}

/** Throttle gate progress to one chat milestone every interval, plus the first and last gate. */
export function integrationGateReporter(
  deps: FactoryDeps,
  started: number,
): (progress: GateProgress) => void {
  return startsOnly(
    throttledReporter(deps, (progress: GateProgress) => ({
      activity: {
        stage: "gates",
        label: progress.gate.name,
        completed: Math.max(0, progress.index - 1),
        total: progress.total,
        startedAt: started,
      },
      final: progress.index >= progress.total,
      milestone: (activity, now) => ({
        text: `Plan gates ${progress.index}/${progress.total} — ${progress.gate.name} (${formatDuration(now - started)} elapsed · ${formatRemaining(activity, now)}).`,
        metadata: {
          stage: "gate",
          gate: progress.gate.name,
          index: progress.index,
          total: progress.total,
        },
      }),
    })),
  )
}
