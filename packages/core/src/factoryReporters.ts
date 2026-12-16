import { appendDiagnostic } from "./diagnostics.ts"
import { errorMessage } from "./errorMessage.ts"
import { type ActivityInput, factoryActivity, writeRunActivity } from "./factoryActivity.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import type { GateProgress } from "./gateResult.ts"
import { type FactoryActivity, formatDuration, formatRemaining } from "./progress.ts"
import { createSerializer } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import type { SessionApi } from "./sessions.ts"

/** A long final plan gate sweep reports progress often enough to look alive without flooding the chat. */
const INTEGRATION_MILESTONE_INTERVAL_MS = 30_000

interface GateMilestone {
  text: string
  metadata: NonNullable<Parameters<typeof roleMilestone>[3]>
}

type PostGateMilestone = (text: string, metadata: GateMilestone["metadata"]) => void

/**
 * One sweep sends at most one informational notice at a time and keeps only the
 * newest waiting behind it. Cancel both on stop or before reporting the outcome.
 * The bounded host request settles on abort even when the host ignores its signal.
 */
function gateMilestones(api: SessionApi, parentId: string, parent?: AbortSignal) {
  const done = new AbortController()
  const signal = (parent && AbortSignal.any([parent, done.signal])) || done.signal
  const serialize = createSerializer()
  let pending: GateMilestone | undefined
  let tail: Promise<void> | undefined
  const post: PostGateMilestone = (text, metadata) => {
    const queued = pending !== undefined
    pending = { text, metadata }
    if (queued) {
      return
    }
    tail = serialize(async () => {
      const next = pending
      pending = undefined
      if (next && !signal.aborted) {
        await roleMilestone(api, { id: parentId, signal }, next.text, next.metadata)
      }
    }).catch((error: unknown) => appendDiagnostic(`sweep milestone failed: ${errorMessage(error)}`))
  }
  return {
    post,
    async [Symbol.asyncDispose]() {
      done.abort()
      await tail
    },
  }
}

/** One progress report: its activity snapshot, whether it is final, and its chat milestone. */
interface ThrottledReport {
  activity: ActivityInput
  final: boolean
  milestone: (activity: FactoryActivity, now: number) => GateMilestone
}

/**
 * Issue every start snapshot to the plan's ordered activity writer. Offer the chat
 * the first and last starts, interval updates and queue notices. Output stays local.
 */
function announcedSteps(
  deps: FactoryDeps,
  post: PostGateMilestone,
  describe: (progress: GateProgress) => ThrottledReport,
): (progress: GateProgress) => void {
  let last = Number.NEGATIVE_INFINITY
  return (progress) => {
    if (progress.kind === "output") {
      return
    }
    if (progress.kind === "wait") {
      post(
        `Queued ${progress.step}: ${progress.command} (${progress.output ?? "waiting to run"}).`,
        {
          stage: "wait",
          gate: progress.step,
        },
      )
      return
    }
    const now = Date.now()
    const report = describe(progress)
    const activity = factoryActivity(report.activity)
    writeRunActivity(deps, activity).catch((error: unknown) =>
      appendDiagnostic(`run activity write failed: ${errorMessage(error)}`),
    )
    if (!report.final && now - last < INTEGRATION_MILESTONE_INTERVAL_MS) {
      return
    }
    last = now
    const { text, metadata } = report.milestone(activity, now)
    post(text, metadata)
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
  post: PostGateMilestone,
): (progress: GateProgress) => void {
  return announcedSteps(deps, post, (progress) => ({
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
  }))
}

/** Throttle gate progress to one chat milestone every interval, plus the first and last gate. */
export function integrationGateReporter(
  deps: FactoryDeps,
  started: number,
  post: PostGateMilestone,
): (progress: GateProgress) => void {
  return announcedSteps(deps, post, (progress) => ({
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
  }))
}

export type { PostGateMilestone }
export { gateMilestones }
