/**
 * The fresh review of one committed correction of the plan checkout: one read-only reviewer per
 * attempt, replaced by a fresh one when it judged nothing.
 */
import { checkoutState, sameCheckout } from "./checkoutSnapshot.ts"
import { errorMessage } from "./errorMessage.ts"
import { PARENT_ID_KEY } from "./externalKeys.ts"
import { MAX_SCOPE_SESSION_RESTARTS } from "./factoryArchitect.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import {
  finishAfterTurn,
  isRecoverableRoleSession,
  promptVerdictWithFormatRetry,
  roleSessionLossLabel,
  roleTurnOptions,
  settled,
  spawnTrackedSession,
} from "./factoryRoleSessions.ts"
import { reviewerRules } from "./factoryRoles.ts"
import { IntegrationReviewStoppedError, runStopRequested } from "./factoryStop.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { verdictRetryPacket } from "./promptsIntegration.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { INTEGRATION_CARD, reportTaskStage, runCardAgentSink } from "./taskStages.ts"
import type { Verdict } from "./types.ts"
import { UnrestoredCheckoutError } from "./unrestoredCheckoutError.ts"
import { parseVerdictRecord } from "./verdict.ts"

/** The plan checkout a correction was committed in, and its user's words for the review. */
interface CorrectionReviewScope {
  deps: FactoryDeps
  integrationWorktree: string
  use: {
    title: string
    subject: string
    reviewNote: string
    reviewPacket: (diff: string) => string
  }
}

/** The note of a reviewer: the review's own, and that a fresh reviewer replaced one that judged nothing. */
function reviewerNote(note: string, attempt: number): string {
  if (attempt === 0) {
    return note
  }
  return `${note} · fresh reviewer ${attempt + 1}`
}

/** One reviewer's settled turn: its verdict, null when it delivered none, or its failure. */
type ReviewerTurn = { value: Verdict | null } | { error: unknown }

/**
 * The verdict of a fresh read-only reviewer on one committed correction. A reviewer whose session
 * was lost or silent, or that delivered no verdict, judged nothing: a fresh reviewer judges the
 * same commit, at most {@link MAX_SCOPE_SESSION_RESTARTS} times, and none starts once a stop is
 * requested.
 * @returns The verdict, or null when the last reviewer delivered none.
 * @throws {Error} When a reviewer changed the checkout it judged, or the last reviewer's turn failed.
 */
function reviewCorrection(scope: CorrectionReviewScope, diff: string): Promise<Verdict | null> {
  const { deps, use } = scope
  return repeatSequentially(async (attempt) => {
    const turn = await reviewerTurn(scope, diff, attempt)
    const undelivered = undeliveredReview(turn)
    if (undelivered === undefined || attempt >= MAX_SCOPE_SESSION_RESTARTS) {
      if ("error" in turn) {
        throw turn.error
      }
      return turn.value
    }
    if (await runStopRequested(deps)) {
      throw new IntegrationReviewStoppedError()
    }
    deps.log(
      `${use.subject} reviewer session ${undelivered} (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS}); a fresh reviewer judges the same correction`,
    )
    return REPEAT
  })
}

/** How a reviewer's settled turn judged nothing, or undefined when it gave a verdict or failed for good. */
function undeliveredReview(turn: ReviewerTurn): string | undefined {
  if ("error" in turn) {
    if (isRecoverableRoleSession(turn.error)) {
      return roleSessionLossLabel(turn.error)
    }
    return undefined
  }
  if (turn.value === null) {
    return "delivered no verdict"
  }
  return undefined
}

/**
 * One fresh read-only reviewer's turn on the committed correction, with its session finished.
 * @throws {Error} When the reviewer changed the checkout it judged.
 */
async function reviewerTurn(
  scope: CorrectionReviewScope,
  diff: string,
  attempt: number,
): Promise<ReviewerTurn> {
  const { deps, integrationWorktree, use } = scope
  const { invokingSessionID, plan } = deps
  const model = resolvedRoleModel(deps.config, "reviewer")
  reportTaskStage(deps, INTEGRATION_CARD, "review", { note: use.reviewNote, model })
  await roleMilestone(
    deps.api,
    invokingSessionID,
    `${use.title}: a fresh read-only reviewer judges the correction.`,
    { stage: "review" },
  )
  const pinned = await checkoutState(integrationWorktree)
  const sessionId = await spawnTrackedSession(
    deps,
    {
      [PARENT_ID_KEY]: invokingSessionID,
      title: `Reviewer: ${use.subject} — ${plan.slug}`,
      directory: integrationWorktree,
      permissions: reviewerRules(plan),
      verification: [],
      model,
      // The signal the reviewer's turn is bound to, so a stop ends the spawn before the host creates a session.
      signal: deps.signal,
    },
    {
      role: "reviewer",
      note: reviewerNote(use.reviewNote, attempt),
      sink: runCardAgentSink(deps, INTEGRATION_CARD),
    },
  )
  const turn = await settled(
    promptVerdictWithFormatRetry(deps.api, sessionId, {
      packet: use.reviewPacket(diff),
      retryPacket: verdictRetryPacket(),
      options: roleTurnOptions(deps, deps.signal, "integration-review"),
      parse: (text) => parseVerdictRecord(text)?.verdict ?? null,
      announce: async (verdict: Verdict) => {
        await roleMilestone(
          deps.api,
          invokingSessionID,
          `${use.title}: the correction's review returned ${verdict.verdict} (${verdict.findings.length} findings).`,
          { stage: "review", verdict: verdict.verdict },
        )
        return verdict
      },
    }),
  )
  try {
    await finishAfterTurn(deps, invokingSessionID, sessionId, turn)
  } catch (error) {
    throw new UnrestoredCheckoutError(
      `correction reviewer stop could not be confirmed: ${errorMessage(error)}`,
      { cause: error },
    )
  }
  if (!sameCheckout(pinned, await checkoutState(integrationWorktree))) {
    throw new Error(
      "Read-only correction reviewer changed the plan checkout; its review is invalid",
    )
  }
  return turn
}

export { reviewCorrection }
