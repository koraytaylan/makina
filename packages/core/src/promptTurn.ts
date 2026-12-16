import { recordRunWork } from "./runTiming.ts"
/** Prompt turns of role sessions: transient retries, outcome checks and compacted-report recovery. */

import { appendDiagnostic } from "./diagnostics.ts"
import { journalFailure } from "./journal.ts"
import { interruptRole } from "./roleFinish.ts"
import { SessionContentFilterError } from "./sessionContentFilterError.ts"
import {
  describeHostError,
  failedTurnError,
  formatTurnError,
  permanentProviderError,
  providerRejection,
  throwIfSessionLost,
} from "./sessionFailure.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import { SessionNoReplyError } from "./sessionNoReplyError.ts"
import { SessionQuotaError } from "./sessionQuotaError.ts"
import type { TranscriptMessage } from "./sessionShapes.ts"
import { SessionStallError } from "./sessionStallError.ts"
import {
  HOST_REQUEST_TIMEOUT_MS,
  type PromptOptions,
  type SessionApi,
  TURN_INTERRUPTED_MESSAGE,
} from "./sessions.ts"
import { SessionTruncatedError } from "./sessionTruncatedError.ts"
import { SessionTurnError } from "./sessionTurnError.ts"
import { SessionUndeliveredError } from "./sessionUndeliveredError.ts"
import { newMessageTokens, totalTokens } from "./tokenUsage.ts"
import { TransientError } from "./transientError.ts"
import { readTurnMessages, reportingWait, sleep, type TurnContext } from "./turnObserve.ts"
import {
  type AssistantReply,
  CONTENT_FILTER_FINISH,
  extractAssistantText,
  type Message,
  messageOutcome,
  TRUNCATED_FINISHES,
  turnWindow,
} from "./turnTranscript.ts"

/** The one report-recovery request for a turn whose admitted request a compaction hid. */
const COMPACTED_REPORT_REQUEST =
  "This conversation was compacted while your previous turn ran, so the host cannot match that turn's final reply to its request. Do not start new work. Reply now with only the final report your previous turn ended with, in exactly the format its request required."

/** Retry backoffs a refusal for want of credit waits, so one session's requests can settle. */
const QUOTA_WAIT_BACKOFF_UNITS = 240

/** Longest wait after a refusal for want of credit, however large the configured backoff. */
const QUOTA_WAIT_CEILING_MS = 300_000

/** The share of the wait added at random, so sessions refused together do not return together. */
const QUOTA_WAIT_JITTER = 0.5

/**
 * Submit a prompt to a session, wait for the turn to end, and return the
 * reply that answers it (see extractReplyAfter), never a pre-existing reply.
 * Transport/observation failures retry with doubling backoff: a prompt confirmed
 * admitted is never resubmitted, while one whose admission was not confirmed is
 * retried under the same idempotent admission ID;
 * explicit failed-turn diagnostics are surfaced immediately, not retried as missing text.
 * @throws {TransientError} When the initial attempt and all retries fail.
 * @throws {SessionTurnError} When the host reports a terminal turn failure or rejects a permanent request.
 */
function promptAndExtract(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): Promise<string> {
  const started = performance.now()
  return promptAttempt(freshTurn(api, sessionId, text, options))
    .catch((error: unknown) => {
      journalFailure("role turn", error, { sessionId })
      throw error
    })
    .finally(() => recordRunWork({ turns: 1, roleMs: performance.now() - started }))
}

/** A not yet admitted turn with its own idempotent admission key. */
function freshTurn(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): TurnContext {
  return {
    api,
    sessionId,
    text,
    options,
    recovery: false,
    state: {
      admissionId: `msg_${crypto.randomUUID()}`,
      submitted: false,
      baselineCaptured: false,
      previousIds: new Set(),
      countedIds: new Set(),
    },
  }
}

async function handlePromptError(
  context: TurnContext,
  error: unknown,
  attempt: number,
): Promise<string> {
  const { api, sessionId, options, state } = context
  throwIfSessionLost(error)
  if (error instanceof SessionStallError) {
    options.onNotice?.("Stopping the stalled role's turn.")
    try {
      await interruptRole(api, sessionId, options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS)
    } catch {
      // Preserve SessionStallError so the caller recovers the stalled session rather than failing on interrupt.
    }
    throw error
  }
  if (error instanceof SessionTurnError) {
    throw await settledQuotaRefusal(context, error)
  }
  if (permanentProviderError(error)) {
    throw await settledQuotaRefusal(
      context,
      providerRejection(error, formatTurnError(error), { cause: error }),
    )
  }
  if (error instanceof SessionInterruptedError) {
    options.onNotice?.("Stopping the role's turn.")
    try {
      await interruptRole(api, sessionId, options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS)
    } catch {
      // Preserve SessionInterruptedError so stop/abort classification is never replaced by a transient interrupt failure.
    }
    throw error
  }
  // A turn never delivered is admitted again on its retry, as a failed admission is.
  if (error instanceof SessionUndeliveredError) {
    state.submitted = false
  }
  if (error instanceof SessionNoReplyError && state.hiddenByCompaction && !context.recovery) {
    return recoverCompactedReport(context)
  }
  if (attempt < options.retries) {
    options.onNotice?.(`Transient failure; retrying (${attempt + 1}/${options.retries}).`)
    return promptAttempt(context, attempt + 1)
  }
  return exhaustedTurn(context, error)
}

