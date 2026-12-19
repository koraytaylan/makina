/**
 * Ordered and bounded asynchronous iteration. Host work that must observe its
 * predecessor (persisted checkpoints, shared hashes, Git state, replacement
 * sessions, stop rechecks) runs through the sequential helpers instead of an
 * `await` inside a loop or a hand-chained `reduce`, so each step starts only
 * after the previous one settled and the first rejection ends the sequence.
 * Independent work that may overlap runs through {@link mapBounded}, which caps
 * how many items are in flight, keeps results in input order and lets no item
 * outlive the returned promise.
 */

import { noop } from "./noop.ts"

/** Options for {@link mapBounded}. */
interface MapBoundedOptions {
  /** Stops new items and aborts in-flight ones' signal when it aborts. */
  parent?: AbortSignal
  /** Called with the running count of items completed successfully, after each one. */
  onDone?: (completed: number) => void
}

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
          if (result === REPEAT) {
            run(attempt + 1)
          } else {
            resolve(result)
          }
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
    if (index >= snapshot.length) {
      return
    }
    const found = await visit(snapshot[index] as T, index)
    if (found === undefined) {
      return REPEAT
    }
    return found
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
 * Run `work` over `items` with at most `limit` (at least one) in flight, pulling
 * from one shared cursor so a slow item never stalls queued work behind it, and
 * return the results in input order. `parent` is checked before each item
 * starts. The first failure stops new items from starting and aborts the signal
 * handed to every in-flight sibling (which is also linked to `parent`); the
 * returned promise waits until in-flight work settles, so none outlives it, and
 * then rethrows that first failure unchanged, ignoring later sibling errors.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number, signal: AbortSignal) => Promise<R>,
  options: MapBoundedOptions = {},
): Promise<R[]> {
  if (items.length === 0) {
    return []
  }
  const results = new Array<R>(items.length)
  const width = Math.min(Math.max(1, Math.floor(limit)), items.length)
  const siblings = new AbortController()
  let signal: AbortSignal
  if (options.parent) {
    signal = AbortSignal.any([options.parent, siblings.signal])
  } else {
    ;({ signal } = siblings)
  }
  let failure: { error: unknown } | undefined
  let completed = 0
  let next = 0
  // A recursive await retains one promise per completed file until the whole scan ends.
  const step = async (): Promise<undefined | typeof REPEAT> => {
    if (failure || next >= items.length) {
      return
    }
    const index = next
    next += 1
    try {
      options.parent?.throwIfAborted()
      results[index] = await work(items[index] as T, index, signal)
      completed += 1
      options.onDone?.(completed)
    } catch (error) {
      if (failure) {
        return
      }
      failure = { error }
      siblings.abort(new Error("A sibling bounded work item failed", { cause: error }))
      return
    }
    return REPEAT
  }
  await Promise.all(Array.from({ length: width }, () => repeatSequentially<void>(step)))
  if (failure) {
    throw failure.error
  }
  return results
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

/** Await a value until the signal aborts. The operation itself may continue. */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = (): void => resolve(undefined)
    if (signal.aborted) {
      onAbort()
    } else {
      signal.addEventListener("abort", onAbort, { once: true })
    }
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort))
  })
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
  run: <T>(key: string, fn: () => Promise<T>) => Promise<T>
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
        if (tails.get(key) === tail) {
          tails.delete(key)
        }
      })
      return run
    },
    get size(): number {
      return tails.size
    },
  }
}
