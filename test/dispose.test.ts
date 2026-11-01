import { expect, test } from "bun:test"
import { aggregateFailures, disposeInOrder, failAfterCleanup, settleAll } from "../src/dispose.ts"

test("ordered cleanup runs every later step after a failing one and still rejects", async () => {
  const order: string[] = []
  const step = (name: string, failure?: Error) => async (): Promise<void> => {
    await Promise.resolve()
    order.push(name)
    if (failure) {
      throw failure
    }
  }
  const repairFailure = new Error("repair session finish failed")
  const drainFailure = new Error("drain failed")
  const outcome = disposeInOrder(
    [
      step("planning"),
      step("repairs", repairFailure),
      step("sessions"),
      step("drain", drainFailure),
    ],
    "makina plugin",
  )
  const error = await outcome.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(order).toEqual(["planning", "repairs", "sessions", "drain"])
  expect(error).toBeInstanceOf(AggregateError)
  expect((error as AggregateError).errors).toEqual([repairFailure, drainFailure])
  expect((error as AggregateError).message).toBe(
    "makina plugin cleanup failed: repair session finish failed; drain failed",
  )
})

test("ordered cleanup keeps its step order strictly sequential and resolves when all succeed", async () => {
  const events: string[] = []
  const slow = async (): Promise<void> => {
    events.push("first:start")
    await new Promise((resolveStep) => setTimeout(resolveStep, 1))
    events.push("first:end")
  }
  const fast = (): Promise<void> => {
    events.push("second")
    return Promise.resolve()
  }
  await disposeInOrder([slow, fast], "makina plugin")
  expect(events).toEqual(["first:start", "first:end", "second"])
})

test("ordered cleanup names its owner in the aggregated failure", async () => {
  const failure = new Error("hook release failed")
  await expect(
    disposeInOrder([() => Promise.reject(failure)], "makina session adapter"),
  ).rejects.toThrow("makina session adapter cleanup failed: hook release failed")
})

test("cleanup after a failure runs every step and rethrows the original failure unchanged", async () => {
  const original = new Error("registration failed")
  const events: string[] = []
  const step = (name: string) => () => {
    events.push(name)
    return Promise.resolve()
  }
  const outcome = await failAfterCleanup(original, [step("first"), step("second")], "makina plugin")
    .then(() => undefined)
    .catch((error: unknown) => error)
  expect(outcome).toBe(original)
  expect(events).toEqual(["first", "second"])
})

test("a failing cleanup keeps the original failure first beside the cleanup failure", async () => {
  const original = new Error("setup failed")
  const leak = new Error("hook release failed")
  const events: string[] = []
  const outcome = await failAfterCleanup(
    original,
    [
      () => Promise.reject(leak),
      () => {
        events.push("later")
        return Promise.resolve()
      },
    ],
    "makina session adapter",
  )
    .then(() => undefined)
    .catch((error: unknown) => error)
  expect(events).toEqual(["later"])
  expect(outcome).toBeInstanceOf(AggregateError)
  const aggregate = outcome as AggregateError
  expect(aggregate.message).toBe("setup failed")
  expect(aggregate.cause).toBe(original)
  expect(aggregate.errors[0]).toBe(original)
  expect(aggregate.errors).toHaveLength(2)
  const cleanup = aggregate.errors[1] as AggregateError
  expect(cleanup.message).toBe("makina session adapter cleanup failed: hook release failed")
  expect(cleanup.errors).toEqual([leak])
})

test("aggregated failures keep every cause in order and name each one after the prefix", () => {
  expect(aggregateFailures([], "factory workers failed")).toBeUndefined()
  const first = new Error("first worker crashed")
  const failure = aggregateFailures([first, "plain reason"], "factory workers failed")
  expect(failure).toBeInstanceOf(AggregateError)
  expect(failure?.errors).toEqual([first, "plain reason"])
  expect(failure?.message).toBe("factory workers failed: first worker crashed; plain reason")
})

test("settling awaits every promise and aggregates rejections in order with a count-aware prefix", async () => {
  await settleAll([Promise.resolve(1), undefined], "unused")
  let lateSettled = false
  const late = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
    lateSettled = true
  })
  const first = new Error("first run failed")
  const failure = await settleAll(
    [Promise.reject(first), late, Promise.reject("second reason")],
    (failed) => `cleanup failed for ${failed} run(s)`,
  ).catch((error: unknown) => error)
  expect(lateSettled).toBe(true)
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors).toEqual([first, "second reason"])
  expect((failure as AggregateError).message).toBe(
    "cleanup failed for 2 run(s): first run failed; second reason",
  )
  await expect(settleAll([Promise.reject(first)], "workers failed")).rejects.toThrow(
    "workers failed: first run failed",
  )
})
