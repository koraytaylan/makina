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

/** Resolves a static or reactive session identifier. */
function resolveSessionId(sessionId: string | (() => string)): string {
  if (typeof sessionId === "function") {
    return sessionId()
  }
  return sessionId
}

/**
 * Caches `checkoutRoot(dir)` per session directory and exposes `reset()` when switching
 * sessions.
 */
function createCachedRootResolver(context: TuiContext, sessionId: string | (() => string)) {
  let cachedDir: string | undefined
  let cachedRoot: Promise<string> | undefined
  const location = () =>
    context.data.session.get(resolveSessionId(sessionId))?.location.directory ??
    invokingLocation(context).directory
  const resolve = (): Promise<string> => {
    const dir = location()
    if (cachedRoot === undefined || dir !== cachedDir) {
      cachedDir = dir
      cachedRoot = checkoutRoot(dir).catch((cause: unknown) => {
        if (cachedDir === dir) {
          cachedRoot = undefined
        }
        throw cause
      })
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

/** Resets held state and forces an immediate reload whenever `sessionId` changes after mount. */
function watchSessionSwitch(sessionId: string | (() => string), onSwitch: () => void): void {
  let previousSession = resolveSessionId(sessionId)
  createEffect(() => {
    const nextSession = resolveSessionId(sessionId)
    if (nextSession === previousSession) {
      return
    }
    previousSession = nextSession
    untrack(onSwitch)
  })
}

export {
  createCachedRootResolver,
  resolveSessionId,
  SIDEBAR_IDLE_REFRESH_INTERVAL_MS,
  SIDEBAR_REFRESH_INTERVAL_MS,
  scheduleAdaptiveSidebarPoll,
  watchSessionSwitch,
}
