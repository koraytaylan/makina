/** A read-only architect consultation in a task checkout and the checkout judgement that guards it. */

import type { SpawnedAgent } from "./cardRoleSessions.ts"
import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import type { LeftCheckoutRecord } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { branchLabel } from "./factoryContext.ts"
import {
  finishTrackedSession,
  settled,
  spawnTrackedSession,
  type TrackedSessionDeps,
} from "./factoryRoleSessions.ts"
import { shortOid } from "./git.ts"
import type { SessionApi, SpawnOptions } from "./sessions.ts"

/**
 * Where a consultation runs and where it records a checkout the host can no longer vouch for, as
 * the mark of it: the owner saves that mark on the task's checkpoint and refuses every later action
 * while {@link ConsultationSite.slot} holds one.
 */
interface ConsultationSite {
  worktree: string
  slot: { left?: LeftCheckoutRecord }
}

/** What the refusal of a checkout the host can no longer vouch for ends with. */
const STOPS_FOR_RECOVERY = "the task stops for authorized recovery"

/** The session one consultation spawns and the turn it runs in it. */
interface ConsultationSession<T> {
  tracked: TrackedSessionDeps
  /** The conversation the session is a child of, and the one that finishes it. */
  parentId: string
  spawn: SpawnOptions
  /** How the architect shows as an agent of its card; absent shows nothing. */
  agent?: SpawnedAgent
  turn: (api: SessionApi, sessionId: string) => Promise<T>
}

/**
 * Run one read-only architect turn in the site's checkout. The architect keeps its
 * unrestricted host permissions, so read-only scope is enforced by host
 * snapshots: the checkout's HEAD, branch, index, working tree and untracked
 * files must be unchanged after the turn, whether it replied or failed.
 * @throws {Error} When the consultation changed the checkout; its advice is never returned as evidence.
 */
async function runReadOnlyConsultation<T>(
  site: ConsultationSite,
  session: ConsultationSession<T>,
): Promise<T> {
  const before = await checkoutState(site.worktree)
  const { tracked, parentId } = session
  const id = await spawnTrackedSession(tracked, session.spawn, session.agent)
  const outcome = await settled(session.turn(tracked.api, id))
  let turnError: unknown
  if ("error" in outcome) {
    turnError = outcome.error
  } else {
    turnError = undefined
  }
  // Interrupt the architect before judging the checkout so it cannot keep mutating it.
  const cleanup = await settled(finishTrackedSession(tracked, parentId, id, outcome))
  if ("error" in cleanup) {
    await refuseUnconfirmedConsultation(site, { id, before, cleanup: cleanup.error, turnError })
  }
  await assertReadOnlyConsultation(site, before, turnError)
  if ("error" in outcome) {
    throw outcome.error
  }
  return outcome.value
}

/**
 * An architect whose interruption the host could not confirm may still be
 * editing the checkout, so a restore that verifies now proves nothing about
 * later state. The checkout is marked with that session before it is judged, the
 * judgment still runs (restoring or recording a detected mutation, whose reason
 * joins the mark's), and the action is always refused with every underlying
 * failure as its cause.
 * @throws {Error} Always; the marked checkout refuses every later action.
 */
async function refuseUnconfirmedConsultation(
  site: ConsultationSite,
  failure: { id: string; before: CheckoutState; cleanup: unknown; turnError: unknown },
): Promise<never> {
  const { id, before, turnError } = failure
  const cleanup = failure.cleanup ?? new Error("role session cleanup failed without a reason")
  const unconfirmed: LeftCheckoutRecord = {
    head: before.head,
    reason: `the read-only architect consultation session ${id} could not be confirmed stopped (${errorMessage(cleanup)})`,
    session: id,
  }
  site.slot.left = unconfirmed
  const causes = [cleanup, turnError]
  try {
    await assertReadOnlyConsultation(site, before, turnError)
  } catch (mutation) {
    causes.push(mutation)
  }
  throw new Error(`refused: ${site.slot.left.reason}; ${STOPS_FOR_RECOVERY}`, {
    cause: new AggregateError(
      causes.filter((cause) => cause !== undefined),
      "architect consultation cleanup failed",
    ),
  })
}

/**
 * Fail closed when a consultation changed the checkout. A previously clean
 * checkout is restored exactly (branch, HEAD, tracked and non-ignored
 * untracked files) and the action is refused; a mutation the host cannot undo
 * marks the checkout as left at the commit it was found at, beside the mark of
 * a session not confirmed stopped when there is one, so the task stops instead
 * of building on it.
 */
async function assertReadOnlyConsultation(
  site: ConsultationSite,
  before: CheckoutState,
  cause: unknown,
): Promise<void> {
  const { worktree } = site
  const after = await checkoutState(worktree)
  if (sameCheckout(before, after)) {
    return
  }
  const detail = `the read-only architect consultation changed the task checkout ${worktree} (HEAD ${shortOid(before.head)} -> ${shortOid(after.head)}${(before.branch !== after.branch && `, ${branchLabel(before.branch)} -> ${branchLabel(after.branch)}`) || ""})`
  if (await restoreCheckout(worktree, before, { allowDetached: true })) {
    throw new Error(
      `refused: ${detail}; the host restored the pre-consultation checkout and its advice is not evidence`,
      { cause },
    )
  }
  const reason = `${detail} and the host could not restore it`
  const unconfirmed = site.slot.left
  if (unconfirmed === undefined) {
    site.slot.left = { head: before.head, reason }
  } else {
    site.slot.left = { ...unconfirmed, reason: `${unconfirmed.reason}; also ${reason}` }
  }
  throw new Error(`refused: ${reason}; ${STOPS_FOR_RECOVERY}`, { cause })
}

export type { ConsultationSite }
export { runReadOnlyConsultation }
