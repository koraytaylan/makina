/**
 * The run panel's polls, rendered through the real OpenTUI runtime: what it says before its first
 * poll settles, that an older load never replaces a newer one, that a poll never starts while one is in
 * flight, and that a failed read is visible while the view is drawn without freezing the rest of it.
 */

import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import type { NowViewInputs } from "@makina/core/nowViewInputs.ts"
import { WAITING_FOR_CHAT_NOTE } from "@makina/core/planningCard.ts"
import { inputs, NOW, reading } from "@makina/core/test/nowViewFixture.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { TRACKER_LOOK_FRESH_MS } from "../src/tuiSidebarLive.ts"
import {
  SIDEBAR_IDLE_REFRESH_INTERVAL_MS,
  SIDEBAR_REFRESH_INTERVAL_MS,
} from "../src/tuiSidebarPoll.ts"
import { NARROW, SCENARIOS, WIDE } from "./nowPanelScenarios.ts"
import {
  captureSidebarPoll,
  serveNowInputs,
  sidebarClaim,
  sidebarContext,
  waitForFrame,
} from "./tuiSidebarFixture.ts"

const HEIGHT = 40

/** How many times the long failure repeats a path, so it is wider than the narrow panel. */
const REPEATS = 8

const REST_MESSAGE = "Nothing is running."

const MINUTE_MS = 60_000

/** The modules whose reads each test serves. */
const gitRepositoryModule = await import("@makina/core/gitRepository.ts")
const taskLogModule = await import("@makina/core/taskLogFile.ts")

/** The loads of the stale-load test: the first two overlap, the third starts after both ended. */
const OVERLAPPING_LOADS = 2

const LATER_LOAD = 3

/** Waits for the view's loads, at this many milliseconds a look. */
const LOAD_WAIT = { attempts: 800, intervalMs: 5 }

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  setSystemTime()
  mock.restore()
})

/** Renders the run panel of a session whose checkout is `repo`, `width` columns wide. */
async function renderPanel(width = WIDE): Promise<TestRendererSetup> {
  setSystemTime(new Date(NOW))
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  const claim = sidebarClaim(sidebarContext("repo"))
  setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
    width,
    height: HEIGHT,
  })
  return setup
}

/** The inputs of an implementing run with three tasks at work. */
function scenarioInputs(): NowViewInputs {
  const found = SCENARIOS.find((candidate) => candidate.name === "an implementing run")
  if (found === undefined) {
    throw new Error("No implementing scenario")
  }
  return found.make()
}

/** The inputs of a checkout whose watch is on, as `title` says it waits for work. */
function watching(title: string): NowViewInputs {
  return inputs({
    watch: { kind: "on", since: NOW, now: title },
    settings: { delivers: false, selection: "the approved plans" },
  })
}

test("before its first poll settles the run panel says it is loading, never that nothing runs", async () => {
  captureSidebarPoll()
  const first = Promise.withResolvers<NowViewInputs>()
  const load = serveNowInputs().mockReturnValueOnce(first.promise)
  const panel = await renderPanel()
  expect(await pollUntil(() => load.mock.calls.length > 0, LOAD_WAIT)).toBe(true)
  const loading = await waitForFrame(panel, "Loading Makina runs…")
  expect(loading).not.toContain(REST_MESSAGE)
  first.resolve(watching("waiting for work"))
  await waitForFrame(panel, [REST_MESSAGE, "waiting for work"])
})

test("the panel reuses its plan cache and accepts tracker data minutes old across polls", async () => {
  const poll = captureSidebarPoll()
  const load = serveNowInputs().mockResolvedValue(watching("waiting for work"))
  const panel = await renderPanel()
  await waitForFrame(panel, REST_MESSAGE)
  expect(load.mock.calls[0]).toEqual([
    "repo",
    { workFreshMs: TRACKER_LOOK_FRESH_MS, backgroundTracker: true, planPoll: expect.any(Object) },
  ])
  poll.run()
  expect(await pollUntil(() => load.mock.calls.length > 1, LOAD_WAIT)).toBe(true)
  expect(load.mock.calls[1]?.[1]?.planPoll).toBe(load.mock.calls[0]?.[1]?.planPoll)
  expect(TRACKER_LOOK_FRESH_MS).toBeGreaterThanOrEqual(MINUTE_MS)
})

test("the panel backs off while planning waits for the chat and returns to live polling when it resumes", async () => {
  const poll = captureSidebarPoll()
  const card = reading({ kind: "planning", note: WAITING_FOR_CHAT_NOTE })
  const load = serveNowInputs().mockResolvedValue(inputs({ workCards: [card] }))
  const panel = await renderPanel()
  await waitForFrame(panel, "idle, waiting for this chat")
  poll.run()
  expect(await pollUntil(() => poll.delay === SIDEBAR_IDLE_REFRESH_INTERVAL_MS, LOAD_WAIT)).toBe(
    true,
  )
  load.mockResolvedValue(inputs({ workCards: [{ ...card, note: "Writing the plan" }] }))
  poll.run()
  expect(await pollUntil(() => poll.delay === SIDEBAR_REFRESH_INTERVAL_MS, LOAD_WAIT)).toBe(true)
})

