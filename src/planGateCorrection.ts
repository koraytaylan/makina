/**
 * In-run correction of failing final plan gates. The combined plan tree is what the plan tier
 * judges, and no task's own gates see it, so a failure there is corrected where it shows: one
 * architect corrects the plan checkout, the host judges what it left, a fresh read-only reviewer
 * judges the correction's diff, and only an accepted correction stays on the plan branch for the
 * gates to judge again. A correction that is refused, rejected or interrupted is discarded, so
 * the plan branch never holds unreviewed work.
 */
import {
  type CheckoutState,
  checkoutState,
  restoreCheckout,
  sameCheckout,
} from "./checkoutSnapshot.ts"
import { saveCheckpoint } from "./checkpoint.ts"
import type { Checkpoint } from "./checkpointTypes.ts"
import { errorMessage } from "./errorMessage.ts"
import { excerpt, MAX_ROLE_SUMMARY_CHARACTERS } from "./excerpt.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "./factoryArchitect.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import { compactFindings } from "./factoryFindings.ts"
import {
  finishAfterTurn,
  isRecoverableRoleSession,
  promptVerdictWithFormatRetry,
  roleSessionLossLabel,
  roleTurnOptions,
  settled,
  spawnTrackedSession,
} from "./factoryRoleSessions.ts"
import { implementingArchitectRules, reviewerRules } from "./factoryRoles.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { diffOmittingLockfiles } from "./gitMerge.ts"
import { revParse } from "./gitRepository.ts"
import { commitAll } from "./gitTree.ts"
import { protectedPlanRecordsDirty } from "./integrationEdits.ts"
import {
  type CorrectionPacketInput,
  type FailingPlanGate,
  planGateCorrectionPacket,
  planGateCorrectionReviewPacket,
} from "./promptsCorrection.ts"
import { formatFinding } from "./promptsFindings.ts"
import { verdictRetryPacket } from "./promptsIntegration.ts"
import { promptAndExtract } from "./promptTurn.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage } from "./taskStages.ts"
import type { Verdict } from "./types.ts"
import { parseVerdictRecord } from "./verdict.ts"

/** How one correction ended: kept on the plan branch, or discarded with the reason. */
type PlanGateCorrection = { corrected: true } | { corrected: false; reason: string }

/** The plan checkout a correction works in and the clean state the failed gates judged. */
interface CorrectionScope {
  deps: FactoryDeps
  checkpoint: Checkpoint
  integrationWorktree: string
  before: CheckoutState
  /** The name of the sweep whose gates failed, at the start of each notice. */
  title: string
  packet: CorrectionPacketInput
}

/**
 * Correct the plan tree for `failures`, within the run's `gateCorrections` budget, which the
 * checkpoint keeps across resumes and the caller refunds once the tier passes on the corrected tree. A discarded correction's reason reaches the next architect.
 * @returns Whether a reviewed correction now stands on the plan branch.
 */
async function correctPlanGates(
  deps: FactoryDeps,
  checkpoint: Checkpoint,
  request: { integrationWorktree: string; title: string; failures: readonly FailingPlanGate[] },
): Promise<PlanGateCorrection> {
  const { integrationWorktree, title, failures } = request
  const before = await checkoutState(integrationWorktree)
  if (!(before.clean && before.branch === checkpoint.planBranch)) {
    return { corrected: false, reason: "the plan checkout is not clean on the plan branch" }
  }
  const scope: CorrectionScope = {
    deps,
    checkpoint,
    integrationWorktree,
    before,
    title,
    packet: {
      plan: deps.plan,
      root: integrationWorktree,
      toolCalling: deps.toolCalling,
      failures,
    },
  }
  const budget = deps.config.gateCorrections
  let rejection: string | undefined
  return repeatSequentially(async () => {
    const round = (checkpoint.planGateCorrections ?? 0) + 1
    if (round > budget) {
      return {
        corrected: false as const,
        reason: rejection ?? `the run's ${budget} plan gate corrections are spent`,
      }
    }
    checkpoint.planGateCorrections = round
    await saveCheckpoint(deps.root, checkpoint)
    const outcome = await correctOnce(scope, `${round}/${budget}`, rejection)
    if (outcome.corrected) {
      return outcome
    }
    deps.log(`plan gates: correction ${round}/${budget} was discarded: ${outcome.reason}`)
    rejection = outcome.reason
    return REPEAT
  })
}

/**
 * One correction: the architect's turn, the host's judgement of the checkout it left, the
 * commit of exactly that tree and the fresh review of its diff. Whatever does not end accepted
 * is discarded by returning the checkout to the state the gates judged; a stop is rethrown
 * after that restore, and any other failure is the correction's reason.
 */
async function correctOnce(
  scope: CorrectionScope,
  round: string,
  rejection: string | undefined,
): Promise<PlanGateCorrection> {
  const { deps, integrationWorktree, before } = scope
  const model = resolvedRoleModel(deps.config, "architect")
  reportTaskStage(deps, INTEGRATION_CARD, "fix", { note: `correction ${round}`, model })
  deps.log(
    `final plan gates: an architect on ${model} corrects the plan tree (correction ${round})`,
  )
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `${scope.title}: an architect corrects the combined plan tree for the failing gates (correction ${round}).`,
    { stage: "architect" },
  )
  let kept = false
  try {
    const outcome = await architectCorrection(scope, rejection)
    kept = outcome.corrected
    return outcome
  } catch (error) {
    deps.signal?.throwIfAborted()
    if (error instanceof IntegrationReviewStoppedError || (await runStopRequested(deps))) {
      throw error
    }
    return { corrected: false, reason: `the correction did not complete: ${errorMessage(error)}` }
  } finally {
    if (!(kept || (await restoreCheckout(integrationWorktree, before, { allowDetached: false })))) {
      deps.log(
        "plan gates: the plan checkout could not be returned to the tree the gates judged; a discarded correction's changes stay there as unaccepted edits",
      )
    }
  }
}

