import { expect, test } from "bun:test"
import { mapBounded } from "../src/sequential.ts"
import { later, PIVOT, tracer } from "./sequentialHarness.ts"

/** More items than the bounded width, so later items wait for a free slot. */
const BOUNDED_ITEMS = 9

/** The in-flight cap the bounded tests request. */
const BOUNDED_WIDTH = 3

test("mapBounded keeps input order, never exceeds its width and counts completions", async () => {
  const items = Array.from({ length: BOUNDED_ITEMS }, (_, index) => index)
  const trace = tracer()
  const done: number[] = []
  const results = await mapBounded(
    items,
    BOUNDED_WIDTH,
    // Later items finish first, so completion order differs from input order.
    async (item, index) => {
      await Bun.sleep(BOUNDED_ITEMS - item)
      return trace.run(String(index), item * 2)
    },
    { onDone: (completed) => done.push(completed) },
  )
  expect(results).toEqual(items.map((item) => item * 2))
  expect(trace.state.peak).toBeLessThanOrEqual(BOUNDED_WIDTH)
  expect(trace.state.peak).toBeGreaterThan(1)
  expect(done).toEqual(items.map((index) => index + 1))
  expect(await mapBounded([], BOUNDED_WIDTH, () => Promise.resolve(0))).toEqual([])
})

test("mapBounded aborts in-flight siblings, starts nothing new and rethrows the first failure", async () => {
  const items = Array.from({ length: BOUNDED_ITEMS }, (_, index) => index)
  const failure = new Error("first failure")
  const started: number[] = []
  const aborted: unknown[] = []
  const done: number[] = []
  const result = mapBounded(
    items,
    BOUNDED_WIDTH,
    async (item, _index, signal) => {
      started.push(item)
      if (item === PIVOT) {
        await later(undefined)
        throw failure
      }
      // In-flight siblings settle only when aborted, then fail with a later error.
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))
      aborted.push(signal.reason)
      throw new Error("later sibling failure")
    },
    { onDone: (completed) => done.push(completed) },
  )
  await expect(result).rejects.toBe(failure)
  expect(started).toEqual(items.slice(0, BOUNDED_WIDTH))
  expect(aborted).toHaveLength(BOUNDED_WIDTH - 1)
  for (const reason of aborted) {
    expect((reason as Error).cause).toBe(failure)
  }
  expect(done).toEqual([])
})

test("mapBounded checks its parent before each item and links it to the item signal", async () => {
  const parent = new AbortController()
  const stop = new Error("user stop")
  const started: number[] = []
  const result = mapBounded(
    Array.from({ length: BOUNDED_ITEMS }, (_, index) => index),
    1,
    (item, _index, signal) => {
      started.push(item)
      if (item === PIVOT) {
        parent.abort(stop)
      }
      expect(signal.aborted).toBe(item === PIVOT)
      return Promise.resolve(item)
    },
    { parent: parent.signal },
  )
  await expect(result).rejects.toBe(stop)
  expect(started).toEqual([0, 1, PIVOT])
})