/** Retry transport work in order while retaining one admission key and the configured turn policy. */
async function promptAttempt(context: TurnContext, attempt = 0): Promise<string> {
  const { text, options, state } = context
  try {
    const messages = await readTurnMessages(
      context,
      attempt,
      options.signal ?? new AbortController().signal,
    )
    const turnMessages = turnWindow(messages, text, state.admitted?.id)
    let reportedMessages = turnMessages
    if (reportedMessages === undefined && state.hiddenByCompaction) {
      reportedMessages = messages
    }
    reportTurnUsage(context, reportedMessages)
    assertTurnSucceeded(context, turnMessages)
    return freshReplyText(turnMessages && extractAssistantText(turnMessages), state)
  } catch (error) {
    return handlePromptError(context, error, attempt)
  }
}

/**
 * A failed turn's error, after the wait a refusal for want of credit is owed: the requests still in
 * flight may be what the credit cannot cover, so the fresh session that follows must not start at
 * once, nor at the same moment as every other session that was refused with it.
 * @throws {SessionInterruptedError} When the turn's signal aborts during the wait.
 */
async function settledQuotaRefusal(
  context: TurnContext,
  failure: SessionTurnError,
): Promise<SessionTurnError> {
  if (failure instanceof SessionQuotaError) {
    const { backoffMs, signal, onNotice } = context.options
    const wait = Math.min(backoffMs * QUOTA_WAIT_BACKOFF_UNITS, QUOTA_WAIT_CEILING_MS)
    onNotice?.("Provider quota reached; waiting before the retry.")
    await reportingWait(
      context.options.onWait,
      sleep(wait * (1 + Math.random() * QUOTA_WAIT_JITTER), signal ?? new AbortController().signal),
    )
  }
  return failure
}

/**
 * Settle a turn whose retries are spent: a reply a compaction hid without
 * admission evidence gets its one report recovery, any other missing reply
 * stays a no-reply, and every other failure becomes a transient failure.
 */
function exhaustedTurn(context: TurnContext, error: unknown): Promise<string> {
  if (!(error instanceof SessionNoReplyError)) {
    throw new TransientError(
      `session failed after ${context.options.retries} transient retries: ${describeHostError(error)}`,
      { cause: error },
    )
  }
  if (context.state.hiddenByCompaction && !context.recovery) {
    return recoverCompactedReport(context)
  }
  throw error
}

/** Hand the tokens a turn's new messages report to `onUsage`, including those of a failed turn. */
function reportTurnUsage(context: TurnContext, turnMessages?: readonly TranscriptMessage[]): void {
  const { onUsage } = context.options
  if (!(onUsage && turnMessages)) {
    return
  }
  const fresh = turnMessages.filter((raw) => !context.state.previousIds.has((raw as Message).id))
  const tokens = newMessageTokens(fresh, context.state.countedIds)
  if (totalTokens(tokens) > 0) {
    onUsage(tokens)
  }
}

/**
 * A fresh reply's text; a truncated or filtered one is a terminal provider outcome,
 * never partial text or a retryable no-reply.
 * @throws {SessionTurnError} For a fresh reply cut by the token limit or a content filter.
 * @throws {SessionNoReplyError} When no fresh reply has text.
 */
function freshReplyText(reply: AssistantReply | undefined, state: TurnContext["state"]): string {
  if (reply && !state.previousIds.has(reply.id)) {
    if (reply.finish === CONTENT_FILTER_FINISH) {
      throw new SessionContentFilterError(`assistant reply ended with finish=${reply.finish}`)
    }
    if (reply.finish && TRUNCATED_FINISHES.has(reply.finish)) {
      throw new SessionTruncatedError(`assistant reply ended with finish=${reply.finish}`)
    }
    if (reply.text.trim() !== "") {
      return reply.text
    }
  }
  throw new SessionNoReplyError("session produced no assistant reply")
}

function assertTurnSucceeded(
  context: TurnContext,
  turnMessages?: readonly TranscriptMessage[],
): void {
  if (!turnMessages) {
    return
  }
  const fresh = turnMessages.filter((raw) => !context.state.previousIds.has((raw as Message).id))
  for (const raw of fresh.toReversed()) {
    const message = raw as Message
    const outcome = messageOutcome(message)
    if (outcome === "interrupted") {
      throw new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)
    }
    if (outcome === "failed") {
      throw failedTurnError(message.error)
    }
    if (outcome === "succeeded") {
      return
    }
  }
}

/**
 * Ask the session once, as a fresh admission, for the final report of a turn
 * whose request a compaction hid without admission evidence. The new request
 * is visible after the compaction, so its reply correlates by its own admission;
 * the hidden turn's reply is never adopted and its work is never resubmitted.
 */
function recoverCompactedReport(context: TurnContext): Promise<string> {
  const { api, sessionId, options } = context
  options.onNotice?.("A compaction hid the reply; requesting the final report once.")
  appendDiagnostic(
    `role session ${sessionId}: a compaction hid the admitted request and no admission evidence correlated its reply; requesting the final report once`,
  )
  return promptAttempt({
    ...freshTurn(api, sessionId, COMPACTED_REPORT_REQUEST, options),
    recovery: true,
  })
}

export { COMPACTED_REPORT_REQUEST, promptAndExtract }
