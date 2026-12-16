/**
 * The bound on parallel task workers, adapted to the machine's load.
 *
 * The factory asks the scaler before it starts one more task: while the bound
 * is reached, the workers wait instead of starting work the machine cannot
 * carry. A bound that falls never cancels a task that already runs; it only
 * keeps the next one waiting.
 */
import {
  decideConcurrency,
  type HostLoad,
  loadPressure,
  loadSummary,
  readHostLoad,
  waitingForMemory,
} from "./hostLoad.ts"

/** The bound on parallel work, as the task pool reads it. */
interface ConcurrencyScaler {
  /** Whether one more task may start while `active` tasks run. */
  allows: (active: number) => boolean
  /** The bound on parallel tasks right now. */
  target: () => number
  holdNote: () => string
}

/** How long a sampled load stays current before the machine is sampled again. */
const SCALE_INTERVAL_MS = 30_000

/** The least number of tasks that may run at once, however busy the machine is. */
const MIN_CONCURRENCY = 1

/**
 * The bound that follows the machine's load. The machine is sampled at most
 * once per interval, and a bound that moved is reported, so a run's log says
 * why it runs fewer tasks than it was configured for.
 */
function createLoadScaler(
  settings: { concurrency: number },
  log: (message: string) => void,
  sample?: () => HostLoad | undefined,
  now: () => number = Date.now,
): ConcurrencyScaler {
  const sampler = sample ?? readHostLoad
  const bound = Math.max(MIN_CONCURRENCY, settings.concurrency)
  const bounds = { min: MIN_CONCURRENCY, max: bound }
  let current = bound
  let reason = "configured limit"
  // Never sampled: the first bound is read from the machine before any task starts.
  let sampledAt = Number.NEGATIVE_INFINITY
  const refresh = (): void => {
    sampledAt = now()
    const load = sampler()
    if (load === undefined) {
      reason = "load unavailable"
      return
    }
    const next = decideConcurrency(current, load, bounds)
    const pressure = loadPressure(load)
    reason = pressure ?? "recovering capacity"
    if (!pressure && waitingForMemory(load) && current < bound) {
      reason = "waiting for memory to recover"
    }
    if (next === current) {
      return
    }
    log(`machine load: task concurrency ${current} -> ${next} (${loadSummary(load)})`)
    current = next
  }
  const target = (): number => {
    if (now() - sampledAt >= SCALE_INTERVAL_MS) {
      refresh()
    }
    return current
  }
  return {
    allows: (active: number) => active < target(),
    target,
    holdNote: () => `task limit ${current} of ${bound} · ${reason}`,
  }
}

export type { ConcurrencyScaler }
export { createLoadScaler }
