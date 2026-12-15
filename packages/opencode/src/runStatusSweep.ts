/** Internal sweep lifecycle helpers for a run's live status (`./runStatus.ts`). */

import { errorMessage } from "@makina/core/errorMessage.ts"
import type { PARENT_ID_KEY } from "@makina/core/externalKeys.ts"
import { type FactoryActivity, type SweepStep, sweepLog } from "@makina/core/progress.ts"
import { roleMilestone } from "@makina/core/sessionActivity.ts"
import {
  type ExecutionHold,
  type OpenCodeSessionApi,
  openHeldSession,
  releaseHeldSession,
  STATUS_FRAME,
} from "./locationAnchor.ts"

/** A held status session: its id and the hold that keeps it executing. */
interface HeldStatusSession {
  id: string
  held: ExecutionHold
}

/** One host sweep and its executing status session, once that session has started. */
interface Sweep {
  stage: FactoryActivity["stage"]
  startedAt: number
  steps: SweepStep[]
  session: Promise<HeldStatusSession | undefined>
}

/** Start one sweep's held status session, or nothing when the host cannot hold one or it fails to start. */
async function startSweepSession(
  api: OpenCodeSessionApi,
  options: {
    [PARENT_ID_KEY]: string
    title: string
    report: (message: string) => void
    signal?: AbortSignal
  },
): Promise<HeldStatusSession | undefined> {
  const hold = api.holdExecution?.bind(api)
  if (!hold) {
    return undefined
  }
  try {
    return await openHeldSession(api, hold, { ...options, frame: STATUS_FRAME })
  } catch (error) {
    options.report(`a sweep status session could not start: ${errorMessage(error)}`)
    return undefined
  }
}

/** Record `next` as the sweep's latest step, closing the step it replaces. */
function recordSweepStep(sweep: Sweep, next: FactoryActivity): void {
  const last = sweep.steps.at(-1)
  if (last?.label === next.label) {
    last.position = Math.min(next.completed + 1, Math.max(next.total, 1))
    return
  }
  if (last) {
    last.endedAt = next.updatedAt
  }
  sweep.steps.push({
    label: next.label,
    position: Math.min(next.completed + 1, Math.max(next.total, 1)),
    total: next.total,
    startedAt: next.updatedAt,
  })
}

/** Whether `next` belongs to a different sweep than `current`. */
function startsNewSweep(current: Sweep | undefined, next: FactoryActivity): boolean {
  return !current || current.stage !== next.stage || current.startedAt !== next.startedAt
}

/** Release an ended sweep's session, keeping it, then post its step log into its transcript. */
async function closeSweepSession(
  api: OpenCodeSessionApi,
  slug: string,
  ended: Sweep | undefined,
  report: (message: string) => void,
): Promise<void> {
  if (!ended) {
    return
  }
  const now = Date.now()
  const last = ended.steps.at(-1)
  if (last && last.endedAt === undefined) {
    last.endedAt = now
  }
  const session = await ended.session
  if (!session) {
    return
  }
  await releaseHeldSession(api, session.id, session.held, { report, keep: true })
  // Released, the session is idle again, so the log lands in its transcript at once.
  await roleMilestone(api, session.id, sweepLog(slug, ended, now), {
    stage: ended.stage,
    steps: ended.steps.length,
  })
}

export type { HeldStatusSession, Sweep }
export { closeSweepSession, recordSweepStep, startSweepSession, startsNewSweep }