/** The architect's turn and everything that judges it, up to the review's verdict. */
async function architectCorrection(
  scope: CorrectionScope,
  rejection: string | undefined,
): Promise<PlanGateCorrection> {
  const { deps, integrationWorktree, before, packet } = scope
  const report = await runArchitectScope(deps, {
    signal: deps.signal,
    title: `Architect: plan gate correction — ${deps.plan.slug}`,
    directory: integrationWorktree,
    permissions: implementingArchitectRules(),
    model: resolvedRoleModel(deps.config, "architect"),
    turn: (sessionId) =>
      promptAndExtract(
        deps.api,
        sessionId,
        planGateCorrectionPacket(packet, rejection),
        roleTurnOptions(deps, deps.signal, "integration-fix"),
      ),
    onSuccess: (reply: string) => Promise.resolve(reply),
    restartable: isRecoverableRoleSession,
    restartLog: (error, attempt) =>
      `plan gate correction architect session ${roleSessionLossLabel(error)} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); starting a fresh architect with the same failing gates`,
  })
  // A stop seen after the architect's turn starts no reviewer and keeps nothing of the turn.
  if (await runStopRequested(deps)) {
    throw new IntegrationReviewStoppedError()
  }
  const refused = await refusedCorrection(scope, report)
  if (refused !== undefined) {
    return { corrected: false, reason: refused }
  }
  // Hook-free, so the committed tree is exactly the tree the architect left and the review judges.
  await commitAll(integrationWorktree, "fix: correct the plan tree for its failing plan gates", {
    withoutHooks: true,
  })
  const head = await revParse(integrationWorktree, "HEAD")
  const diff = await diffOmittingLockfiles(integrationWorktree, before.head, head, {
    omittedPaths: [deps.plan.relPath],
  })
  const verdict = await reviewCorrection(scope, diff)
  if (verdict === null) {
    return { corrected: false, reason: "independent review of the correction delivered no verdict" }
  }
  if (verdict.verdict === "ACCEPT" && verdict.findings.length === 0) {
    deps.log(`plan gates: independent review accepted the correction ${head}`)
    return { corrected: true }
  }
  return {
    corrected: false,
    reason: `independent review rejected the correction:\n${compactFindings(verdict.findings).map(formatFinding).join("\n")}`,
  }
}

/** Why the host refuses the checkout a correction architect left, or undefined when it may be reviewed. */
async function refusedCorrection(
  scope: CorrectionScope,
  report: string,
): Promise<string | undefined> {
  const { integrationWorktree, before } = scope
  const left = await checkoutState(integrationWorktree)
  if (left.head !== before.head || left.branch !== before.branch) {
    return "the architect moved the plan checkout's branch or HEAD, which only the host may do"
  }
  if (await protectedPlanRecordsDirty(integrationWorktree)) {
    return "the architect changed protected plan records; a correction may only change project files"
  }
  if (sameCheckout(before, left)) {
    return `the architect changed nothing: ${excerpt(report, MAX_ROLE_SUMMARY_CHARACTERS)}`
  }
  return undefined
}

/**
 * The fresh read-only reviewer's verdict on one committed correction, or null when it delivered
 * none.
 * @throws {Error} When the reviewer changed the checkout it judged.
 */
async function reviewCorrection(scope: CorrectionScope, diff: string): Promise<Verdict | null> {
  const { deps, integrationWorktree, packet } = scope
  const { invokingSessionID, plan } = deps
  const model = resolvedRoleModel(deps.config, "reviewer")
  reportTaskStage(deps, INTEGRATION_CARD, "review", { note: "correction", model })
  await roleMilestone(
    deps.api,
    invokingSessionID,
    `${scope.title}: a fresh read-only reviewer judges the correction.`,
    { stage: "review" },
  )
  const pinned = await checkoutState(integrationWorktree)
  const sessionId = await spawnTrackedSession(deps, {
    [PARENT_ID_KEY]: invokingSessionID,
    title: `Reviewer: plan gate correction — ${plan.slug}`,
    directory: integrationWorktree,
    permissions: reviewerRules(plan),
    verification: [],
    model,
  })
  const turn = await settled(
    promptVerdictWithFormatRetry(deps.api, sessionId, {
      packet: planGateCorrectionReviewPacket(packet, diff),
      retryPacket: verdictRetryPacket(),
      options: roleTurnOptions(deps, deps.signal, "integration-review"),
      parse: (text) => parseVerdictRecord(text)?.verdict ?? null,
      announce: async (verdict: Verdict) => {
        await roleMilestone(
          deps.api,
          invokingSessionID,
          `${scope.title}: the correction's review returned ${verdict.verdict} (${verdict.findings.length} findings).`,
          { stage: "review", verdict: verdict.verdict },
        )
        return verdict
      },
    }),
  )
  await finishAfterTurn(deps, invokingSessionID, sessionId, turn)
  if (!sameCheckout(pinned, await checkoutState(integrationWorktree))) {
    throw new Error(
      "Read-only correction reviewer changed the plan checkout; its review is invalid",
    )
  }
  if ("error" in turn) {
    throw turn.error
  }
  return turn.value
}

export type { PlanGateCorrection }
export { correctPlanGates }
