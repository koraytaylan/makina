/** One plugin instance's lifetime, the session tracking its chat workflows record into, and its abortable delay. */
import { setTimeout as delay } from "node:timers/promises"
import { UNLOAD_REASON } from "./backgroundRun.ts"

/**
 * One plugin instance's lifetime. Ending it aborts every pending admission and
 * deferred auto-resume wait, refuses new starts, and lets unload wait until each
 * held admission has either refused or registered its run for abort and drain.
 */
class PluginLifetime {
  private readonly controller = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()

  /** Aborted once the host unloads this plugin instance. */
  get signal(): AbortSignal {
    return this.controller.signal
  }

  /** Keep unload waiting for `work`, which must settle promptly after the signal aborts. */
  hold<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work)
    const release = (): void => {
      this.pending.delete(work)
    }
    work.then(release, release)
    return work
  }

  /** Abort pending admissions and waits; idempotent. */
  end(): void {
    this.controller.abort(new Error(UNLOAD_REASON))
  }

  /** Resolve once every held admission has settled, including ones held while waiting. */
  async settled(): Promise<void> {
    if (this.pending.size === 0) {
      return
    }
    await Promise.allSettled([...this.pending])
    await this.settled()
  }
}

/** Tracking that records each spawned session in `sessions` until its finish removes it. */
function trackingInto(sessions: Set<string>): {
  trackSession: (id: string) => void
  untrackSession: (id: string) => void
} {
  return {
    trackSession: (id) => {
      sessions.add(id)
    },
    untrackSession: (id) => {
      sessions.delete(id)
    },
  }
}

/**
 * Sleep that resolves early, without throwing, when the signal aborts or has
 * already aborted; node:timers/promises clears the timer and its abort listener.
 */
function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return delay(milliseconds, undefined, { signal }).catch(() => undefined)
}

export { abortableDelay, PluginLifetime, trackingInto }
