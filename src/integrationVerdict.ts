import { CHILD_SESSION_ID_KEY } from "./externalKeys.ts"
import { MAX_SCOPE_SESSION_RESTARTS, runArchitectScope } from "./factoryArchitect.ts"
import { resolvedRoleModel } from "./factoryContext.ts"
import {
  promptVerdictWithFormatRetry,
  roleSessionLossLabel,
  roleTurnOptions,
} from "./factoryRoleSessions.ts"
import type { FactoryDeps } from "./factoryTypes.ts"
import { parseIntegrationDecision } from "./integrationDecision.ts"
import { assertIntegrationPacket, integrationReceiptInstructions } from "./integrationPacket.ts"
import type { IntegrationDecision } from "./integrationReviewTypes.ts"
import { verdictRetryPacket } from "./promptsIntegration.ts"
import { roleMilestone } from "./sessionActivity.ts"
import { SessionNoReplyError } from "./sessionNoReplyError.ts"
import { SessionTransportError } from "./sessionTransportError.ts"
import { readOnlyArchitectRules } from "./verification.ts"

/**
 * Obtain an independent integration decision with one format retry and configured-session cleanup.
 * An abort of `signal` interrupts the active review session through the host
 * cancellation API and starts no replacement session.
 */
function integrationVerdict(options: {
  deps: FactoryDeps
  worktree: string
  round: number
  packet: string
  label?: string
  id?: string
  signal?: AbortSignal
}): Promise<IntegrationDecision | null> {
  const { deps, worktree, round, packet } = options
  let scope: string
  if (options.label) {
    scope = ` — ${options.label}`
  } else {
    scope = ""
  }
  assertIntegrationPacket(packet)
  // Each replacement review session continues the same scope; a stop observed
  // before one exists never spawns it, even when the marker was persisted
  // between monitor polls.
  return runArchitectScope(deps, {
    signal: options.signal,
    title: `Reviewer: integration review — round ${round}${scope}`,
    directory: worktree,
    // Integration and final reviewers keep a read-only architect's verification authority but never edit, delegate or
    // start lifecycle runs: read-only scope is denied up front for every path, and nothing
    // outside the integration checkout is read either.
    permissions: readOnlyArchitectRules(),
    model: resolvedRoleModel(deps.config, "reviewer"),
    turn: (sessionId) => integrationVerdictAttempt(deps, sessionId, options),
    onSuccess: (decision) => Promise.resolve(decision),
    // A lost review session falls through to the round-level recovery instead.
    restartable: (error) =>
      error instanceof SessionNoReplyError || error instanceof SessionTransportError,
    restartLog: (error, attempt) =>
      `Integration review round ${round}${scope}: the review session ${roleSessionLossLabel(error)}; retrying the scope in a fresh review session (${attempt + 1}/${MAX_SCOPE_SESSION_RESTARTS})`,
  })
}

/** One review conversation: full verdict, then the single bounded format correction. */
function integrationVerdictAttempt(
  deps: FactoryDeps,
  sessionId: string,
  options: { round: number; packet: string; label?: string; id?: string; signal?: AbortSignal },
): Promise<IntegrationDecision | null> {
  return promptVerdictWithFormatRetry(deps.api, sessionId, {
    packet: options.packet,
    retryPacket: `${verdictRetryPacket()}${(options.id && `\n${integrationReceiptInstructions(options.id)}`) || ""}`,
    options: roleTurnOptions(deps, options.signal, "integration-review"),
    parse: (text) => parseIntegrationDecision(text, options.id),
    announce: (decision) => announceIntegrationVerdict(deps, sessionId, options, decision),
  })
}

/** Post one parsed integration verdict to the invoking chat, whichever reply produced it. */
async function announceIntegrationVerdict(
  deps: FactoryDeps,
  sessionId: string,
  options: { round: number; label?: string },
  decision: IntegrationDecision,
): Promise<IntegrationDecision> {
  let choice9: string
  if (options.label) {
    choice9 = ` — ${options.label}`
  } else {
    choice9 = ""
  }
  await roleMilestone(
    deps.api,
    deps.invokingSessionID,
    `Integration round ${options.round}${choice9}: ${decision.verdict} (${decision.findings.length} findings).`,
    { [CHILD_SESSION_ID_KEY]: sessionId, role: "reviewer", verdict: decision.verdict },
  )
  return decision
}

export { integrationVerdict }
