import { expect, test } from "bun:test"
import { reportingWait } from "../src/turnObserve.ts"
import { pollUntil } from "./timing.ts"

const TICK_MS = 5
const MIN_TICKS = 2
/** How long a test waits for a reporter's ticks, however late a loaded machine runs its timers. */
const TICKS_POLL = { attempts: 1000, intervalMs: TICK_MS }

/** A wait the test settles itself, so no timer decides how many ticks it sees. */
function heldWork(): {
  work: Promise<unknown>
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
} {
  let resolve: (value: unknown) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const work = new Promise((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { work, resolve, reject }
}

/**
 * Wait until a second reporter with the same interval, armed after the first wait settled, has ticked
 * {@link MIN_TICKS} times, answering whether it did: a tick the first wait still had armed would have come before them.
 */
async function laterTicks(): Promise<boolean> {
  const later: number[] = []
  const control = heldWork()
  const waiting = reportingWait((elapsed) => later.push(elapsed), control.work, TICK_MS)
  const ticked = await pollUntil(() => later.length >= MIN_TICKS, TICKS_POLL)
  control.resolve(undefined)
  await waiting
  return ticked
}

test("a long wait reports its elapsed time while it runs and stops reporting once it settles", async () => {
  const ticks: number[] = []
  const held = heldWork()
  const result = reportingWait((elapsed) => ticks.push(elapsed), held.work, TICK_MS)
  expect(await pollUntil(() => ticks.length >= MIN_TICKS, TICKS_POLL)).toBe(true)
  held.resolve("settled")
  expect(await result).toBe("settled")
  expect(ticks.every((elapsed, index) => index === 0 || elapsed >= (ticks[index - 1] ?? 0))).toBe(
    true,
  )
  const settledCount = ticks.length
  expect(await laterTicks()).toBe(true)
  expect(ticks).toHaveLength(settledCount)
})

test("a wait with no reporter returns the work's result without ticking", async () => {
  expect(await reportingWait(undefined, Promise.resolve("done"), TICK_MS)).toBe("done")
})

test("a failed wait rejects with its own error and stops reporting", async () => {
  const ticks: number[] = []
  const failure = new Error("wait failed")
  const held = heldWork()
  const failed = reportingWait((elapsed) => ticks.push(elapsed), held.work, TICK_MS)
  expect(await pollUntil(() => ticks.length > 0, TICKS_POLL)).toBe(true)
  held.reject(failure)
  await expect(failed).rejects.toBe(failure)
  const failedCount = ticks.length
  expect(await laterTicks()).toBe(true)
  expect(ticks).toHaveLength(failedCount)
})
