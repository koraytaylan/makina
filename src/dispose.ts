import { errorMessage } from "./errorMessage.ts"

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
  await steps.reduce<Promise<void>>(async (previous, step) => {
    await previous
    try {
      await step()
    } catch (error) {
      failures.push(error)
    }
  }, Promise.resolve())
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      `${label} cleanup failed: ${failures.map(errorMessage).join("; ")}`,
    )
}
