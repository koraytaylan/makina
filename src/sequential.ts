/**
 * Ordered asynchronous iteration. Host work that must observe its predecessor
 * (persisted checkpoints, shared hashes, Git state, replacement sessions, stop
 * rechecks) runs through these helpers instead of an `await` inside a loop or
 * a hand-chained `reduce`, so each step starts only after the previous one
 * settled and the first rejection ends the sequence.
 */

import { noop } from "./noop.ts"

/** Returned by a {@link repeatSequentially} step to request another ordered attempt. */
export const REPEAT: unique symbol = Symbol("repeat")

/**
 * Run `step` with attempt numbers 0, 1, 2, … until it settles with a value
 * other than {@link REPEAT}. Each attempt starts only after the previous one
 * settled; bounding the attempts is the step's responsibility.
 */
export function repeatSequentially<T>(
  step: (attempt: number) => Promise<T | typeof REPEAT>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // Each settled attempt schedules the next and returns nothing, so no
    // promise chain links the attempts and settled ones can be collected:
    // memory stays constant however many attempts run. Running the step
    // inside `then` turns a synchronous throw into a rejection.
    const run = (attempt: number): void => {
      Promise.resolve()
        .then(() => step(attempt))
        .then((result) => {
          if (result === REPEAT) run(attempt + 1)
          else resolve(result)
        }, reject)
    }
    run(0)
  })
}

/**
 * Visit `items` in order, starting each visit only after the previous one
 * settled. The items are snapshotted first, so a visit that mutates the source
 * collection cannot change which items are visited.
 */
export async function forEachSequentially<T>(
  items: Iterable<T>,
  visit: (item: T, index: number) => Promise<unknown>,
): Promise<void> {
  await findSequentially(items, async (item, index) => {
    await visit(item, index)
  })
}

/**
 * Visit `items` in order until a visit returns a defined value, which is
 * returned without visiting the remaining items; undefined when every visit
 * returned undefined.
 */
export function findSequentially<T, R>(
  items: Iterable<T>,
  visit: (item: T, index: number) => Promise<R | undefined>,
): Promise<R | undefined> {
  const snapshot = Array.from(items)
  return repeatSequentially<R | undefined>(async (index) => {
    if (index >= snapshot.length) return
    const found = await visit(snapshot[index] as T, index)
    return found === undefined ? REPEAT : found
  })
}

/** Map `items` in order, starting each mapping only after the previous one settled. */
export async function mapSequentially<T, R>(
  items: Iterable<T>,
  map: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = []
  await forEachSequentially(items, async (item, index) => {
    results.push(await map(item, index))
  })
  return results
}

/** Fold `items` in order into one value, each step receiving the previous step's result. */
export async function foldSequentially<T, A>(
  items: Iterable<T>,
  initial: A,
  step: (accumulator: A, item: T, index: number) => Promise<A>,
): Promise<A> {
  let accumulator = initial
  await forEachSequentially(items, async (item, index) => {
    accumulator = await step(accumulator, item, index)
  })
  return accumulator
}

/**
 * Serialize async steps in call order; a failed step never blocks later ones.
 * Each returned function owns an independent queue, and every step starts only
 * after the previously submitted step settled, whether it resolved or rejected.
 */
export function createSerializer(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    // `chain` never rejects (`catch(noop)` isolates each failure), so no rejection handler.
    const run = chain.then(fn)
    chain = run.catch(noop)
    return run
  }
}

/**
 * Per-key serializers sharing one map of queue tails: steps submitted under one
 * key run strictly in submission order, each starting only after the previous
 * one settled, while different keys run independently.
 */
export interface KeyedSerializer {
  /**
   * Run `fn` after every step previously submitted under `key` settled; its
   * rejection reaches only this caller and never blocks the key's later steps.
   */
  run<T>(key: string, fn: () => Promise<T>): Promise<T>
  /** Number of keys with a queued or running step; an idle key removes itself. */
  readonly size: number
}

/**
 * Create a {@link KeyedSerializer}. Each step chains on its key's settled tail,
 * and the key is dropped once its tail settles with no later step queued behind
 * it, so memory stays bounded by the keys with pending work.
 */
export function createKeyedSerializer(): KeyedSerializer {
  const tails = new Map<string, Promise<void>>()
  return {
    run<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const run = (tails.get(key) ?? Promise.resolve()).then(fn)
      const tail = run.then(noop, noop)
      tails.set(key, tail)
      // The tail never rejects, so this cleanup cannot raise an unhandled rejection.
      tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key)
      })
      return run
    },
    get size(): number {
      return tails.size
    },
  }
}
