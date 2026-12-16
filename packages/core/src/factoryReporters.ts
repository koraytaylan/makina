import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import { type ActivityInput, factoryActivity, writeRunActivity } from "./factoryActivity.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import type { GateProgress } from "./gateResult.ts"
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
 * Post one chat milestone of a sweep. A failure to build or deliver it is a diagnostic: the
 * sweep it reports on keeps running.
 */
async function deliverReport(
  deps: FactoryDeps,
  milestone: () => { text: string; metadata: Record<string, string | number | boolean | null> },
): Promise<void> {
  try {
    const { text, metadata } = milestone()
    await roleMilestone(deps.api, deps.invokingSessionID, text, metadata)
  } catch (error) {
    appendDiagnostic(`sweep milestone failed: ${errorMessage(error)}`)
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
): (progress: T) => Promise<void> {
  let last = 0
  return async (progress) => {
    const now = Date.now()
    const report = describe(progress)
    const activity = factoryActivity(report.activity)
    // A failed activity write or milestone is a diagnostic, never a failure of the work it reports.
    await writeRunActivity(deps, activity).catch((error: unknown) =>
      appendDiagnostic(`run activity write failed: ${errorMessage(error)}`),
    )
    if (!report.final && now - last < INTEGRATION_MILESTONE_INTERVAL_MS) {
      return
    }
    last = now
    await deliverReport(deps, () => report.milestone(activity, now))
  }
}

/**
 * A sweep's progress as the factory's reporters see it: a new command reports through `report`,
 * a queued command or a fix's start is posted to the chat as it happens, and an output line is
 * left to the live view, which the activity record has no room for.
 */
function announcedSteps(
  deps: FactoryDeps,
  report: (progress: GateProgress) => void,
): (progress: GateProgress) => Promise<void> {
  return async (progress) => {
    if (progress.kind === "start") {
      report(progress)
      return
    }
    if (progress.kind === "output") {
      return
    }
    await deliverReport(deps, () => ({
      text: `Queued ${progress.step}: ${progress.command} (${progress.output ?? "waiting to run"}).`,
      metadata: { stage: "wait", gate: progress.step },
    }))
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
): (progress: GateProgress) => Promise<void> {
  return announcedSteps(
    deps,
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
): (progress: GateProgress) => Promise<void> {
  return announcedSteps(
    deps,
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
