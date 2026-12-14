/**
 * The checkouts a saved run left holding work nothing accepted, as its checkpoint records them: the
 * plan checkout of a plan gate correction under way (`Checkpoint.planCorrection`) and each task
 * checkout the host left as it found it (`TaskCheckpoint.checkoutLeft`). A run's admission and a
 * recovery settle every such record under the run lock before they judge or advance a checkout, so
 * neither proves or commits on top of that work. The automatic repair of a failed run settles them
 * the same way before it starts, and starts nothing for a run that only a person can free of them.
 */
import { loadCheckpoint } from "./checkpoint.ts"
import { acquireLock, admissionIsLive, LockHeldError } from "./checkpointLock.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage, isRefusal, refusalReason, shownCause } from "./errorMessage.ts"
import type { INVOKING_SESSION_ID_KEY } from "./externalKeys.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { settlePlanCorrection } from "./planCorrectionRecord.ts"
import { forEachSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import {
  type ClearOptions,
  clearReturnedCheckouts,
  markedCheckoutRefusal,
} from "./taskCheckoutLeft.ts"

/**
 * Return the plan checkout from a recorded correction and clear the mark of each task checkout
 * proven returned. A task checkout that is not proven keeps its mark, which refuses it when its
 * ownership is proven.
 * @returns What was settled, for the report.
 * @throws {Error} The refusal of a plan branch that holds more than the recorded correction.
 */
async function settleLeftCheckouts(
  root: string,
  checkpoint: Checkpoint,
  options: ClearOptions = {},
): Promise<string[]> {
  const settled = await clearReturnedCheckouts(root, checkpoint, options)
  const returned = await settlePlanCorrection(root, checkpoint)
  if (returned !== undefined) {
    settled.unshift(returned)
  }
  return settled
}

/** What settling a saved run's left checkouts needs: the repository, the log and the main chat. */
type SettleDeps = Pick<FactoryDeps, "api" | typeof INVOKING_SESSION_ID_KEY | "log" | "root">

/**
 * Settle the checkouts `saved` records as left ({@link settleLeftCheckouts}) and tell the log and the
 * main chat what was settled. The caller holds the run lock.
 * @throws {Error} As settleLeftCheckouts does.
 */
async function settleAndTell(
  deps: SettleDeps,
  saved: Checkpoint,
  options: ClearOptions = {},
): Promise<void> {
  await forEachSequentially(await settleLeftCheckouts(deps.root, saved, options), async (note) => {
    deps.log(note)
    await roleMilestone(deps.api, deps.invokingSessionID, `Makina run: ${note}.`, {
      stage: "preserve",
    })
  })
}

/**
 * Settle the saved run of the plan `slug` under its run lock, as a start does, except that a mark
 * naming a session not confirmed stopped stays: this runs in the process of the run that could not
 * stop that session, before any sweep of its leftover processes. Answers the refusal of the first
 * task checkout that stays marked, which only a person can return.
 * @throws {Error} The refusal of a plan checkout the host could not settle, and any failure to lock or read.
 */
async function settledUnderLock(deps: SettleDeps, slug: string): Promise<string | undefined> {
  const release = await acquireLock(deps.root, slug)
  try {
    const saved = await loadCheckpoint(deps.root, slug)
    if (saved === undefined) {
      return undefined
    }
    await settleAndTell(deps, saved, { keepsSessionMarks: true })
    return await markedCheckoutRefusal(deps.root, saved)
  } finally {
    await release()
  }
}

/**
 * Settle the saved run of each plan in `slugs` under its run lock, as a start does, before a repair
 * a person started creates any role. A mark that names a session stays, since no sweep of the run's
 * leftover processes precedes this.
 * @throws {Error} The refusal of the first checkout only a person can return, or any failure to
 *   settle; a run lock a live run holds refuses in the lock's own words.
 */
async function refuseUnsettledCheckouts(deps: SettleDeps, slugs: readonly string[]): Promise<void> {
  await forEachSequentially(slugs, async (slug) => {
    const held = await settledUnderLock(deps, slug)
    if (held !== undefined) {
      throw new Error(held)
    }
  })
}

/** Why the automatic repair of a saved run does not go on: a person must clear something, or a live run holds it. */
type RepairHold = { kind: "person"; reason: string } | { kind: "live-run"; cause: string }

/**
 * Why no repair is started for the saved run of the plan `slug`. Its left checkouts are settled
 * first, as a start settles them; what that leaves to a person alone (a plan branch that holds more
 * than the recorded work, a plan checkout the host could not return, a task checkout not proven
 * returned) would make a repair spend its architect's turns before its own recovery refused the same
 * way. A saved run that cannot be locked, read or settled holds the repair back too, with that
 * failure as the reason. A run lock a live process holds is that run's: the repair yields to it.
 * @returns The hold, or undefined once nothing a person must clear is left.
 */
async function repairHold(deps: SettleDeps, slug: string): Promise<RepairHold | undefined> {
  let held: string | undefined
  try {
    if (await admissionIsLive(deps.root, slug)) {
      return { kind: "live-run", cause: `a start of plan '${slug}' is already being admitted` }
    }
    held = await settledUnderLock(deps, slug)
  } catch (error) {
    if (error instanceof LockHeldError && error.owner !== undefined) {
      return { kind: "live-run", cause: error.message }
    }
    held = errorMessage(error)
    if (!isRefusal(held)) {
      return {
        kind: "person",
        reason: `no repair was started, because the checkouts the saved run of ${slug} left could not be settled: ${shownCause(error)}`,
      }
    }
  }
  if (held === undefined) {
    return undefined
  }
  return {
    kind: "person",
    reason: `a repair cannot clear this, so none was started: ${refusalReason(held)}`,
  }
}

export type { RepairHold }
export { refuseUnsettledCheckouts, repairHold, settleAndTell, settleLeftCheckouts }
