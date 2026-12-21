import { parseFactoryConfig } from "../src/config.ts"
import { LeftPlanNotices } from "../src/modeNotices.ts"
import { noop } from "../src/noop.ts"
import type { WatchSession } from "../src/watchSession.ts"

export const POLL_INTERVAL_MS = 1000

export function watchSessionFixture(root: string): WatchSession {
  const controller = new AbortController()
  const name = "Makina watch"
  const notify = { notice: () => Promise.resolve() } as unknown as WatchSession["notify"]
  return {
    sessionId: "watch-session",
    root,
    name,
    control: { signal: controller.signal } as WatchSession["control"],
    mode: {} as WatchSession["mode"],
    planPoll: {},
    attempted: new Set(),
    deferredStarts: new Map(),
    unstarted: new Map(),
    rounds: new Map(),
    saveHistory: () => Promise.resolve(),
    requestRetries: new Map(),
    said: new Map(),
    leftNotices: new LeftPlanNotices({ name, notify, log: noop }, controller.signal, true),
    activity: { sessionId: "watch-session", startedAt: 1, now: "" },
    config: parseFactoryConfig(""),
    log: noop,
    lifetime: { signal: controller.signal } as WatchSession["lifetime"],
    notify,
    ports: {
      pollMs: () => POLL_INTERVAL_MS,
      source: () => Promise.resolve(undefined),
      intake: () => Promise.reject(new Error("unused")),
      read: () => Promise.reject(new Error("unused")),
      start: () => Promise.reject(new Error("unused")),
      lookLinked: () => Promise.reject(new Error("unused")),
    },
  }
}
