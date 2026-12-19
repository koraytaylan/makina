import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { pollUntil } from "@makina/core/test/timing.ts"
import type { TestRendererSetup } from "@opentui/core/testing"
import { testRender } from "@opentui/solid"
import { createSignal, Show } from "solid-js"
import { FactoryProgress } from "../src/factoryProgressView.tsx"
import { WORK_LOOK_INTERVAL_MS } from "../src/footerWork.ts"
import { deferredProgress, footerHarness, INITIAL_PROGRESS } from "./tuiProgressFixture.ts"

/** A state read failing with an errno code, as a state directory the footer cannot list does. */
const errnoError = (code: string): Error => Object.assign(new Error(`simulated ${code}`), { code })

let setup: TestRendererSetup | undefined

afterEach(async () => {
  await setup?.dispose().catch(() => undefined)
  setup = undefined
  setSystemTime()
  mock.restore()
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

test("hides a run that is gone, names unreadable state as possibly live, and recovers on the next poll", async () => {
  const harness = footerHarness()
  setup = await testRender(() => <FactoryProgress context={harness.context} sessionId="first" />, {
    width: 80,
    height: 3,
  })
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8")
  harness.load.mockRejectedValueOnce(errnoError("EACCES"))
  harness.tick()
  await setup.renderOnce()
  // The last snapshot stays, marked as unreadable, so a possibly live run never reads as gone.
  expect(setup.captureCharFrame()).toContain("3/8 · state unreadable: permission was denied")
  harness.load.mockResolvedValueOnce(undefined)
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("3/8")
  expect(setup.captureCharFrame()).not.toContain("unreadable")
  harness.load.mockRejectedValueOnce(errnoError("ENOTDIR"))
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain(
    "makina: run state unreadable: a state path is not a directory",
  )
  harness.tick()
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("3/8")
  expect(setup.captureCharFrame()).not.toContain("unreadable")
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
  expect(harness.resolveRoot.mock.calls[0]?.[0]).toBe("repo/packages/app")
  expect(harness.load).toHaveBeenLastCalledWith("repo", "first")
  harness.tick()
  await setup.renderOnce()
  // The root is resolved once per session directory, not on every poll.
  expect(harness.resolveRoot).toHaveBeenCalledTimes(1)
  expect(harness.load).toHaveBeenCalledTimes(2)
})

test("footer poll still publishes Now view when loadFactoryProgress rejects", async () => {
  const { startFooterPoll } = await import("../src/footerPoll.ts")
  const gitRepositoryModule = await import("@makina/core/gitRepository.ts")
  const factoryProgressModule = await import("@makina/core/factoryProgress.ts")
  const nowViewLoadModule = await import("@makina/core/nowViewLoad.ts")
  const { NOW } = await import("@makina/core/test/nowViewFixture.ts")
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  spyOn(factoryProgressModule, "loadFactoryProgress").mockRejectedValue(errnoError("EACCES"))
  const expectedView = { at: NOW, summary: [], cards: [], settled: [] }
  spyOn(nowViewLoadModule, "loadNowView").mockResolvedValue(expectedView as never)

  const progressCalls: (readonly [unknown, string | undefined])[] = []
  const workCalls: unknown[] = []
  const stop = startFooterPoll("repo", "session-1", {
    progress: (next, cause) => progressCalls.push([next, cause]),
    work: (view) => workCalls.push(view),
  })
  const pollAttempts = 200
  const pollMs = 5
  try {
    await pollUntil(() => workCalls.length > 0 && progressCalls.length > 0, {
      attempts: pollAttempts,
      intervalMs: pollMs,
    })
    expect(progressCalls[0]?.[0]).toBeUndefined()
    expect(progressCalls[0]?.[1]).toBeTruthy()
    expect(workCalls[0]).toEqual(expectedView)
  } finally {
    stop()
  }
})

test("footer poll backs off from active to idle cadence when no run or active work is present", async () => {
  const { IDLE_REFRESH_INTERVAL_MS, REFRESH_INTERVAL_MS, startFooterPoll } = await import(
    "../src/footerPoll.ts"
  )
  const gitRepositoryModule = await import("@makina/core/gitRepository.ts")
  const factoryProgressModule = await import("@makina/core/factoryProgress.ts")
  const nowViewLoadModule = await import("@makina/core/nowViewLoad.ts")
  const { NOTHING_RUNNING, WORKING_VIEW } = await import("./tuiProgressFixture.ts")

  const delays: number[] = []
  let nextHandler: (() => void) | undefined
  spyOn(globalThis, "setTimeout").mockImplementation(
    new Proxy(globalThis.setTimeout, {
      apply(_target, _receiver, args: unknown[]) {
        const [handler, delay] = args
        if (delay === REFRESH_INTERVAL_MS || delay === IDLE_REFRESH_INTERVAL_MS) {
          delays.push(delay)
          nextHandler = handler as () => void
          return { ref: () => undefined, unref: () => undefined }
        }
        return Reflect.apply(globalThis.setTimeout, globalThis, args)
      },
    }),
  )
  spyOn(gitRepositoryModule, "tryRepositoryRoot").mockResolvedValue("repo")
  const progressSpy = spyOn(factoryProgressModule, "loadFactoryProgress").mockResolvedValue({
    slug: "0001-p",
    phase: "running",
    completed: 1,
    total: 2,
  })
  const viewSpy = spyOn(nowViewLoadModule, "loadNowView").mockResolvedValue(WORKING_VIEW as never)

  const settledCount = { value: 0 }
  const stop = startFooterPoll("repo", "session-1", {
    progress: () => {
      settledCount.value += 1
    },
    work: () => undefined,
  })
  try {
    const attemptCap = 200
    const pollGapMs = 5
    await pollUntil(() => settledCount.value >= 1 && delays.length > 0, {
      attempts: attemptCap,
      intervalMs: pollGapMs,
    })
    expect(delays[0]).toBe(REFRESH_INTERVAL_MS)

    progressSpy.mockResolvedValueOnce(undefined)
    viewSpy.mockResolvedValueOnce(NOTHING_RUNNING as never)
    setSystemTime(new Date(Date.now() + WORK_LOOK_INTERVAL_MS + 1))
    nextHandler?.()
    await pollUntil(() => delays.length >= 2, { attempts: attemptCap, intervalMs: pollGapMs })
    expect(delays[1]).toBe(IDLE_REFRESH_INTERVAL_MS)
  } finally {
    stop()
  }
})

test("registerFactoryProgress exposes a reactive sessionId getter across session switches", async () => {
  const { registerFactoryProgress } = await import("../src/tuiProgress.ts")
  const harness = footerHarness()
  const [currentSession, setCurrentSession] = createSignal("session-one")
  let rendered: (() => unknown) | undefined
  ;(harness.context.ui as { slot?: (spec: unknown) => () => void }).slot = (spec: unknown) => {
    const entry = spec as { render: (input: { [SESSION_ID_FIELD]: string }) => unknown }
    rendered = () =>
      entry.render({
        get [SESSION_ID_FIELD]() {
          return currentSession()
        },
      })
    return () => undefined
  }
  registerFactoryProgress(harness.context)
  setup = await testRender(() => (rendered?.() ?? null) as never, { width: 80, height: 3 })
  await setup.renderOnce()
  expect(harness.load).toHaveBeenCalledWith("session-root", "session-one")

  setCurrentSession("session-two")
  await setup.renderOnce()
  await setup.renderOnce()
  expect(harness.load).toHaveBeenCalledWith("session-root", "session-two")
})