test("a failed checkout lookup is displayed and retried at the next poll", async () => {
  const poll = captureSidebarPoll()
  const load = serveNowInputs().mockResolvedValue(watching("waiting for work"))
  const rootLookup = spyOn(gitRepositoryModule, "tryRepositoryRoot")
    .mockRejectedValueOnce(new Error("checkout lookup failed"))
    .mockResolvedValue("repo")
  const claim = sidebarClaim(sidebarContext("repo/packages/app"))
  setup = await testRender(() => claim({ [SESSION_ID_FIELD]: "sidebar" } as never) as never, {
    width: WIDE,
    height: HEIGHT,
  })
  const failed = await waitForFrame(setup, "checkout lookup failed")
  expect(failed).not.toContain(REST_MESSAGE)
  expect(rootLookup.mock.calls[0]?.[1]).toMatchObject({
    strict: true,
    timeoutMs: expect.any(Number),
  })
  expect(load).not.toHaveBeenCalled()
  poll.run()
  await waitForFrame(setup, [REST_MESSAGE, "waiting for work"])
  expect(load).toHaveBeenCalledTimes(1)
  expect(load.mock.calls.at(-1)?.[0]).toBe("repo")
})

test("a poll that fails before any view is drawn is named, and the next poll draws the view", async () => {
  const poll = captureSidebarPoll()
  serveNowInputs()
    .mockRejectedValueOnce(new Error("the state home is unreadable"))
    .mockResolvedValue(watching("waiting for work"))
  const panel = await renderPanel()
  const failed = await waitForFrame(panel, "makina: the state home is unreadable")
  expect(failed).not.toContain("Loading Makina runs")
  expect(failed).not.toContain(REST_MESSAGE)
  poll.run()
  await waitForFrame(panel, [REST_MESSAGE, "waiting for work"])
})

test("a poll that fails under a drawn view keeps the view and names the failure under its header", async () => {
  const poll = captureSidebarPoll()
  serveNowInputs()
    .mockResolvedValueOnce(watching("waiting for work"))
    .mockRejectedValueOnce(new Error("disk went away"))
  const panel = await renderPanel()
  await waitForFrame(panel, [REST_MESSAGE, "waiting for work"])
  poll.run()
  const frame = await waitForFrame(panel, "makina: refresh failed: disk went away")
  expect(frame).toContain("waiting for work")
})

test("a part of the view that could not be read is a line under the header and the rest stands", async () => {
  captureSidebarPoll()
  serveNowInputs().mockResolvedValue({
    ...watching("waiting for work"),
    failures: ["the stage record cannot be read: bad record"],
  })
  const frame = await waitForFrame(await renderPanel(), [
    "makina: the stage record cannot be read: bad record",
    REST_MESSAGE,
  ])
  expect(frame).toContain("waiting for work")
})

test("a failure longer than the panel is one line that keeps its subject and the end of its cause", async () => {
  captureSidebarPoll()
  serveNowInputs().mockResolvedValue({
    ...watching("waiting for work"),
    failures: [`0001-a: ENOENT ${"/very/long/path".repeat(REPEATS)}/stages.json: missing`],
  })
  const frame = await waitForFrame(await renderPanel(NARROW), ["makina: 0001-a: "])
  const line = frame.split("\n").find((candidate) => candidate.includes("makina: 0001-a: "))
  expect(line?.trimEnd().length).toBeLessThanOrEqual(NARROW)
  expect(line).toContain("…")
  expect(line?.trimEnd().endsWith("ng")).toBe(true)
})

/** The implementing run with its third task retitled `title`. */
function retitled(title: string): NowViewInputs {
  const base = scenarioInputs()
  return {
    ...base,
    plans: base.plans.map((plan) => ({
      ...plan,
      tasks: plan.tasks.map((task) => {
        if (task.id === "t3") {
          return { ...task, title }
        }
        return task
      }),
    })),
  }
}

/** The row and column of the first frame line containing `needle`. */
function locate(frame: string, needle: string): { x: number; y: number } {
  const lines = frame.split("\n")
  const y = lines.findIndex((line) => line.includes(needle))
  if (y < 0) {
    throw new Error(`The frame shows no ${needle}`)
  }
  return { x: (lines[y] ?? "").indexOf(needle), y }
}

test("an older load that finishes last never replaces a newer snapshot", async () => {
  const poll = captureSidebarPoll()
  const stale = Promise.withResolvers<NowViewInputs>()
  const fresh = Promise.withResolvers<NowViewInputs>()
  spyOn(taskLogModule, "readTaskLog").mockResolvedValue([])
  const load = serveNowInputs()
    .mockResolvedValueOnce(retitled("First title"))
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(fresh.promise)
  const panel = await renderPanel()
  const first = await waitForFrame(panel, "First title")
  poll.run()
  expect(await pollUntil(() => load.mock.calls.length >= OVERLAPPING_LOADS, LOAD_WAIT)).toBe(true)
  // A press loads again at once, so its load overlaps the poll's and is the newer of the two.
  const card = locate(first, "First title")
  await panel.mockMouse.click(card.x, card.y)
  expect(await pollUntil(() => load.mock.calls.length >= LATER_LOAD, LOAD_WAIT)).toBe(true)
  fresh.resolve(retitled("Newer title"))
  await waitForFrame(panel, "Newer title")
  stale.resolve(retitled("Older title"))
  await Bun.sleep(LOAD_WAIT.intervalMs * LATER_LOAD)
  const frame = await waitForFrame(panel, "Newer title")
  expect(frame).not.toContain("Older title")
})

test("a poll never starts while one is in flight", async () => {
  const poll = captureSidebarPoll()
  const slow = Promise.withResolvers<NowViewInputs>()
  const load = serveNowInputs().mockReturnValueOnce(slow.promise)
  const panel = await renderPanel()
  expect(await pollUntil(() => load.mock.calls.length === 1, LOAD_WAIT)).toBe(true)
  poll.run()
  poll.run()
  await Bun.sleep(LOAD_WAIT.intervalMs * OVERLAPPING_LOADS)
  expect(load.mock.calls.length).toBe(1)
  slow.resolve(watching("waiting for work"))
  await waitForFrame(panel, "waiting for work")
})
