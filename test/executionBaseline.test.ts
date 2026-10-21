import { expect, test } from "bun:test"
import { boundedMap } from "../src/executionBaseline.ts"

/** More items than the bounded fan-out, so later items wait for a free worker. */
const ITEM_COUNT = 20
/** The item whose inspection fails while the others are still queued. */
const FAILING_ITEM = 0
/** Race markers distinguishing a settled result from one still pending. */
const PENDING = "pending"
const SETTLED = () => "settled"

test("bounded inspection starts no new item once one has rejected", async () => {
  const items = Array.from({ length: ITEM_COUNT }, (_, index) => index)
  const started: number[] = []
  const failure = new Error("inspection failed")
  const pending: (() => void)[] = []
  const result = boundedMap(items, undefined, async (item) => {
    started.push(item)
    if (item === FAILING_ITEM) throw failure
    await new Promise<void>((resolve) => pending.push(resolve))
    return item
  })
  result.catch(() => undefined)
  await Bun.sleep(0)
  const firstWave = started.length
  expect(pending.length).toBeGreaterThan(0)
  // The rejection waits for the in-flight calls, so none outlives the result.
  expect(
    await Promise.race([result.then(SETTLED, SETTLED), Bun.sleep(0).then(() => PENDING)]),
  ).toBe(PENDING)
  for (const release of pending.splice(0)) release()
  await expect(result).rejects.toBe(failure)
  expect(pending).toHaveLength(0)
  expect(started).toHaveLength(firstWave)
  expect(firstWave).toBeLessThan(ITEM_COUNT)
})

test("bounded inspection keeps input order", async () => {
  const items = Array.from({ length: ITEM_COUNT }, (_, index) => index)
  expect(
    await boundedMap(items, undefined, async (item) => {
      await Bun.sleep(ITEM_COUNT - item)
      return item * 2
    }),
  ).toEqual(items.map((item) => item * 2))
})
