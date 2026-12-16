/**
 * One process-wide bound on the gate executions that run at the same time.
 *
 * Every gate site (a task's gates, an integration gate round, a baseline
 * verdict, the verify tool and a lifecycle proof) takes a slot before it spawns
 * its command and gives the slot back when the command ends, so parallel
 * agents queue for the free slots instead of racing to run every gate at once.
 * The pool is process-wide, so a plugin reload keeps it and every run in the
 * process shares it. The smallest limit held by active work wins.
 */
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalFailure } from "./journal.ts"
import { PlanningPool } from "./planningPool.ts"

/** The number of gate executions allowed at once when no settings say otherwise. */
const DEFAULT_GATE_SLOTS = 2

/** The registry key the process-wide gate slot pool lives under. */
const GATE_SLOTS_REGISTRY = "factoryGateSlots"
const GATE_LIMITS_REGISTRY = "factoryGateLimits"

/** The process-wide pool of gate slots. */
function gateSlots(): PlanningPool {
  return reloadSafeRegistry(GATE_SLOTS_REGISTRY, () => new PlanningPool(DEFAULT_GATE_SLOTS))
}

/**
 * Hold one run's or proof's limit until its scope ends, even across reloads.
 * Equal limits have independent owners. Lowering the limit lets active gates
 * finish, and lifting it wakes queued gates in order.
 */
function holdGateSlotLimit(limit: number): Disposable {
  const limits = reloadSafeRegistry(GATE_LIMITS_REGISTRY, () => new Map<symbol, number>())
  const owner = Symbol("gate limit owner")
  const update = (): void => {
    if (limits.size === 0) {
      gateSlots().setLimit(DEFAULT_GATE_SLOTS)
    } else {
      gateSlots().setLimit(Math.min(...limits.values()))
    }
  }
  limits.set(owner, limit)
  update()
  return {
    [Symbol.dispose]() {
      limits.delete(owner)
      update()
    },
  }
}

/**
 * Take one gate slot, waiting for a free one in the order the callers asked
 * for it. Reserve the queue position before reporting the wait, so a slow or
 * failed notice cannot change the order or hold a slot. Release is idempotent.
 * @throws The abort reason when `signal` aborts while the caller waits.
 */
function gateSlot(signal?: AbortSignal, onWait?: () => Promise<void> | void): Promise<() => void> {
  const pool = gateSlots()
  const waiting = pool.saturated()
  const slot = pool.acquire(signal ?? new AbortController().signal)
  if (waiting && !signal?.aborted) {
    reportGateWait(onWait)
  }
  return slot
}

/** A queue notice must never delay or reject the wait for a slot or a shared proof. */
function reportGateWait(onWait?: () => Promise<void> | void): void {
  if (onWait) {
    Promise.try(onWait).catch((error: unknown) => journalFailure("gate queue notice", error))
  }
}

export { DEFAULT_GATE_SLOTS, gateSlot, gateSlots, holdGateSlotLimit, reportGateWait }
