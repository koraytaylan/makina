/** Focused tests verifying `watchStep` deduplicates plan reads across one pass. */
import { afterEach, expect, spyOn, test } from "bun:test"
import { parseFactoryConfig } from "../src/config.ts"
import type { DashboardPlan } from "../src/dashboardTypes.ts"
import { noop } from "../src/noop.ts"
import { watchStep } from "../src/watchPass.ts"
import type { WatchSession } from "../src/watchSession.ts"
import { initTestRepository, scratchDirectories } from "./execution.ts"

const scratch = scratchDirectories("makina-watch-pass-")
const spies: Array<{ mockRestore: () => void }> = []
const POLL_INTERVAL_MS = 1000
const TEST_OID_LENGTH = 40
const TEST_PR_NUMBER = 7

afterEach(() => {
  while (spies.length > 0) {
    spies.pop()?.mockRestore()
  }
})

function watchSessionFixture(root: string): WatchSession {
  const controller = new AbortController()
  return {
    sessionId: "watch-session",
    root,
    name: "Makina watch",
    control: { signal: controller.signal } as WatchSession["control"],
    mode: {} as WatchSession["mode"],
    attempted: new Set(),
    rounds: new Map(),
    said: new Map(),
    activity: { sessionId: "watch-session", startedAt: 1, now: "" },
    config: parseFactoryConfig(""),
    log: noop,
    lifetime: { signal: controller.signal } as WatchSession["lifetime"],
    notify: { notice: () => Promise.resolve() } as unknown as WatchSession["notify"],
    ports: {
      pollMs: () => POLL_INTERVAL_MS,
      source: () => Promise.resolve(undefined),
      intake: () => Promise.reject(new Error("unused")),
      read: () => Promise.reject(new Error("unused")),
      start: () => Promise.reject(new Error("unused")),
    },
  }
}

test("idle watchStep pass loads dashboard plans only once across underway check, review check, and target selection", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dashboardModule = await import("../src/dashboard.ts")
  const samplePlan: DashboardPlan = {
    slug: "0001-done",
    title: "Done",
    status: "completed",
    progress: "1/1",
    outcome: "Done",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "complete",
  }
  const loadSpy = spyOn(dashboardModule, "loadDashboardPlans").mockResolvedValue([samplePlan])
  spies.push(loadSpy)
  const step = await watchStep(watchSessionFixture(root))
  expect(step).toEqual({
    kind: "wait",
    reason: "nothing to do: no plan is waiting to be implemented",
  })
  expect(loadSpy).toHaveBeenCalledTimes(1)
})

test("watchStep polls unclosed feedbackStopped plans with withoutRound=true in followRequests", async () => {
  const root = await scratch()
  await initTestRepository(root)
  const dashboardModule = await import("../src/dashboard.ts")
  const stoppedFeedback: DashboardPlan = {
    slug: "0001-fb",
    title: "Feedback",
    status: "approved",
    progress: "1/1",
    outcome: "",
    scope: "",
    tasks: [],
    files: [],
    staged: false,
    execution: "stopped",
    checkpoint: {
      slug: "0001-fb",
      planDir: "docs/plans/0001-fb",
      baseBranch: "main",
      base: "0".repeat(TEST_OID_LENGTH),
      planBranch: "plan/0001-fb",
      integrationWorktree: root,
      startedAt: 1,
      updatedAt: 1,
      phase: "stopped",
      tasks: {},
      delivery: {
        forge: "github",
        number: TEST_PR_NUMBER,
        url: "https://github.com/a/b/pull/7",
        branch: "plan/0001-fb",
        head: "0".repeat(TEST_OID_LENGTH),
        rounds: 1,
        feedbackStopped: true,
      },
    },
  }
  const loadSpy = spyOn(dashboardModule, "loadDashboardPlans").mockResolvedValue([stoppedFeedback])
  spies.push(loadSpy)
  const starts: Array<{ slug: string; withoutRound?: boolean }> = []
  const baseSession = watchSessionFixture(root)
  const session: WatchSession = {
    ...baseSession,
    ports: {
      ...baseSession.ports,
      start: (slug, _signal, withoutRound) => {
        starts.push({ slug, withoutRound })
        return Promise.resolve({
          result: { content: "still open" },
          settled: Promise.resolve("unfinished"),
        })
      },
    },
  }
  await watchStep(session)
  expect(starts).toEqual([{ slug: "0001-fb", withoutRound: true }])
})
