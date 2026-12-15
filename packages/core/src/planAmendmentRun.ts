/** Runs one plan-amendment architect in the integration checkout and settles its change: only a host-judged change is committed. */
import { restoreCheckout } from "./checkoutSnapshot.ts"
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
import type { Plan } from "./types.ts"
import { UnrestoredCheckoutError } from "./unrestoredCheckoutError.ts"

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
/** Validated scratch amendment staged & committed on a disposable checkout before landing serialization. */
interface DraftedAmendment {
  readonly amendedHead?: string
  readonly plan?: Plan
  readonly paths?: readonly string[]
  readonly report: string
  readonly rejected?: string
}

/** Run an amendment architect in a disposable scratch checkout without mutating the run checkpoint. */
async function draftScratchAmendment(
  scope: AmendmentScope,
  request: AmendmentRequest,
  refund: () => void,
): Promise<DraftedAmendment> {
  try {
    return await runArchitectScope(scope.deps, {
      ...architectScopeConfig(scope, request),
      onSuccess: (report) => commitScratchAmendment(scope, request.commitMessage, report),
    })
  } catch (error) {
    await refundInterruptedEscalation({ ...scope, scratch: true }, error, refund)
    throw error
  }
}

function architectScopeConfig(scope: AmendmentScope, request: AmendmentRequest) {
  const { deps, integrationWorktree } = scope
  return {
    signal: deps.signal,
    title: request.title,
    directory: integrationWorktree,
    readable: request.readable,
    permissions: implementingArchitectRules(),
    model: resolvedRoleModel(deps.config, "architect"),
    agent: {
      role: "architect" as const,
      note: "plan amendment",
      sink: runCardAgentSink(deps, request.card),
    },
    turn: async (sessionId: string) => {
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
    restartable: isRecoverableRoleSession,
    beforeRestart: async () => {
      const restored = await restoreCheckout(integrationWorktree, scope.before, {
        allowDetached: scope.before.branch === "",
      })
      if (!restored) {
        throw new UnrestoredCheckoutError(
          `checkout ${integrationWorktree} could not be restored before restarting plan amendment`,
        )
      }
    },
    restartLog: (error: unknown, attempt: number) =>
      `plan amendment architect session ${roleSessionLossLabel(error)} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); starting a fresh architect with the same ${request.subject}`,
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
  return runArchitectScope(scope.deps, {
    ...architectScopeConfig(scope, request),
    onSuccess: (report) => settlePlanAmendment(scope, request.commitMessage, report),
  })
}

/** Validate a scratch amendment checkout and commit it in the scratch checkout without touching checkpoints. */
async function commitScratchAmendment(
  scope: AmendmentScope,
  commitMessage: string,
  report: string,
): Promise<DraftedAmendment> {
  const judged = await judgeAmendmentOutcome(scope, report)
  if ("outcome" in judged) {
    return judged.outcome
  }
  await commitPlanAmendment(scope.integrationWorktree, judged.paths, commitMessage)
  const amendedHead = await revParse(scope.integrationWorktree, "HEAD")
  return { plan: judged.plan, paths: judged.paths, amendedHead, report }
}

async function judgeAmendmentOutcome(
  scope: AmendmentScope,
  report: string,
): Promise<
  { readonly plan: Plan; readonly paths: string[] } | { readonly outcome: PlanAmendmentResult }
> {
  const { deps, integrationWorktree, before } = scope
  const { plan } = deps
  const moved = await movedCheckout(integrationWorktree, before)
  if (moved) {
    return { outcome: await discardBoundaryViolation(integrationWorktree, before, report, moved) }
  }
  const boundary = await amendmentBoundary(integrationWorktree, plan.relPath)
  if ("violation" in boundary) {
    return {
      outcome: await discardBoundaryViolation(
        integrationWorktree,
        before,
        report,
        boundary.violation,
      ),
    }
  }
  const amended = await judgeStagedAmendment(scope, boundary.copies)
  if (amended === undefined) {
    return { outcome: { report } }
  }
  if ("rejected" in amended) {
    return { outcome: { report, rejected: amended.rejected } }
  }
  return { plan: amended.plan, paths: [plan.relPath, ...boundary.copies.keys()] }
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
  const judged = await judgeAmendmentOutcome(scope, report)
  if ("outcome" in judged) {
    return judged.outcome
  }
  const { deps, checkpoint, integrationWorktree } = scope
  await commitPlanAmendment(integrationWorktree, judged.paths, commitMessage)
  checkpoint.planApproved = await revParse(integrationWorktree, "HEAD")
  checkpoint.planCorrection = undefined
  await saveCheckpoint(deps.root, checkpoint)
  return { plan: judged.plan, report }
}

export type { DraftedAmendment }
export { amendWithRefund, draftScratchAmendment, settlePlanAmendment }
