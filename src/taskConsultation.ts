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
import {
  finishTrackedSession,
  settled,
  spawnTrackedSession,
  type TrackedSessionDeps,
} from "./factoryRoleSessions.ts"
import { shortOid } from "./git.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { taskRoleApi } from "./sessionActivity.ts"
import type { SessionApi, SpawnOptions } from "./sessions.ts"
import type { ActiveTask } from "./taskOrchestratorTypes.ts"
import { readOnlyArchitectRules } from "./verification.ts"

/**
 * Where a consultation runs and where it records a mutation the host could not undo: the owner
 * refuses every later action while {@link ConsultationSite.slot} names one.
 */
interface ConsultationSite {
  worktree: string
  slot: { poisoned?: string }
}

/** The session one consultation spawns and the turn it runs in it. */
interface ConsultationSession<T> {
  tracked: TrackedSessionDeps
  /** The conversation the session is a child of, and the one that finishes it. */
  parentId: string
  spawn: SpawnOptions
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
  const id = await spawnTrackedSession(tracked, session.spawn)
  const outcome = await settled(session.turn(tracked.api, id))
  let turnError: unknown
  if ("error" in outcome) {
    turnError = outcome.error
  } else {
    turnError = undefined
  }
  // Interrupt the architect before judging the checkout so it cannot keep mutating it.
  const cleanup = await settled(finishTrackedSession(tracked, parentId, id))
  if ("error" in cleanup) {
    await refuseUnconfirmedConsultation(site, { id, before, cleanup: cleanup.error, turnError })
  }
  await assertReadOnlyConsultation(site, before, turnError)
  if ("error" in outcome) {
    throw outcome.error
  }
  return outcome.value
}

/** Run the one read-only architecture consultation the task orchestrator asks for. */
async function consultArchitect(
  entry: ActiveTask,
  question: string,
  signal: AbortSignal,
): Promise<string> {
  const { task } = entry
  // Role-scoped API, with the coordinator's stop-monitor registration.
  const tracked = {
    api: taskRoleApi(task.api, task.id),
    trackSession: task.trackSession,
    untrackSession: task.untrackSession,
  }
  const advice = await runReadOnlyConsultation(
    { worktree: task.worktree, slot: entry },
    {
      tracked,
      parentId: task.id,
      spawn: {
        ...task.spawn,
        [PARENT_ID_KEY]: task.id,
        directory: task.worktree,
        title: `Architect: ${task.file ?? task.slug}`,
        model: task.architectModel,
        verification: task.architectGates ?? [],
        unrestrictedVerification: true,
        // The consultation is read-only: edits, delegation and lifecycle runs are denied up front.
        permissions: readOnlyArchitectRules(),
      },
      turn: (api, id) =>
        promptAndExtract(
          api,
          id,
          `You are a read-only task architect advising the task orchestrator; do not implement, edit, approve, or spawn agents; you are exempt from worker verification restrictions and may run bounded shell diagnostics or heavy checks when needed, preserving host-owned Git and plan-record boundaries.\n\n${task.brief}\n\nQuestion:\n${question}`,
          { ...task.turns, signal },
        ),
    },
  )
  return excerpt(advice, MAX_ROLE_SUMMARY_CHARACTERS)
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
  site: ConsultationSite,
  failure: { id: string; before: CheckoutState; cleanup: unknown; turnError: unknown },
): Promise<never> {
  const { id, before, turnError } = failure
  const cleanup = failure.cleanup ?? new Error("role session cleanup failed without a reason")
  const unconfirmed = `the read-only architect consultation session ${id} could not be confirmed stopped (${errorMessage(cleanup)}); the task stops for authorized recovery`
  site.slot.poisoned = unconfirmed
  const causes = [cleanup, turnError]
  try {
    await assertReadOnlyConsultation(site, before, turnError)
  } catch (mutation) {
    causes.push(mutation)
  }
  // An unrestorable mutation re-poisons the binding; keep both reasons, never neither.
  if (site.slot.poisoned !== unconfirmed) {
    site.slot.poisoned = `${unconfirmed}; also ${site.slot.poisoned}`
  }
  throw new Error(`refused: ${site.slot.poisoned}`, {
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
  site.slot.poisoned = `${detail} and the host could not restore it; the task stops for authorized recovery`
  throw new Error(`refused: ${site.slot.poisoned}`, { cause })
}

export type { ConsultationSite }
export { consultArchitect, runReadOnlyConsultation }
