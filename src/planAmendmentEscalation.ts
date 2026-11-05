/** Plan-amendment escalation budget, the request and scope shapes an escalation carries, and the refund rules for a spent escalation. */
import { isDeepStrictEqual } from "node:util"
import { type CheckoutState, restoreCheckout } from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint, IntegrationProgress, TaskCheckpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { shortOid } from "./git.ts"
import { readFrontmatter } from "./planFrontmatter.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { isSessionLostError } from "./sessionFailure.ts"
import type { Plan } from "./types.ts"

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
  input: { taskId: string; tstate: TaskCheckpoint; amended: Plan },
): Promise<void> {
  const { taskId, tstate, amended } = input
  const refunded = tstate.toolchainAmendments ?? 0
  if (refunded >= MAX_TOOLCHAIN_AMENDMENTS || !onlyToolchainsChanged(deps.plan, amended)) {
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
}

/** The integration checkout one escalation amends and its clean pre-escalation state. */
interface AmendmentScope {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  before: CheckoutState
}
/**
 * Spend one of the campaign's amendment escalations and announce it; the in-flight action
 * is persisted first so a thrown amendment failure still names it.
 */
async function recordAmendmentEscalation(
  options: {
    deps: FactoryDeps
    checkpoint: Checkpoint
    round: number
    progress: IntegrationProgress
  },
  title: string,
): Promise<void> {
  const { deps, checkpoint, round, progress } = options
  const escalation = `round ${round}: review requires a protected plan-record change (${title}); escalating one plan amendment to the architect`
  progress.amendmentAttempts = (progress.amendmentAttempts ?? 0) + 1
  progress.lastDetail = escalation
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(escalation)
  await roleMilestone(deps.api, deps.invokingSessionID, escalation, {
    stage: "review",
    round,
    protectedRecord: true,
    amendment: true,
  })
}

/**
 * A host boundary violation by the amendment architect that the host could not
 * undo; it always keeps the escalation spent.
 */
class PlanAmendmentBoundaryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PlanAmendmentBoundaryError"
  }
}

/**
 * Refund the escalation when the amendment was never judged: the
 * architect's session was lost after its in-call replacements were used up, or
 * a run stop interrupted it. The pre-escalation checkout is restored first, so
 * no partial amendment survives into the restarted round or a resumed run; the
 * refund is persisted only when that restore is verified. A boundary violation
 * or any other failure keeps the escalation spent, so the campaign's limit
 * still holds and a misbehaving architect cannot loop.
 */
async function refundInterruptedEscalation(
  scope: AmendmentScope,
  error: unknown,
  refund: () => void,
): Promise<void> {
  const { deps, checkpoint, integrationWorktree, before } = scope
  if (error instanceof PlanAmendmentBoundaryError) {
    return
  }
  const interrupted =
    isSessionLostError(error) ||
    error instanceof IntegrationReviewStoppedError ||
    (await runStopRequested(deps))
  if (!interrupted) {
    return
  }
  if (!(await restoreCheckout(integrationWorktree, before, { allowDetached: false }))) {
    return
  }
  refund()
  await saveCheckpoint(deps.root, checkpoint)
  deps.log(
    `amendment escalation interrupted before the architect's result was judged (${errorMessage(error)}); the escalation is refunded and the checkout restored to ${shortOid(before.head)}`,
  )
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
  recordAmendmentEscalation,
  refundInterruptedEscalation,
  refundToolchainAmendment,
}
