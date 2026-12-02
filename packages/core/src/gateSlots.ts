/**
 * One process-wide bound on the gate executions that run at the same time.
 *
 * Every gate site (a task's gates, an integration gate round, a baseline
 * verdict, the verify tool and a lifecycle proof) takes a slot before it spawns
 * its command and gives the slot back when the command ends, so parallel
 * agents queue for the free slots instead of racing to run every gate at once.
 * The pool is process-wide, so a plugin reload keeps it and every run in the
 * process shares it; the settings read most recently set its bound.
 */
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { PlanningPool } from "./planningPool.ts"

/** The number of gate executions allowed at once when no settings say otherwise. */
const DEFAULT_GATE_SLOTS = 2

/** The registry key the process-wide gate slot pool lives under. */
const GATE_SLOTS_REGISTRY = "factoryGateSlots"

/** The process-wide pool of gate slots. */
function gateSlots(): PlanningPool {
  return reloadSafeRegistry(GATE_SLOTS_REGISTRY, () => new PlanningPool(DEFAULT_GATE_SLOTS))
}

/**
 * Set the bound on concurrent gate executions. A lower bound never cancels a
 * gate that already holds a slot; it only keeps new gates waiting.
 */
function applyGateSlotLimit(limit: number): void {
  gateSlots().setLimit(limit)
}

/**
 * Take one gate slot, waiting for a free one in the order the callers asked
 * for it. `onWait` is awaited before the wait begins, only when every slot is
 * taken, so a caller can show that it is queued. The returned release is idempotent.
 * @throws The abort reason when `signal` aborts while the caller waits.
 */
async function gateSlot(
  signal?: AbortSignal,
  onWait?: () => Promise<void> | void,
): Promise<() => void> {
  const pool = gateSlots()
  if (onWait && pool.saturated()) {
    await onWait()
  }
  return pool.acquire(signal ?? new AbortController().signal)
}

export { applyGateSlotLimit, DEFAULT_GATE_SLOTS, gateSlot, gateSlots }
