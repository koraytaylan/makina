import { expect, test } from "bun:test"
import { within } from "@makina/core/test/timing.ts"
import type { FramedLine } from "../src/mcpMessages.ts"
import { untilStopped } from "../src/stopInput.ts"

/** Bound on each pull, so a stop that fails to end the input fails the test instead of hanging it. */
const PULL_TIMEOUT_MS = 5000

/** An input whose every pull stays pending, so only the stop signal can end the stream. */
const stalledInput: AsyncIterable<FramedLine> = {
  [Symbol.asyncIterator]: () => ({
    next: () => new Promise<IteratorResult<FramedLine>>(() => undefined),
  }),
}

test("a signal that is already aborted ends the input on its first pull and reports the end once", async () => {
  const controller = new AbortController()
  controller.abort()
  let ends = 0
  const input = untilStopped(stalledInput, controller.signal, () => {
    ends += 1
  })[Symbol.asyncIterator]()
  const step = await within(input.next(), "pull after an aborted start", PULL_TIMEOUT_MS)
  expect(step).toEqual({ done: true, value: undefined })
  await input.next()
  expect(ends).toBe(1)
})

test("an input read that rejects ends the input once and rethrows the read's own error", async () => {
  const failing: AsyncIterable<FramedLine> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(new Error("stdin read failed")),
    }),
  }
  let ends = 0
  const input = untilStopped(failing, new AbortController().signal, () => {
    ends += 1
  })[Symbol.asyncIterator]()
  await expect(within(input.next(), "pull of a failing read", PULL_TIMEOUT_MS)).rejects.toThrow(
    "stdin read failed",
  )
  expect(ends).toBe(1)
})

test("return() ends the input without waiting on a pending read, and reports the end once", async () => {
  let ends = 0
  const input = untilStopped(stalledInput, new AbortController().signal, () => {
    ends += 1
  })[Symbol.asyncIterator]()
  const returned = await within(
    Promise.resolve(input.return?.()),
    "return of a pending input",
    PULL_TIMEOUT_MS,
  )
  expect(returned).toEqual({ done: true, value: undefined })
  await input.return?.()
  expect(ends).toBe(1)
})
