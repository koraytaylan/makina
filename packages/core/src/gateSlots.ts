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
import type { GateWaitDeadline } from "./gateResult.ts"
import { reloadSafeRegistry } from "./hostRegistry.ts"
import { journalFailure } from "./journal.ts"
import { PlanningPool } from "./planningPool.ts"
import { DEFAULT_GATE_TIMEOUT_MS } from "./runShell.ts"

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
async function gateSlot(
  signal?: AbortSignal,
  onWait?: (until: GateWaitDeadline) => Promise<void> | void,
  timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
): Promise<() => void> {
  const pool = gateSlots()
  const active = reloadSafeRegistry("factoryGateDeadlines", () => new Map<symbol, number>())
  const waiting = pool.saturated()
  const slot = pool.acquire(signal ?? new AbortController().signal)
  if (waiting && !signal?.aborted) {
    // Each handoff makes the next active command's actual deadline visible to
    // every queued caller. Later arrivals cannot overtake the FIFO queue.
    reportGateWait(onWait, () => Math.max(0, ...active.values()))
  }
  const release = await slot
  const owner = Symbol("gate slot owner")
  active.set(owner, Date.now() + timeoutMs)
  return () => {
    active.delete(owner)
    release()
  }
}

/** A queue notice must never delay or reject the wait for a slot or a shared proof. */
function reportGateWait(
  onWait?: (until: GateWaitDeadline) => Promise<void> | void,
  until: GateWaitDeadline = () => 0,
): void {
  if (onWait) {
    Promise.try(onWait, until).catch((error: unknown) => journalFailure("gate queue notice", error))
  }
}

export { DEFAULT_GATE_SLOTS, gateSlot, gateSlots, holdGateSlotLimit, reportGateWait }
