/**
 * Show a background run's host work in OpenCode's session tree. Host gates and
 * reviews are plugin subprocesses the Shells panel cannot list (server plugins
 * cannot create shell jobs), but the app renders session titles and executing
 * sessions live: the run's anchor is retitled with its current activity, and
 * each host sweep gets an executing child titled with its progress. A held
 * session's new messages wait in its inbox, so a sweep's step log is posted once
 * its hold is released. Executing sessions also keep the location loaded.
 */

import { errorMessage } from "@makina/core/errorMessage.ts"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { observeRunActivity } from "@makina/core/factoryActivity.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import {
  type FactoryActivity,
  runStatusTitle,
  type SweepStep,
  sweepLog,
  sweepTitle,
} from "@makina/core/progress.ts"
import { createSerializer } from "@makina/core/sequential.ts"
import { roleMilestone } from "@makina/core/sessionActivity.ts"
import { boundedHostRequest, HOST_REQUEST_TIMEOUT_MS } from "@makina/core/sessions.ts"
import {
  anchorTitle,
  type ExecutionHold,
  type LocationAnchorOptions,
  type OpenCodeSessionApi,
  openHeldSession,
  releaseHeldSession,
  STATUS_FRAME,
  startLocationAnchor,
} from "./locationAnchor.ts"

/** How often live titles refresh their elapsed time and ETA while nothing else changes. */
const TITLE_REFRESH_MS = 30_000

