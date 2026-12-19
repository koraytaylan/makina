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
import { type FactoryActivity, runStatusTitle, sweepTitle } from "@makina/core/progress.ts"
import { createSerializer } from "@makina/core/sequential.ts"
import { boundedHostRequest, HOST_REQUEST_TIMEOUT_MS } from "@makina/core/sessions.ts"
import {
  anchorTitle,
  type LocationAnchorOptions,
  type OpenCodeSessionApi,
  startLocationAnchor,
} from "./locationAnchor.ts"
import {
  closeSweepSession,
  type HeldStatusSession,
  recordSweepStep,
  type Sweep,
  startSweepSession,
  startsNewSweep,
} from "./runStatusSweep.ts"

/** How often live titles refresh their elapsed time and ETA while nothing else changes. */
const TITLE_REFRESH_MS = 30_000

/** Minimum spacing of title updates, so a burst of fast steps does not flood the host. */
const TITLE_MIN_INTERVAL_MS = 2000

/** Keep just one refresh behind a slow write. Read the current activity when the refresh starts. */
function titleQueue(write: () => Promise<void>) {
  const serialize = createSerializer()
  let pending = false
  return {
    refresh() {
      if (!pending) {
        pending = true
        ignoreRejection(
          serialize(() => {
            pending = false
            return write()
          }),
        )
      }
    },
    drain: () => serialize(() => Promise.resolve()),
  }
}

/**
 * The live status of one background run: its anchor, retitled with the run's
 * current activity, and one executing child session per host sweep.
 */
class RunStatus {
  private readonly anchorTitles = titleQueue(async () => {
    if (this.anchorId) {
      await this.retitle(
        this.anchorId,
        runStatusTitle(this.options.slug, this.activity, Date.now()),
      )
    }
  })
  private readonly sweepTitles = titleQueue(async () => {
    const { sweep } = this
    const session = await sweep?.session
    if (session && this.sweep === sweep && this.activity) {
      await this.retitle(session.id, sweepTitle(this.options.slug, this.activity, Date.now()))
    }
  })
  private anchorReady = Promise.withResolvers<string | undefined>()
  private readonly closing = new AbortController()
  private readonly closingSweeps = new Set<Promise<void>>()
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
    if (this.closing.signal.aborted) {
      return
    }
    this.anchorId = sessionId
    this.anchorReady.resolve(sessionId)
    this.scheduleTitles()
  }

  /** Resolves waiters when no anchor session can be held, letting sweep fallback proceed. */
  anchorUnavailable(): void {
    this.anchorReady.resolve(undefined)
  }

  /** Clears the lost anchor and resets anchor readiness so sweeps await the replacement anchor. */
  anchorLost(): void {
    if (this.closing.signal.aborted) {
      return
    }
    this.anchorId = undefined
    this.anchorReady.resolve(undefined)
    this.anchorReady = Promise.withResolvers<string | undefined>()
  }

  /** Follow one activity snapshot, or its clearing, opening and closing sweeps as needed. */
  observe(next: FactoryActivity | undefined): void {
    if (this.closing.signal.aborted) {
      return
    }
    const previous = this.sweep
    if (next === undefined) {
      this.sweep = undefined
    } else if (startsNewSweep(previous, next)) {
      this.sweep = this.openSweep(next)
    }
    if (previous !== this.sweep) {
      this.trackCloseSweep(previous)
    }
    if (next && this.sweep) {
      recordSweepStep(this.sweep, next)
    }
    this.activity = next
    this.scheduleTitles()
  }

  /** Refresh both titles with the current elapsed time and ETA. */
  refreshTitles(): void {
    if (this.closing.signal.aborted) {
      return
    }
    clearTimeout(this.pending)
    this.pending = undefined
    this.lastTitled = Date.now()
    this.anchorTitles.refresh()
    this.sweepTitles.refresh()
  }

  /** End the current sweep and wait for every queued title update. */
  async close(): Promise<void> {
    this.closing.abort()
    this.anchorReady.resolve(undefined)
    if (this.pending) {
      clearTimeout(this.pending)
      this.pending = undefined
    }
    const ended = this.sweep
    this.sweep = undefined
    this.trackCloseSweep(ended)
    await Promise.allSettled([...this.closingSweeps])
    await Promise.all([this.anchorTitles.drain(), this.sweepTitles.drain()])
  }

  /** Refresh at once unless titles changed very recently; then once that interval has passed. */
  private scheduleTitles(): void {
    if (this.closing.signal.aborted) {
      return
    }
    const wait = this.lastTitled + TITLE_MIN_INTERVAL_MS - Date.now()
    if (wait <= 0) {
      this.refreshTitles()
      return
    }
    this.pending ??= setTimeout(() => {
      this.pending = undefined
      this.refreshTitles()
    }, wait)
  }

  private async retitle(sessionId: string, title: string): Promise<void> {
    const update = this.api.update?.bind(this.api)
    if (!update || this.closing.signal.aborted) {
      return
    }
    try {
      await boundedHostRequest(
        (signal) => update({ [SESSION_ID_FIELD]: sessionId, title }, { signal }),
        HOST_REQUEST_TIMEOUT_MS,
        undefined,
        this.closing.signal,
      )
    } catch (error) {
      if (!this.closing.signal.aborted) {
        this.options.report(
          `status title of ${sessionId} could not be updated: ${errorMessage(error)}`,
        )
      }
    }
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
      signal: this.closing.signal,
    })
  }

  private trackCloseSweep(ended: Sweep | undefined): void {
    if (!ended) {
      return
    }
    const closing = closeSweepSession(
      this.api,
      this.options.slug,
      ended,
      this.options.report,
    ).finally(() => this.closingSweeps.delete(closing))
    this.closingSweeps.add(closing)
    ignoreRejection(closing)
  }

  private openSweep(next: FactoryActivity): Sweep {
    return {
      stage: next.stage,
      startedAt: next.startedAt,
      steps: [],
      session: this.startChildSweep(next),
    }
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
      status.anchorLost()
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
  const ticker = setInterval(() => status.refreshTitles(), TITLE_REFRESH_MS)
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
