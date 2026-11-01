import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import { RGBA } from "@opentui/core"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal, Show } from "solid-js"
import type { FactoryProgressSnapshot } from "../src/factoryProgress.ts"
import { FactoryProgress, TaskProgressBar } from "../src/opencode/factoryProgressView.tsx"

const progressModule = await import("../src/factoryProgress.ts")
const dashboardModule = await import("../src/dashboard.ts")

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

const REVIEW_OBSERVATION_MS = 600_000
const LAST_PROGRESS_AGO_MS = 1000
/** Shared footer/dashboard cause limit, in code points. */
const REASON_LIMIT = 80
const LONG_REASON_CHARS = 100
const WIDE_FRAME_WIDTH = 140
const ELAPSED_MS = 3_700_000
const SPENT_TOKENS = { input: 10_000, output: 2000, reasoning: 0, cacheRead: 500, cacheWrite: 0 }

const INITIAL_PROGRESS: FactoryProgressSnapshot = {
  slug: "0001-progress",
  phase: "running",
  completed: 3,
  total: 8,
}

function deferredProgress() {
  let resolve: (value: FactoryProgressSnapshot | undefined) => void = () => undefined
  let reject: (error: Error) => void = () => undefined
  const promise = new Promise<FactoryProgressSnapshot | undefined>(
    (resolvePromise, rejectPromise) => {
      resolve = resolvePromise
      reject = rejectPromise
    },
  )
  return { promise, resolve, reject }
}

function footerHarness(sessionRoot = () => "session-root") {
  let tick: () => void = () => undefined
  const originalSetInterval = globalThis.setInterval
  const capturedSetInterval = new Proxy(originalSetInterval, {
    apply(target, receiver: unknown, args: unknown[]) {
      const [handler, interval, ...parameters] = args
      tick = () => {
        if (typeof handler === "function") {
          Reflect.apply(handler, receiver, parameters)
        }
      }
      return Reflect.apply(target, receiver, [() => undefined, interval])
    },
  })
  spyOn(globalThis, "setInterval").mockImplementation(capturedSetInterval)
  const cleared = spyOn(globalThis, "clearInterval")
  const load = spyOn(progressModule, "loadFactoryProgress").mockResolvedValue(INITIAL_PROGRESS)
  const resolveRoot = spyOn(dashboardModule, "checkoutRoot").mockImplementation((directory) =>
    Promise.resolve(directory),
  )
  const context = {
    data: {
      session: { get: () => ({ location: { directory: sessionRoot() } }) },
      location: { default: () => ({ directory: "default-root" }) },
    },
    theme: {
      hue: { accent: { 400: "#57a3ff" } },
      text: {
        feedback: {
          error: { base: "#ff0000" },
          warning: { base: "#ffaa00" },
          success: { base: "#00ff00" },
        },
      },
    },
  } as unknown as TuiContext
  return { context, load, resolveRoot, tick: () => tick(), cleared }
}

const PALETTE = { error: "#ff0000", warning: "#ffaa00", success: "#00ff00" }
const ACCENT = "#57a3ff"

test("renders the active task count as a progress bar", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ slug: "0001-progress", phase: "running", completed: 3, total: 8 }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 60, height: 3 },
  )
  await setup.renderOnce()

  const frame = setup.captureCharFrame()
  expect(frame).toContain("███░░░░░░░ 3/8")
  expect(frame).not.toContain("Makina")
})

test.each([
  ["running", ""],
  ["integrating", ""],
  ["stopping", " · stop requested"],
  ["stopped", " · stopped"],
  ["failed", " · failed"],
  ["landed", " · complete"],
  ["interrupted", " · interrupted"],
  ["unverified", " · lock unverified"],
] as const)("renders %s lifecycle progress", async (phase, label) => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain(`███░░░░░░░ 3/8${label}`)
  expect(frame).not.toContain("integration review")
})

test("renders the run's elapsed time and token total beside its counts", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, elapsedMs: ELAPSED_MS, tokens: SPENT_TOKENS }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("███░░░░░░░ 3/8 · 1h 1m · 12.5k tok")
})

