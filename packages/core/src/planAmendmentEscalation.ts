/** Plan-amendment escalation budget, the request and scope shapes an escalation carries, and the refund rules for a spent escalation. */
import { isDeepStrictEqual } from "node:util"
import { type CheckoutState, restoreCheckout } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, TaskCheckpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { isRecoverableRoleSession } from "./factoryRoleSessions.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { readFrontmatter } from "./planFrontmatter.ts"
import type { Plan } from "./types.ts"
import { UnrestoredCheckoutError } from "./unrestoredCheckoutError.ts"

/** Toolchain-only amendments a task may have refunded before one counts as its escalation. */
const MAX_TOOLCHAIN_AMENDMENTS = 3
/**
 * A plan's approved contract without its toolchains: what it requires, not where it was loaded from
 * or how far the run has progressed (plan and task status, landings).
 */
function contractWithoutToolchains(plan: Plan): object {
  const { toolchains: _toolchains, dir: _dir, status: _status, scope, tasks, ...contract } = plan
  // The scope text carries the PLAN.md frontmatter, whose other keys are already parsed fields.
  const { toolchains: _declared, status: _planStatus, ...meta } = readFrontmatter(scope)?.meta ?? {}
  return {
    ...contract,
    scope: readFrontmatter(scope)?.body ?? scope,
    meta,
    tasks: tasks.map(({ status: _taskStatus, mergedAs: _mergedAs, ...task }) => task),
  }
}

/** Whether `amended` differs from `previous` in its toolchains alone. */
function onlyToolchainsChanged(previous: Plan, amended: Plan): boolean {
  return (
    !isDeepStrictEqual(previous.toolchains, amended.toolchains) &&
    isDeepStrictEqual(contractWithoutToolchains(previous), contractWithoutToolchains(amended))
  )
}

/**
 * Refund the task's escalation when its amendment only added toolchains: a missing program is the
 * environment, not the approved contract, so it must not leave a later real contract blocker
 * without its one amendment. At most {@link MAX_TOOLCHAIN_AMENDMENTS} are refunded per task.
 */
async function refundToolchainAmendment(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  input: { taskId: string; tstate: TaskCheckpoint; previous?: Plan; amended: Plan },
): Promise<void> {
  const { taskId, tstate, previous = deps.plan, amended } = input
  const refunded = tstate.toolchainAmendments ?? 0
  if (refunded >= MAX_TOOLCHAIN_AMENDMENTS || !onlyToolchainsChanged(previous, amended)) {
    return
  }
  tstate.toolchainAmendments = refunded + 1
  tstate.amendmentAttempts = Math.max(0, (tstate.amendmentAttempts ?? 0) - 1)
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(
    `task ${taskId}: the amendment only added toolchains, so the task keeps its contract amendment`,
  )
}
/** One escalation's packet, session title, host commit message and replacement-log subject. */
interface AmendmentRequest {
  title: string
  packet: string
  commitMessage: string
  subject: string
  /** Trees outside the integration checkout the architect reads, never writes. */
  readable?: readonly string[]
  /** The task whose card shows the architect as an agent; absent shows none. */
  card?: string
}

/** The integration checkout one amendment amends and its clean pre-amendment state. */
interface AmendmentScope {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  before: CheckoutState
  /** Set when drafting in a disposable detached scratch checkout that is removed afterwards. */
  scratch?: boolean
}
/**
 * A host boundary violation by the amendment architect that the host could not
 * undo; it always keeps the escalation spent.
 */
class PlanAmendmentBoundaryError extends UnrestoredCheckoutError {
  constructor(message: string) {
    super(message)
    this.name = "PlanAmendmentBoundaryError"
  }
}

/**
 * Restore the pre-escalation integration checkout whenever a plan amendment fails outside a
 * boundary violation, throwing {@link UnrestoredCheckoutError} if restoration fails so the landing
 * chain halts, and refund the escalation when its result was never judged (interrupted or lost).
 */
async function refundInterruptedEscalation(
  scope: AmendmentScope,
  error: unknown,
  refund: () => void,
): Promise<void> {
  const { deps, checkpoint, integrationWorktree, before, scratch } = scope
  if (error instanceof UnrestoredCheckoutError) {
    return
  }
  if (!scratch) {
    const restored = await restoreCheckout(integrationWorktree, before, { allowDetached: false })
    if (!restored) {
      const message = `integration checkout ${integrationWorktree} could not be restored to ${shortOid(before.head)} after failed plan amendment (${errorMessage(error)})`
      deps.log(message)
      throw new UnrestoredCheckoutError(message, { cause: error })
    }
    checkpoint.planCorrection = undefined
  }
  const interrupted =
    isRecoverableRoleSession(error) ||
    error instanceof IntegrationReviewStoppedError ||
    (await runStopRequested(deps))
  if (interrupted) {
    refund()
    deps.log(
      `amendment escalation interrupted before the architect's result was judged (${errorMessage(error)}); the escalation is refunded and the checkout restored to ${shortOid(before.head)}`,
    )
  } else {
    deps.log(
      `plan amendment failed (${errorMessage(error)}); the integration checkout was restored to ${shortOid(before.head)}`,
    )
  }
  await saveCheckpoint(deps.root, checkpoint)
}
/**
 * An amendment architect's result: `plan` is the committed amended contract,
 * absent when nothing changed; `rejected` names a refused edit that was
 * discarded uncommitted.
 */
interface PlanAmendmentResult {
  plan?: Plan
  report: string
  rejected?: string
}

export type { AmendmentRequest, AmendmentScope, PlanAmendmentResult }
export {
  MAX_TOOLCHAIN_AMENDMENTS,
  PlanAmendmentBoundaryError,
  refundInterruptedEscalation,
  refundToolchainAmendment,
}
