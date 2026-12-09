import { expect, test } from "bun:test"
import { PlanningPool } from "../src/planningPool.ts"

/** The bound the pools start with while their slots are all held. */
const HELD_SLOTS = 3
/** How many callers queue behind the held slots. */
const QUEUED_CALLERS = 4
/** The bound a pool is lowered to. */
const LOWERED_LIMIT = 1
/** The bound a one-slot pool is raised to. */
const RAISED_LIMIT = 2

/** Whether `work` settles once every microtask queued so far has run, read on the next macrotask. */
function grantedNow(work: Promise<unknown>): Promise<boolean> {
  return Promise.race([
    work.then(() => true),
    new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
  ])
}

/** `count` slot requests on `pool`, each with a signal of its own. */
function acquireMany(pool: PlanningPool, count: number): Promise<() => void>[] {
  return Array.from({ length: count }, () => pool.acquire(new AbortController().signal))
}

test("a lowered bound holds every released slot until the running count is under it", async () => {
  const pool = new PlanningPool(HELD_SLOTS)
  const [first, second, third] = await Promise.all(acquireMany(pool, HELD_SLOTS))
  const waiters = acquireMany(pool, QUEUED_CALLERS)
  pool.setLimit(LOWERED_LIMIT)
  first()
  second()
  expect(await Promise.all(waiters.map(grantedNow))).toEqual([false, false, false, false])
  third()
  expect(await Promise.all(waiters.map(grantedNow))).toEqual([true, false, false, false])
  ;(await waiters[0])()
  expect(await Promise.all(waiters.map(grantedNow))).toEqual([true, true, false, false])
})

test("a raised bound wakes the oldest waiters before a later caller", async () => {
  const pool = new PlanningPool(LOWERED_LIMIT)
  const first = await pool.acquire(new AbortController().signal)
  const queued = pool.acquire(new AbortController().signal)
  expect(await grantedNow(queued)).toBe(false)
  pool.setLimit(RAISED_LIMIT)
  const later = new AbortController()
  const newcomer = pool.acquire(later.signal)
  expect(await grantedNow(queued)).toBe(true)
  expect(await grantedNow(newcomer)).toBe(false)
  later.abort(new Error("newcomer withdrawn"))
  await expect(newcomer).rejects.toThrow("newcomer withdrawn")
  first()
  ;(await queued)()
  expect(pool.saturated()).toBe(false)
})
