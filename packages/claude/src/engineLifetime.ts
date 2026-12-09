/**
 * When an engine server ends on its own. It serves one Claude Code process through that process's
 * relay, and while a relay is connected it stays. With none connected it looks at the Claude Code
 * process at a fixed pace: once that process is gone the server ends at once, and while it lives
 * the server waits a grace period for a relay to return, which a reconnect of the MCP server takes,
 * before it ends as well. The grace counts from the moment the server listens, since no relay can
 * connect before. Nothing looks at anything while a relay is connected.
 */

import { appendDiagnostic } from "@makina/core/diagnostics.ts"
import { errorMessage } from "@makina/core/errorMessage.ts"

/** Pace of the looks at the Claude Code process while no relay is connected. */
const ORPHAN_LOOK_MS = 500

/** Longest a server stays without a relay while its Claude Code process lives. */
const RELAY_GRACE_MS = 30_000

const MS_PER_SECOND = 1000

/** What a lifetime watches and how it ends the server. */
interface LifetimeOptions {
  readonly claudePid: number
  /** Whether a process exists; it may throw when that cannot be told. */
  readonly isLive: (pid: number) => boolean
  /** Called once, with the reason in words, when the server is to end. */
  readonly end: (reason: string) => void
  readonly lookMs?: number
  readonly graceMs?: number
}

/** A server's lifetime watch. */
interface EngineLifetime {
  /** Says the server listens: the grace period starts now, unless a relay is already connected. */
  readonly listening: () => void
  /** Takes the number of connected relays each time it changes. */
  readonly relays: (count: number) => void
  /** Ends the watch without ending the server; the server is stopping by other means. */
  readonly stop: () => void
}

/**
 * Whether the Claude Code process is known to be gone. A look that cannot be made says nothing, so the
 * server stays until the grace period ends it; the failure is recorded once per watch.
 */
function knownGone(options: LifetimeOptions, failures: { reported: boolean }): boolean {
  try {
    return !options.isLive(options.claudePid)
  } catch (error) {
    if (!failures.reported) {
      failures.reported = true
      appendDiagnostic(
        `the engine server could not look at Claude Code process ${options.claudePid}: ${errorMessage(error)}`,
      )
    }
    return false
  }
}

/**
 * Starts the watch of a server that does not listen yet: it looks at the Claude Code process at once,
 * and counts the grace period only from {@link EngineLifetime.listening}.
 */
function watchLifetime(options: LifetimeOptions): EngineLifetime {
  const { end, lookMs = ORPHAN_LOOK_MS, graceMs = RELAY_GRACE_MS } = options
  const failures = { reported: false }
  let timer: ReturnType<typeof setInterval> | undefined
  let orphanedAt: number | undefined
  let ended = false
  const unwatch = (): void => {
    clearInterval(timer)
    timer = undefined
  }
  const finish = (reason: string): void => {
    ended = true
    unwatch()
    end(reason)
  }
  const look = (): void => {
    if (knownGone(options, failures)) {
      finish("its Claude Code process ended")
    } else if (orphanedAt !== undefined && Date.now() - orphanedAt >= graceMs) {
      finish(`no connection from Claude Code for ${graceMs / MS_PER_SECOND} seconds`)
    }
  }
  const watch = (since: number | undefined): void => {
    if (timer === undefined) {
      orphanedAt = since
      timer = setInterval(look, lookMs)
    }
  }
  watch(undefined)
  return {
    listening: () => {
      if (timer !== undefined) {
        orphanedAt = Date.now()
      }
    },
    relays: (count) => {
      if (ended) {
        return
      }
      if (count === 0) {
        watch(Date.now())
      } else {
        unwatch()
      }
    },
    stop: () => {
      ended = true
      unwatch()
    },
  }
}

export type { EngineLifetime, LifetimeOptions }
export { ORPHAN_LOOK_MS, RELAY_GRACE_MS, watchLifetime }