test.each([
  ["running", ACCENT],
  ["integrating", ACCENT],
  ["stopping", PALETTE.warning],
  ["stopped", PALETTE.warning],
  ["interrupted", PALETTE.warning],
  ["unverified", PALETTE.warning],
  ["failed", PALETTE.error],
  ["landed", PALETTE.success],
] as const)("colors %s progress with %s", async (phase, color) => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  const spans = setup.captureSpans().lines.flatMap((line) => line.spans)
  const bar = spans.find((span) => span.text.includes("3/8"))
  expect(bar?.fg.toInts()).toEqual(RGBA.fromHex(color).toInts())
})

test("reuses the bar for review progress once every task is accepted", async () => {
  const now = Date.now()
  const activity = {
    stage: "review" as const,
    label: "batch review",
    completed: 10,
    total: 70,
    startedAt: now - REVIEW_OBSERVATION_MS,
    updatedAt: now,
    lastProgressAt: now - LAST_PROGRESS_AGO_MS,
  }
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, completed: 8, total: 8, phase: "integrating", activity }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 100, height: 3 },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain("█░░░░░░░░░ 10/70")
  expect(frame).toContain("remaining")
  expect(frame).not.toContain("batch review")
  expect(frame).not.toContain("integration review")
  expect(frame).not.toContain("8/8")
})

test("keeps the task bar while tasks are still incomplete", async () => {
  const now = Date.now()
  const activity = {
    stage: "review" as const,
    label: "batch review",
    completed: 4,
    total: 70,
    startedAt: now - REVIEW_OBSERVATION_MS,
    updatedAt: now,
    lastProgressAt: now - LAST_PROGRESS_AGO_MS,
  }
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase: "integrating", activity }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: 100, height: 3 },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain("███░░░░░░░ 3/8")
  expect(frame).not.toContain("4/70")
})

test("preserves the last snapshot while a poll is in flight and ignores overlapping polls", async () => {
  const harness = footerHarness()
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8")
  expect(harness.load).toHaveBeenCalledWith("session-root", "first")

  const pending = deferredProgress()
  harness.load.mockReturnValueOnce(pending.promise)
  harness.tick()
  harness.tick()
  await setup.renderOnce()
  expect(harness.load).toHaveBeenCalledTimes(2)
  expect(setup.captureCharFrame()).toContain("3/8")

  pending.resolve({ ...INITIAL_PROGRESS, completed: 8, phase: "landed" })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("8/8 · complete")
})

test("reloads session props immediately and discards a previous session's late result", async () => {
  const harness = footerHarness()
  const previous = deferredProgress()
  const current = deferredProgress()
  harness.load.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
  const [sessionId, setSessionId] = createSignal<string | undefined>("first")
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId={sessionId()} />,
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  setSessionId("second")
  await setup.renderOnce()
  expect(harness.load).toHaveBeenLastCalledWith("session-root", "second")
  expect(harness.cleared).toHaveBeenCalledTimes(1)

  current.resolve({ ...INITIAL_PROGRESS, completed: 8 })
  await setup.renderOnce()
  previous.resolve(INITIAL_PROGRESS)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("8/8")
  expect(setup.captureCharFrame()).not.toContain("3/8")

  setSessionId(undefined)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("8/8")
  expect(harness.cleared).toHaveBeenCalledTimes(2)
})

test("does not restore a missing session's footer when its outstanding read resolves", async () => {
  const harness = footerHarness()
  const pending = deferredProgress()
  harness.load.mockReturnValueOnce(pending.promise)
  const [sessionId, setSessionId] = createSignal<string | undefined>("first")
  setup = await testRender(
    () => <FactoryProgress context={harness.context} sessionId={sessionId()} />,
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  setSessionId(undefined)
  await setup.renderOnce()
  pending.resolve(INITIAL_PROGRESS)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("3/8")
  expect(harness.cleared).toHaveBeenCalledTimes(1)
})

test("reloads when the session directory changes and ignores the old directory's result", async () => {
  const [directory, setDirectory] = createSignal("old-root")
  const harness = footerHarness(directory)
  const previous = deferredProgress()
  const current = deferredProgress()
  harness.load.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise)
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  setDirectory("new-root")
  await setup.renderOnce()
  expect(harness.load).toHaveBeenLastCalledWith("new-root", "first")
  current.resolve({ ...INITIAL_PROGRESS, completed: 8 })
  await setup.renderOnce()
  previous.resolve(INITIAL_PROGRESS)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("8/8")
  expect(setup.captureCharFrame()).not.toContain("3/8")
})

