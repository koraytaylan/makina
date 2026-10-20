import { expect, test } from "bun:test"
import {
  findSequentially,
  foldSequentially,
  forEachSequentially,
  mapSequentially,
  REPEAT,
  repeatSequentially,
} from "../src/sequential.ts"

/** The attempt at which the repeating step settles. */
const SETTLING_ATTEMPT = 2
/** The item whose visit rejects or matches. */
const PIVOT = 2

/** Resolve on a later macrotask so overlapping visits would interleave. */
const later = <T>(value: T): Promise<T> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(value), 0)
  })

/** Record visit start and end events and the peak overlap of concurrent visits. */
function tracer() {
  const state = { events: [] as string[], active: 0, peak: 0 }
  return {
    state,
    async run<T>(label: string, value: T): Promise<T> {
      state.active += 1
      state.peak = Math.max(state.peak, state.active)
      state.events.push(`start ${label}`)
      const result = await later(value)
      state.events.push(`end ${label}`)
      state.active -= 1
      return result
    },
  }
}

test("repeatSequentially numbers ordered attempts until a step settles", async () => {
  const attempts: number[] = []
  const result = await repeatSequentially(async (attempt) => {
    attempts.push(await later(attempt))
    return attempt < SETTLING_ATTEMPT ? REPEAT : `settled at ${attempt}`
  })
  expect(result).toBe(`settled at ${SETTLING_ATTEMPT}`)
  expect(attempts).toEqual([0, 1, SETTLING_ATTEMPT])
})

test("forEachSequentially visits a snapshot strictly in order", async () => {
  const trace = tracer()
  const items = ["a", "b", "c"]
  await forEachSequentially(items, async (item, index) => {
    if (index === 0) items.push("late")
    await trace.run(`${index}:${item}`, item)
  })
  expect(trace.state.peak).toBe(1)
  expect(trace.state.events).toEqual([
    "start 0:a",
    "end 0:a",
    "start 1:b",
    "end 1:b",
    "start 2:c",
    "end 2:c",
  ])
})

test("forEachSequentially stops at the first rejection", async () => {
  const visited: number[] = []
  const items = [1, PIVOT, PIVOT + 1]
  const run = forEachSequentially(items, async (item) => {
    visited.push(item)
    if (item === PIVOT) throw new Error("pivot failed")
    await later(item)
  })
  await expect(run).rejects.toThrow("pivot failed")
  expect(visited).toEqual([1, PIVOT])
})

test("findSequentially returns the first defined result without visiting the rest", async () => {
  const visited: number[] = []
  const items = [1, PIVOT, PIVOT + 1, PIVOT + PIVOT]
  const found = await findSequentially(items, async (item) => {
    visited.push(item)
    return item === PIVOT ? await later(`found ${item}`) : undefined
  })
  expect(found).toBe(`found ${PIVOT}`)
  expect(visited).toEqual([1, PIVOT])
  expect(await findSequentially(new Set<number>(), () => later("never"))).toBeUndefined()
  expect(await findSequentially([1], () => later(undefined))).toBeUndefined()
})

test("mapSequentially and foldSequentially keep input order across iterables", async () => {
  const trace = tracer()
  const mapped = await mapSequentially(
    new Map([
      ["x", "one"],
      ["y", "two"],
    ]),
    ([key, value], index) => trace.run(key, `${index}:${key}=${value}`),
  )
  expect(trace.state.peak).toBe(1)
  expect(mapped).toEqual(["0:x=one", "1:y=two"])
  const folded = await foldSequentially(["a", "b", "c"], "", (text, item, index) =>
    later(`${text}${item}${index}`),
  )
  expect(folded).toBe("a0b1c2")
  expect(await foldSequentially([], "initial", () => later("never"))).toBe("initial")
})
