import { expect, test } from "bun:test"
import { reportingWait } from "../src/turnObserve.ts"

const TICK_MS = 5
const WORK_MS = 40
const QUIET_MS = 30
const FAILURE_MS = 20
const MIN_TICKS = 2

test("a long wait reports its elapsed time while it runs and stops reporting once it settles", async () => {
  const ticks: number[] = []
  const result = await reportingWait(
    (elapsed) => ticks.push(elapsed),
    new Promise((resolve) => setTimeout(() => resolve("settled"), WORK_MS)),
    TICK_MS,
  )
  expect(result).toBe("settled")
  expect(ticks.length).toBeGreaterThanOrEqual(MIN_TICKS)
  expect(ticks.every((elapsed, index) => index === 0 || elapsed >= (ticks[index - 1] ?? 0))).toBe(
    true,
  )
  const settledCount = ticks.length
  await new Promise((resolve) => setTimeout(resolve, QUIET_MS))
  expect(ticks).toHaveLength(settledCount)
})

test("a wait with no reporter returns the work's result without ticking", async () => {
  expect(await reportingWait(undefined, Promise.resolve("done"), TICK_MS)).toBe("done")
})

test("a failed wait rejects with its own error and stops reporting", async () => {
  const ticks: number[] = []
  const failure = new Error("wait failed")
  await expect(
    reportingWait(
      (elapsed) => ticks.push(elapsed),
      new Promise((_, reject) => setTimeout(() => reject(failure), FAILURE_MS)),
      TICK_MS,
    ),
  ).rejects.toBe(failure)
  const failedCount = ticks.length
  await new Promise((resolve) => setTimeout(resolve, FAILURE_MS))
  expect(ticks).toHaveLength(failedCount)
})
