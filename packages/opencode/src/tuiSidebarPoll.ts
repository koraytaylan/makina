/**
 * Session-scoped root caching, session-switch reset, and adaptive polling helpers for
 * `tuiSidebarLive.ts`.
 */

import { checkoutRoot } from "@makina/core/dashboard.ts"
import { ignoreRejection } from "@makina/core/noop.ts"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { createEffect, onCleanup, onMount, untrack } from "solid-js"
import { invokingLocation } from "./tuiCommand.ts"

/** How often the sidebar polls the checkout's plans while work is active or unread. */
const SIDEBAR_REFRESH_INTERVAL_MS = 2000

/** How often the sidebar polls while cleanly idle with no live clock blocks. */
const SIDEBAR_IDLE_REFRESH_INTERVAL_MS = 10_000

interface SidebarLocation {
  readonly sessionId: string
  readonly directory: string
}

function sidebarLocation(context: TuiContext, sessionId: string): SidebarLocation {
  const directory =
    context.data.session.get(sessionId)?.location.directory ?? invokingLocation(context).directory
  return { sessionId, directory }
}

/** Follow reactive host location changes without subscribing to any of the refresh's reads. */
function watchSidebarLocation(
  location: () => SidebarLocation,
  refreshMoved: (next: SidebarLocation) => Promise<void> | undefined,
): void {
  createEffect(() => {
    const next = location()
    const refresh = untrack(() => refreshMoved(next))
    if (refresh !== undefined) {
      ignoreRejection(refresh)
    }
  })
}

/**
 * Caches `checkoutRoot(dir)` per session directory and exposes `reset()` when switching
 * sessions.
 */
function createCachedRootResolver() {
  let cachedDir: string | undefined
  let cachedRoot: Promise<string> | undefined
  const resolve = (dir: string): Promise<string> => {
    if (cachedRoot === undefined || dir !== cachedDir) {
      cachedDir = dir
      const pending = checkoutRoot(dir).catch((cause: unknown) => {
        if (cachedRoot === pending) {
          cachedRoot = undefined
        }
        throw cause
      })
      cachedRoot = pending
    }
    return cachedRoot
  }
  const reset = (): void => {
    cachedDir = undefined
    cachedRoot = undefined
  }
  return { resolve, reset }
}

/** Schedules chained sidebar polls whose delay shrinks while live work is running and backs off when idle. */
function scheduleAdaptiveSidebarPoll(
  pollDelay: () => number,
  runPoll: () => Promise<void>,
  startLoad: () => Promise<void>,
): { poke: () => void } {
  let mounted = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const scheduleNext = (): void => {
    if (!mounted || disposed) {
      return
    }
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    timer = setTimeout(() => {
      if (disposed) {
        return
      }
      ignoreRejection(runPoll().finally(scheduleNext))
    }, pollDelay())
  }
  onMount(() => {
    mounted = true
    onCleanup(() => {
      disposed = true
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    })
    scheduleNext()
    ignoreRejection(startLoad())
  })
  return { poke: scheduleNext }
}

export {
  createCachedRootResolver,
  SIDEBAR_IDLE_REFRESH_INTERVAL_MS,
  SIDEBAR_REFRESH_INTERVAL_MS,
  scheduleAdaptiveSidebarPoll,
  sidebarLocation,
  watchSidebarLocation,
}