/** Minimum spacing of title updates, so a burst of fast steps does not flood the host. */
const TITLE_MIN_INTERVAL_MS = 2000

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
  options: { [PARENT_ID_KEY]: string; title: string; report: (message: string) => void },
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
function recordStep(sweep: Sweep, next: FactoryActivity): void {
  const last = sweep.steps.at(-1)
  if (last?.label === next.label) {
    last.position = next.completed + 1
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

/**
 * The live status of one background run: its anchor, retitled with the run's
 * current activity, and one executing child session per host sweep.
 */
class RunStatus {
  private readonly queue = createSerializer()
  private readonly anchorReady = Promise.withResolvers<string | undefined>()
  private readonly closing = new AbortController()
  private anchorId: string | undefined
  private activity: FactoryActivity | undefined
  private sweep: Sweep | undefined
  private lastTitled = 0
  private pending: ReturnType<typeof setTimeout> | undefined

  private readonly api: OpenCodeSessionApi
  private readonly options: RunStatusOptions

  constructor(api: OpenCodeSessionApi, options: RunStatusOptions) {
    this.api = api
    this.options = options
  }

  /** The anchor now holding the run's location; titles follow it. */
  anchored(sessionId: string): void {
    this.anchorId = sessionId
    this.anchorReady.resolve(sessionId)
    this.scheduleTitles()
  }

  /** Resolves waiters when no anchor session can be held, letting sweep fallback proceed. */
  anchorUnavailable(): void {
    this.anchorReady.resolve(undefined)
  }

  /** Follow one activity snapshot, or its clearing, opening and closing sweeps as needed. */
  observe(next: FactoryActivity | undefined): void {
    const previous = this.sweep
    if (next === undefined) {
      this.sweep = undefined
    } else if (startsNewSweep(previous, next)) {
      this.sweep = this.openSweep(next)
    }
    if (previous !== this.sweep) {
      ignoreRejection(this.closeSweep(previous))
    }
    if (next && this.sweep) {
      recordStep(this.sweep, next)
    }
    this.activity = next
    this.scheduleTitles()
  }

  /** Refresh both titles with the current elapsed time and ETA. */
  async refreshTitles(): Promise<void> {
    this.lastTitled = Date.now()
    const now = this.lastTitled
    const { slug } = this.options
    if (this.anchorId) {
      await this.retitle(this.anchorId, runStatusTitle(slug, this.activity, now))
    }
    const session = await this.sweep?.session
    if (session && this.activity) {
      await this.retitle(session.id, sweepTitle(slug, this.activity, now))
    }
  }

  /** End the current sweep and wait for every queued title update. */
  async close(): Promise<void> {
    this.closing.abort()
    this.anchorReady.resolve(undefined)
    if (this.pending) {
      clearTimeout(this.pending)
    }
    const ended = this.sweep
    this.sweep = undefined
    await this.closeSweep(ended)
    await this.queue(() => Promise.resolve())
  }

  /** Refresh at once unless titles changed very recently; then once that interval has passed. */
  private scheduleTitles(): void {
    const wait = this.lastTitled + TITLE_MIN_INTERVAL_MS - Date.now()
    if (wait <= 0) {
      ignoreRejection(this.refreshTitles())
      return
    }
    this.pending ??= setTimeout(() => {
      this.pending = undefined
      ignoreRejection(this.refreshTitles())
    }, wait)
  }

  private retitle(sessionId: string, title: string): Promise<void> {
    return this.queue(async () => {
      const update = this.api.update?.bind(this.api)
      if (!update) {
        return
      }
      try {
        await boundedHostRequest(
          (signal) => update({ [SESSION_ID_FIELD]: sessionId, title }, { signal }),
          HOST_REQUEST_TIMEOUT_MS,
        )
      } catch (error) {
        this.options.report(
          `status title of ${sessionId} could not be updated: ${errorMessage(error)}`,
        )
      }
    })
  }

  private async startChildSweep(next: FactoryActivity): Promise<HeldStatusSession | undefined> {
    const parentId = this.anchorId ?? (await this.anchorReady.promise) ?? this.options.parentID
    if (this.closing.signal.aborted) {
      return undefined
    }
    return startSweepSession(this.api, {
      // Under the run's anchor once it holds: a sweep that ends there wakes no conversation's model.
      [PARENT_ID_KEY]: parentId,
      title: sweepTitle(this.options.slug, next, Date.now()),
      report: this.options.report,
    })
  }

  private openSweep(next: FactoryActivity): Sweep {
    return {
      stage: next.stage,
      startedAt: next.startedAt,
      steps: [],
      session: this.startChildSweep(next),
    }
  }

  /** Release an ended sweep's session, keeping it, then post its step log into its transcript. */
  private async closeSweep(ended: Sweep | undefined): Promise<void> {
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
    await releaseHeldSession(this.api, session.id, session.held, {
      report: this.options.report,
      keep: true,
    })
    // Released, the session is idle again, so the log lands in its transcript at once.
    await roleMilestone(this.api, session.id, sweepLog(this.options.slug, ended, now), {
      stage: ended.stage,
      steps: ended.steps.length,
    })
  }
}

interface RunStatusOptions extends Omit<LocationAnchorOptions, "title"> {
  root: string
  slug: string
  /** Told about a status session operation that failed; status never fails the run. */
  report: (message: string) => void
}

/**
 * Keep the run's location loaded with its anchor, retitled live as its status
 * session, and give each host sweep an executing child session with a live
 * title and, once it ends, its step log. The returned stop ends the current
 * sweep, stops observing and releases the anchor; it never rejects.
 */
export function startRunStatus(
  api: OpenCodeSessionApi,
  options: RunStatusOptions,
): () => Promise<void> {
  const status = new RunStatus(api, options)
  const stopAnchor = startLocationAnchor(api, {
    ...options,
    // The anchor is created under its standing title and retitled live once it holds.
    title: anchorTitle(options.slug),
    onHeld: (sessionId) => {
      status.anchored(sessionId)
      options.onHeld(sessionId)
    },
    onLost: (message) => {
      status.anchorUnavailable()
      options.onLost(message)
    },
    onFailure: (message) => {
      status.anchorUnavailable()
      options.onFailure(message)
    },
  })
  const stopObserving = observeRunActivity(options.root, options.slug, (next) =>
    status.observe(next),
  )
  const ticker = setInterval(() => ignoreRejection(status.refreshTitles()), TITLE_REFRESH_MS)
  ticker.unref?.()
  return async () => {
    clearInterval(ticker)
    stopObserving()
    await status
      .close()
      .catch((error: unknown) =>
        options.report(`run status for ${options.slug} could not close: ${errorMessage(error)}`),
      )
    await stopAnchor()
  }
}