test("hides unavailable state after a completed read and recovers on the next poll", async () => {
  const harness = footerHarness()
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8")
  harness.load.mockResolvedValueOnce(undefined)
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("3/8")
  harness.load.mockRejectedValueOnce(new Error("unavailable checkpoint"))
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("3/8")
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8")
})

test("disposes polling on unmount and ignores an outstanding rejected read", async () => {
  const harness = footerHarness()
  const pending = deferredProgress()
  harness.load.mockReturnValueOnce(pending.promise)
  const [visible, setVisible] = createSignal(true)
  setup = await testRender(
    () => (
      <Show when={visible()}>
        <FactoryProgress context={harness.context} sessionId="first" />
      </Show>
    ),
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  setVisible(false)
  await setup.renderOnce()
  expect(harness.cleared).toHaveBeenCalledTimes(1)
  harness.tick()
  pending.reject(new Error("unavailable checkpoint"))
  await setup.renderOnce()
  expect(harness.load).toHaveBeenCalledTimes(1)
  expect(setup.captureCharFrame()).not.toContain("3/8")
})

test("reads run state from the checkout root when the session opened a subdirectory", async () => {
  const harness = footerHarness(() => "repo/packages/app")
  harness.resolveRoot.mockImplementation(() => Promise.resolve("repo"))
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  expect(harness.resolveRoot).toHaveBeenCalledWith("repo/packages/app")
  expect(harness.load).toHaveBeenLastCalledWith("repo", "first")
  harness.tick()
  await setup.renderOnce()
  // The root is resolved once per session directory, not on every poll.
  expect(harness.resolveRoot).toHaveBeenCalledTimes(1)
  expect(harness.load).toHaveBeenCalledTimes(2)
})

test("names an unverifiable lock and truncates long causes by code point", async () => {
  const reason = "é".repeat(LONG_REASON_CHARS)
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase: "unverified", reason }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: WIDE_FRAME_WIDTH, height: 3 },
  )
  await setup.renderOnce()
  const kept = "é".repeat(REASON_LIMIT - 1)
  expect(setup.captureCharFrame()).toContain(`3/8 · lock unverified · ${kept}…`)
})

test.each([
  ["running", "", PALETTE.warning],
  ["integrating", "", PALETTE.warning],
  ["landed", " · complete", PALETTE.success],
  ["failed", " · failed", PALETTE.error],
] as const)(
  "qualifies %s counts read from an unreadable plan record",
  async (phase, label, color) => {
    const readError = "plan files unreadable: tasks/0101-first.md: EACCES: permission denied"
    setup = await testRender(
      () => (
        <TaskProgressBar
          progress={{ ...INITIAL_PROGRESS, phase, readError }}
          accent={ACCENT}
          palette={PALETTE}
        />
      ),
      { width: WIDE_FRAME_WIDTH, height: 3 },
    )
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain(`3/8${label} · unreadable: ${readError}`)
    const spans = setup.captureSpans().lines.flatMap((line) => line.spans)
    const bar = spans.find((span) => span.text.includes("3/8"))
    expect(bar?.fg.toInts()).toEqual(RGBA.fromHex(color).toInts())
  },
)

test("names both a stop cause and an unreadable plan record", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ ...INITIAL_PROGRESS, phase: "stopped", reason: "user", readError: "EACCES" }}
        accent={ACCENT}
        palette={PALETTE}
      />
    ),
    { width: WIDE_FRAME_WIDTH, height: 3 },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8 · stopped · user · unreadable: EACCES")
})
