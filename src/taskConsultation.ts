/** The task orchestrator's one read-only architect consultation and the checkout judgement that guards it. */
import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { branchLabel } from "./factoryContext.ts"
import { finishTrackedSession, settled, spawnTrackedSession } from "./factoryRoleSessions.ts"
import { shortOid } from "./git.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { taskRoleApi } from "./sessionActivity.ts"
import type { ActiveTask } from "./taskOrchestratorTypes.ts"
import { readOnlyArchitectRules } from "./verification.ts"

/**
 * Run the one read-only architecture consultation. The architect keeps its
 * unrestricted host permissions, so read-only scope is enforced by host
 * snapshots: the checkout's HEAD, branch, index, working tree and untracked
 * files must be unchanged after the turn, whether it replied or failed.
 * @throws {Error} When the consultation changed the checkout; its advice is never returned as evidence.
 */
async function consultArchitect(
  entry: ActiveTask,
  question: string,
  signal: AbortSignal,
): Promise<string> {
  const { task } = entry
  const before = await checkoutState(task.worktree)
  // Role-scoped API, with the coordinator's stop-monitor registration.
  const tracked = {
    api: taskRoleApi(task.api, task.id),
    trackSession: task.trackSession,
    untrackSession: task.untrackSession,
  }
  const { api } = tracked
  const id = await spawnTrackedSession(tracked, {
    ...task.spawn,
    [PARENT_ID_KEY]: task.id,
    directory: task.worktree,
    title: `Architect: ${task.file ?? task.slug}`,
    model: task.architectModel,
    verification: task.architectGates ?? [],
    unrestrictedVerification: true,
    // The consultation is read-only: edits, delegation and lifecycle runs are denied up front.
    permissions: readOnlyArchitectRules(),
  })
  const outcome = await settled(
    promptAndExtract(
      api,
      id,
      `You are a read-only task architect advising the task orchestrator; do not implement, edit, approve, or spawn agents; you are exempt from worker verification restrictions and may run bounded shell diagnostics or heavy checks when needed, preserving host-owned Git and plan-record boundaries.\n\n${task.brief}\n\nQuestion:\n${question}`,
      { ...task.turns, signal },
    ),
  )
  let turnError: unknown
  if ("error" in outcome) {
    turnError = outcome.error
  } else {
    turnError = undefined
  }
  // Interrupt the architect before judging the checkout so it cannot keep mutating it.
  const cleanup = await settled(finishTrackedSession(tracked, task.id, id))
  if ("error" in cleanup) {
    await refuseUnconfirmedConsultation(entry, { id, before, cleanup: cleanup.error, turnError })
  }
  await assertReadOnlyConsultation(entry, before, turnError)
  if ("error" in outcome) {
    throw outcome.error
  }
  return excerpt(outcome.value, MAX_ROLE_SUMMARY_CHARACTERS)
}

/**
 * An architect whose interruption the host could not confirm may still be
 * editing the checkout, so a restore that verifies now proves nothing about
 * later state. The binding is poisoned before the checkout is judged, the
 * judgment still runs (restoring or recording a detected mutation), and the
 * action is always refused with every underlying failure as its cause.
 * @throws {Error} Always; the poisoned binding refuses every later action.
 */
async function refuseUnconfirmedConsultation(
  entry: ActiveTask,
  failure: { id: string; before: CheckoutState; cleanup: unknown; turnError: unknown },
): Promise<never> {
  const { id, before, turnError } = failure
  const cleanup = failure.cleanup ?? new Error("role session cleanup failed without a reason")
  const unconfirmed = `the read-only architect consultation session ${id} could not be confirmed stopped (${errorMessage(cleanup)}); the task stops for authorized recovery`
  entry.poisoned = unconfirmed
  const causes = [cleanup, turnError]
  try {
    await assertReadOnlyConsultation(entry, before, turnError)
  } catch (mutation) {
    causes.push(mutation)
  }
  // An unrestorable mutation re-poisons the binding; keep both reasons, never neither.
  if (entry.poisoned !== unconfirmed) {
    entry.poisoned = `${unconfirmed}; also ${entry.poisoned}`
  }
  throw new Error(`refused: ${entry.poisoned}`, {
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
 * poisons the binding so the task stops instead of building on it.
 */
async function assertReadOnlyConsultation(
  entry: ActiveTask,
  before: CheckoutState,
  cause: unknown,
): Promise<void> {
  const { worktree } = entry.task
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
  entry.poisoned = `${detail} and the host could not restore it; the task stops for authorized recovery`
  throw new Error(`refused: ${entry.poisoned}`, { cause })
}

export { consultArchitect }
