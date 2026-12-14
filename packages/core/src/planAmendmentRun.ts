/** Runs one plan-amendment architect in the integration checkout and settles its change: only a host-judged change is committed. */
import { saveCheckpoint } from "./checkpoint.ts"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "./factoryArchitect.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import {
  isRecoverableRoleSession,
  roleSessionLossLabel,
  roleTurnOptions,
} from "./factoryRoleSessions.ts"
import { implementingArchitectRules } from "./factoryRoles.ts"
import { revParse } from "./gitRepository.ts"
import {
  amendmentBoundary,
  discardBoundaryViolation,
  movedCheckout,
} from "./planAmendmentBoundary.ts"
import {
  type AmendmentRequest,
  type AmendmentScope,
  type PlanAmendmentResult,
  refundInterruptedEscalation,
} from "./planAmendmentEscalation.ts"
import {
  commitPlanAmendment,
  correctableRejection,
  judgeStagedAmendment,
} from "./planAmendmentJudge.ts"
import { clearReturnedCorrection, recordPlanCorrection } from "./planCorrectionRecord.ts"
import { planAuthorizationPath } from "./planPaths.ts"
import { amendmentCorrectionPacket } from "./promptsAmendment.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { runCardAgentSink } from "./taskStages.ts"

/** Run one amendment architect, refunding the spent escalation when its result was never judged. */
async function amendWithRefund(
  scope: AmendmentScope,
  request: AmendmentRequest,
  refund: () => void,
): Promise<PlanAmendmentResult> {
  const { deps, checkpoint, before } = scope
  await recordPlanCorrection(deps.root, checkpoint, { kept: before.head, amendment: true })
  try {
    const result = await amendApprovedPlan(scope, request)
    if (result.plan === undefined) {
      await clearReturnedCorrection(deps.root, checkpoint, before)
    }
    return result
  } catch (error) {
    await refundInterruptedEscalation(scope, error, refund)
    throw error
  }
}
/**
 * Run one architect in the integration checkout and commit only an authorized
 * plan-record change. Every replacement architect is judged against the same
 * pre-escalation checkout `before`, so a commit by a lost predecessor is
 * still caught.
 */
function amendApprovedPlan(
  scope: AmendmentScope,
  request: AmendmentRequest,
): Promise<PlanAmendmentResult> {
  const { deps, integrationWorktree } = scope
  // A vanished amendment architect is replaced with the same request. The
  // shell-capable architect is interrupted before its checkout is judged, so it
  // cannot keep mutating it; an unconfirmed finish fails before any settle or commit.
  return runArchitectScope(deps, {
    signal: deps.signal,
    title: request.title,
    directory: integrationWorktree,
    readable: request.readable,
    permissions: implementingArchitectRules(),
    model: resolvedRoleModel(deps.config, "architect"),
    agent: {
      role: "architect",
      note: "plan amendment",
      sink: runCardAgentSink(deps, request.card),
    },
    turn: async (sessionId) => {
      const options = roleTurnOptions(deps, deps.signal, "amendment")
      const report = await promptAndExtract(deps.api, sessionId, request.packet, options)
      const rejected = await correctableRejection(scope)
      if (rejected === undefined) {
        return report
      }
      const authorization = planAuthorizationPath(integrationWorktree, deps.plan.relPath)
      const correction = amendmentCorrectionPacket(rejected, authorization)
      return promptAndExtract(deps.api, sessionId, correction, options)
    },
    onSuccess: (report) => settlePlanAmendment(scope, request.commitMessage, report),
    restartable: isRecoverableRoleSession,
    restartLog: (error, attempt) =>
      `plan amendment architect session ${roleSessionLossLabel(error)} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); starting a fresh architect with the same ${request.subject}`,
  })
}

/**
 * Judge an amendment architect's finished turn against the host boundaries:
 * the branch and HEAD must not move, edits must stay inside the plan record
 * and its tracked copies (see {@link amendmentBoundary}), every amendment must
 * be recorded in a non-blank authorization record, every copy must keep
 * matching its source, and
 * the amended record must load with the same task ids and runnable set (see
 * {@link judgeStagedAmendment}); only then does the host
 * commit the change, move the approved plan revision to it and return the
 * amended plan that later rounds must judge against. A moved checkout or an
 * edit outside the record is discarded by restoring `before` and refused
 * uncommitted, so no smuggled edit survives for a later resume to preserve.
 */
async function settlePlanAmendment(
  scope: AmendmentScope,
  commitMessage: string,
  report: string,
): Promise<PlanAmendmentResult> {
  const { deps, checkpoint, integrationWorktree, before } = scope
  const { plan } = deps
  const moved = await movedCheckout(integrationWorktree, before)
  if (moved) {
    return discardBoundaryViolation(integrationWorktree, before, report, moved)
  }
  const boundary = await amendmentBoundary(integrationWorktree, plan.relPath)
  if ("violation" in boundary) {
    return discardBoundaryViolation(integrationWorktree, before, report, boundary.violation)
  }
  const amended = await judgeStagedAmendment(scope, boundary.copies)
  if (amended === undefined) {
    return { report }
  }
  if ("rejected" in amended) {
    return { report, rejected: amended.rejected }
  }
  await commitPlanAmendment(
    integrationWorktree,
    [plan.relPath, ...boundary.copies.keys()],
    commitMessage,
  )
  checkpoint.planApproved = await revParse(integrationWorktree, "HEAD")
  checkpoint.planCorrection = undefined
  await saveCheckpoint(deps.root, checkpoint)
  return { plan: amended.plan, report }
}

export { amendWithRefund }
