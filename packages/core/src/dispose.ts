import { errorMessage } from "./errorMessage.ts"
import { forEachSequentially } from "./sequential.ts"

/**
 * Combine collected cleanup failures into one error that keeps every cause and
 * names each in its message, as `<prefix>: <first>; <second>…`.
 * @param failures Every collected failure, in the order they should be reported.
 * @param prefix Names the failed cleanup ahead of the joined failure messages.
 * @returns The aggregate to throw, or `undefined` when nothing failed.
 */
export function aggregateFailures(
  failures: readonly unknown[],
  prefix: string,
): AggregateError | undefined {
  if (failures.length === 0) {
    return
  }
  return new AggregateError(failures, `${prefix}: ${failures.map(errorMessage).join("; ")}`)
}

/**
 * Await every promise concurrently, then report all rejections together in order.
 * @param prefix Names the failed work, or derives that name from the failure count.
 * @throws {AggregateError} After every promise has settled, when any of them rejected.
 */
export async function settleAll(
  promises: Iterable<unknown>,
  prefix: string | ((failed: number) => string),
): Promise<void> {
  const failures = (await Promise.allSettled(promises)).flatMap((result) => {
    if (result.status === "rejected") {
      return [result.reason]
    }
    return []
  })
  let choice: string
  if (typeof prefix === "function") {
    choice = prefix(failures.length)
  } else {
    choice = prefix
  }
  const failure = aggregateFailures(failures, choice)
  if (failure) {
    throw failure
  }
}

/**
 * Run teardown steps one after another in their given order. A failing step
 * never skips a later one, so later hooks are still released and later runs
 * still drained when an earlier step cannot finish.
 * @param label Names the owner in the aggregated failure, as `<label> cleanup failed: …`.
 * @throws {AggregateError} After every step has run, when any of them failed.
 */
export async function disposeInOrder(
  steps: readonly (() => Promise<unknown>)[],
  label: string,
): Promise<void> {
  const failures: unknown[] = []
  // Each step starts only after the previous one settles; teardown order is part of the contract.
  await forEachSequentially(steps, async (step) => {
    try {
      await step()
    } catch (error) {
      failures.push(error)
    }
  })
  const failure = aggregateFailures(failures, `${label} cleanup failed`)
  if (failure) {
    throw failure
  }
}

/**
 * Release what a failed step left installed, in order, then rethrow the
 * original failure. When the release also fails, an AggregateError names the
 * original failure first (also as its cause and message) and keeps the cleanup
 * failures second, so neither cause is lost.
 * @param error The failure that interrupted setup; it always comes first.
 * @param steps Teardown steps run through {@link disposeInOrder}.
 * @param label Names the owner in the aggregated cleanup failure.
 * @throws {unknown} Always: the original failure, or both failures aggregated.
 */
export async function failAfterCleanup(
  error: unknown,
  steps: readonly (() => Promise<unknown>)[],
  label: string,
): Promise<never> {
  try {
    await disposeInOrder(steps, label)
  } catch (cleanup) {
    // Biome's useErrorCause ignores the options argument of AggregateError, so the
    // cause is defined as the same non-enumerable own property the options set.
    throw Object.defineProperty(
      new AggregateError([error, cleanup], errorMessage(error)),
      "cause",
      {
        value: error,
        writable: true,
        configurable: true,
      },
    )
  }
  throw error
}
