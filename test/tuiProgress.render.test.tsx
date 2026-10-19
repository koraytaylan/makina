import { afterEach, expect, mock, spyOn, test } from "bun:test"
import type { Context as TuiContext } from "@opencode/plugin/tui/plugin"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal, Show } from "solid-js"
import type { FactoryProgress as FactoryProgressInfo } from "../src/factoryProgress.ts"
import { FactoryProgress, TaskProgressBar } from "../src/factoryProgressView.tsx"

const progressModule = await import("../src/factoryProgress.ts")

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  mock.restore()
})

const REVIEW_OBSERVATION_MS = 600_000
const LAST_PROGRESS_AGO_MS = 1000

const INITIAL_PROGRESS: FactoryProgressInfo = {
  slug: "0001-progress",
  phase: "running",
  completed: 3,
  total: 8,
}

function deferredProgress() {
  let resolve: (value: FactoryProgressInfo | undefined) => void = () => undefined
  let reject: (error: Error) => void = () => undefined
  const promise = new Promise<FactoryProgressInfo | undefined>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function footerHarness(sessionRoot = () => "session-root") {
  let tick: () => void = () => undefined
  const originalSetInterval = globalThis.setInterval
  const capturedSetInterval = new Proxy(originalSetInterval, {
    apply(target, receiver: unknown, args: unknown[]) {
      const [handler, interval, ...parameters] = args
      tick = () => {
        if (typeof handler === "function") Reflect.apply(handler, receiver, parameters)
      }
      return Reflect.apply(target, receiver, [() => undefined, interval])
    },
  })
  spyOn(globalThis, "setInterval").mockImplementation(capturedSetInterval)
  const cleared = spyOn(globalThis, "clearInterval")
  const load = spyOn(progressModule, "loadFactoryProgress").mockResolvedValue(INITIAL_PROGRESS)
  const context = {
    data: {
      session: { get: () => ({ location: { directory: sessionRoot() } }) },
      location: { default: () => ({ directory: "default-root" }) },
    },
    theme: { hue: { accent: { 400: "#57a3ff" } } },
  } as unknown as TuiContext
  return { context, load, tick: () => tick(), cleared }
}

test("renders the active task count as a progress bar", async () => {
  setup = await testRender(
    () => (
      <TaskProgressBar
        progress={{ slug: "0001-progress", phase: "running", completed: 3, total: 8 }}
        accent="#57a3ff"
      />
    ),
    { width: 60, height: 3 },
  )
  await setup.renderOnce()

  expect(setup.captureCharFrame()).toContain("Makina ███░░░░░░░ 3/8 tasks")
})

test.each([
  ["integrating", "integration review"],
  ["stopping", "stopping"],
  ["stopped", "stopped"],
  ["failed", "failed"],
  ["landed", "landed"],
  ["interrupted", "interrupted"],
] as const)("renders %s lifecycle progress", async (phase, label) => {
  setup = await testRender(
    () => <TaskProgressBar progress={{ ...INITIAL_PROGRESS, phase }} accent="#57a3ff" />,
    { width: 80, height: 3 },
  )
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain(`Makina ███░░░░░░░ 3/8 tasks · ${label}`)
})

test("renders review progress and remaining time in the footer", async () => {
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
        progress={{ ...INITIAL_PROGRESS, phase: "integrating", activity }}
        accent="#57a3ff"
      />
    ),
    { width: 100, height: 3 },
  )
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain("batch review 10/70")
  expect(frame).toContain("remaining")
})

test("preserves the last snapshot while a poll is in flight and ignores overlapping polls", async () => {
  const harness = footerHarness()
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8 tasks")
  expect(harness.load).toHaveBeenCalledWith("session-root", "first")

  const pending = deferredProgress()
  harness.load.mockReturnValueOnce(pending.promise)
  harness.tick()
  harness.tick()
  await setup.renderOnce()
  expect(harness.load).toHaveBeenCalledTimes(2)
  expect(setup.captureCharFrame()).toContain("3/8 tasks")

  pending.resolve({ ...INITIAL_PROGRESS, completed: 8, phase: "landed" })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("8/8 tasks · landed")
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
  expect(setup.captureCharFrame()).toContain("8/8 tasks")
  expect(setup.captureCharFrame()).not.toContain("3/8 tasks")

  setSessionId(undefined)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Makina")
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
  expect(setup.captureCharFrame()).not.toContain("Makina")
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
  expect(setup.captureCharFrame()).toContain("8/8 tasks")
  expect(setup.captureCharFrame()).not.toContain("3/8 tasks")
})

test("hides unavailable state after a completed read and recovers on the next poll", async () => {
  const harness = footerHarness()
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8 tasks")
  harness.load.mockResolvedValueOnce(undefined)
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Makina")
  harness.load.mockRejectedValueOnce(new Error("unavailable checkpoint"))
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Makina")
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8 tasks")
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
  expect(setup.captureCharFrame()).not.toContain("Makina")
})
