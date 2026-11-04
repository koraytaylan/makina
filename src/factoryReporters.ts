import { type ActivityInput, factoryActivity, writeRunActivity } from "./factoryActivity.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import type { GateProgress } from "./gateResult.ts"
import { BATCH_REVIEW_LABEL } from "./integrationLevel.ts"
import type { IntegrationReviewProgress } from "./integrationReviewTypes.ts"
import { ignoreRejection } from "./noop.ts"
import { type FactoryActivity, formatDuration, formatRemaining } from "./progress.ts"
import { roleMilestone } from "./sessionActivity.ts"

/** Long integration gate sweeps and reviews report progress often enough to look alive without flooding the chat. */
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

/** Publish live review counts and a throttled chat milestone with the current ETA. */
export function integrationReviewReporter(
  deps: FactoryDeps,
  round: number,
  started: number,
): (progress: IntegrationReviewProgress) => void {
  return throttledReporter(deps, (progress: IntegrationReviewProgress) => {
    let label: string
    if (progress.label === BATCH_REVIEW_LABEL) {
      label = "review batch"
    } else {
      ;({ label } = progress)
    }
    return {
      activity: {
        stage: "review",
        label,
        completed: progress.completed,
        total: progress.total,
        startedAt: started,
      },
      final: progress.completed >= progress.total,
      milestone: (activity, now) => ({
        text: `Integration review ${progress.completed}/${progress.total} ${label} · ${formatRemaining(activity, now)}.`,
        metadata: {
          stage: "review",
          round,
          completed: progress.completed,
          total: progress.total,
        },
      }),
    }
  })
}

/** Throttle gate progress to one chat milestone every interval, plus the first and last gate. */
export function integrationGateReporter(
  deps: FactoryDeps,
  round: number,
  started: number,
): (progress: GateProgress) => void {
  return throttledReporter(deps, (progress: GateProgress) => ({
    activity: {
      stage: "gates",
      label: progress.gate.name,
      completed: Math.max(0, progress.index - 1),
      total: progress.total,
      startedAt: started,
    },
    final: progress.index >= progress.total,
    milestone: (activity, now) => ({
      text: `Integration gates ${progress.index}/${progress.total} — ${progress.gate.name} (${formatDuration(now - started)} elapsed · ${formatRemaining(activity, now)}).`,
      metadata: {
        stage: "gate",
        round,
        gate: progress.gate.name,
        index: progress.index,
        total: progress.total,
      },
    }),
  }))
}
