import { expect, test } from "bun:test"
import {
  createKeyedSerializer,
  createSerializer,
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

/** Enough ordered steps that a promise chain linking every attempt would be a real cost. */
const LONG_SEQUENCE = 200_000

test("long sequences settle in order without chaining one promise per attempt", async () => {
  let expected = 0
  let ordered = true
  await forEachSequentially(
    Array.from({ length: LONG_SEQUENCE }, (_, index) => index),
    (item) => {
      ordered &&= item === expected
      expected += 1
      return Promise.resolve()
    },
  )
  expect(ordered).toBe(true)
  expect(expected).toBe(LONG_SEQUENCE)
  const settled = await repeatSequentially((attempt) =>
    Promise.resolve(attempt < LONG_SEQUENCE ? REPEAT : attempt),
  )
  expect(settled).toBe(LONG_SEQUENCE)
})

test("a step that throws synchronously rejects the sequence instead of escaping", async () => {
  const failure = new Error("synchronous step failure")
  const attempts: number[] = []
  const run = repeatSequentially((attempt): Promise<typeof REPEAT> => {
    attempts.push(attempt)
    if (attempt === PIVOT) throw failure
    return Promise.resolve(REPEAT)
  })
  await expect(run).rejects.toBe(failure)
  expect(attempts).toEqual([0, 1, PIVOT])
})

test("createSerializer runs steps in call order and survives a failed step", async () => {
  const trace = tracer()
  const serialize = createSerializer()
  const first = serialize(() => trace.run("first", 1))
  const failing = serialize(async () => {
    await trace.run("failing", 0)
    throw new Error("step failed")
  })
  const synchronousThrow = serialize((): Promise<number> => {
    throw new Error("sync failure")
  })
  const last = serialize(() => trace.run("last", 2))
  expect(await first).toBe(1)
  await expect(failing).rejects.toThrow("step failed")
  await expect(synchronousThrow).rejects.toThrow("sync failure")
  expect(await last).toBe(2)
  expect(trace.state.peak).toBe(1)
  expect(trace.state.events).toEqual([
    "start first",
    "end first",
    "start failing",
    "end failing",
    "start last",
    "end last",
  ])
})

test("createSerializer queues are independent", async () => {
  const trace = tracer()
  const left = createSerializer()
  const right = createSerializer()
  await Promise.all([left(() => trace.run("left", 1)), right(() => trace.run("right", 2))])
  expect(trace.state.peak).toBe(2)
})

/** Wait until every settled step's detached idle-key cleanup has run. */
const cleanupsSettled = (): Promise<void> => later(undefined)

test("createKeyedSerializer runs one key's steps in submission order", async () => {
  const trace = tracer()
  const serializer = createKeyedSerializer()
  const results = await Promise.all(
    ["first", "second", "third"].map((label, index) =>
      serializer.run("plan", () => trace.run(label, index)),
    ),
  )
  expect(results).toEqual([0, 1, PIVOT])
  expect(trace.state.peak).toBe(1)
  expect(trace.state.events).toEqual([
    "start first",
    "end first",
    "start second",
    "end second",
    "start third",
    "end third",
  ])
})

test("createKeyedSerializer isolates a failed step to its own caller", async () => {
  const trace = tracer()
  const serializer = createKeyedSerializer()
  const failing = serializer.run("plan", async () => {
    await trace.run("failing", 0)
    throw new Error("step failed")
  })
  const synchronousThrow = serializer.run("plan", (): Promise<number> => {
    throw new Error("sync failure")
  })
  const next = serializer.run("plan", () => trace.run("next", 1))
  await expect(failing).rejects.toThrow("step failed")
  await expect(synchronousThrow).rejects.toThrow("sync failure")
  expect(await next).toBe(1)
  expect(trace.state.events).toEqual(["start failing", "end failing", "start next", "end next"])
})

test("createKeyedSerializer runs different keys independently", async () => {
  const trace = tracer()
  const serializer = createKeyedSerializer()
  await Promise.all([
    serializer.run("left", () => trace.run("left", 1)),
    serializer.run("right", () => trace.run("right", PIVOT)),
  ])
  expect(trace.state.peak).toBe(PIVOT)
})

test("createKeyedSerializer removes a key once its queue is idle, even after a failure", async () => {
  const serializer = createKeyedSerializer()
  const first = serializer.run("plan", () => later("first"))
  const failing = serializer.run("plan", () => Promise.reject(new Error("step failed")))
  serializer.run("other", () => later("other"))
  expect(serializer.size).toBe(PIVOT)
  expect(await first).toBe("first")
  // A step still queued behind a settled one keeps its key registered.
  expect(serializer.size).toBeGreaterThan(0)
  await expect(failing).rejects.toThrow("step failed")
  await cleanupsSettled()
  expect(serializer.size).toBe(0)
  // A key that went idle starts a fresh queue on its next step.
  expect(await serializer.run("plan", () => later("again"))).toBe("again")
  await cleanupsSettled()
  expect(serializer.size).toBe(0)
})
