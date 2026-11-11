/** Prompt turns of role sessions: the turn limit, transient retries, outcome checks and compacted-report recovery. */

import { appendDiagnostic } from "./diagnostics.ts"
import { interruptRole } from "./roleFinish.ts"
import {
  describeHostError,
  failedTurnError,
  formatTurnError,
  permanentProviderError,
  throwIfSessionLost,
} from "./sessionFailure.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import { SessionNoReplyError } from "./sessionNoReplyError.ts"
import { SessionRejectedError } from "./sessionRejectedError.ts"
import type { TranscriptMessage } from "./sessionShapes.ts"
import {
  HOST_REQUEST_TIMEOUT_MS,
  type PromptOptions,
  type SessionApi,
  TURN_INTERRUPTED_MESSAGE,
} from "./sessions.ts"
import { SessionTurnError } from "./sessionTurnError.ts"
import { SessionUndeliveredError } from "./sessionUndeliveredError.ts"
import { newMessageTokens, totalTokens } from "./tokenUsage.ts"
import { TransientError } from "./transientError.ts"
import { readTurnMessages, type TurnContext } from "./turnObserve.ts"
import {
  type AssistantReply,
  extractAssistantText,
  type Message,
  messageOutcome,
  TRUNCATED_FINISHES,
  turnWindow,
} from "./turnTranscript.ts"

/** The one report-recovery request for a turn whose admitted request a compaction hid. */
const COMPACTED_REPORT_REQUEST =
  "This conversation was compacted while your previous turn ran, so the host cannot match that turn's final reply to its request. Do not start new work. Reply now with only the final report your previous turn ended with, in exactly the format its request required."

/** Default bound on one role prompt: a model still looping after this long is not converging. */
const ROLE_TURN_LIMIT_MS = 14_400_000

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
async function promptAndExtract(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): Promise<string> {
  if (options.turnLimitMs === null) {
    return promptTurn(api, sessionId, text, options)
  }
  const limitMs = options.turnLimitMs ?? ROLE_TURN_LIMIT_MS
  const limit = AbortSignal.timeout(limitMs)
  const signals = [limit]
  if (options.signal) {
    signals.push(options.signal)
  }
  const signal = AbortSignal.any(signals)
  try {
    return await promptTurn(api, sessionId, text, { ...options, signal })
  } catch (error) {
    if (error instanceof SessionInterruptedError && limit.aborted && !options.signal?.aborted) {
      throw new SessionTurnError(`session turn exceeded ${limitMs} ms and was interrupted`, {
        cause: error,
      })
    }
    throw error
  }
}

function promptTurn(
  api: SessionApi,
  sessionId: string,
  text: string,
  options: PromptOptions,
): Promise<string> {
  return promptAttempt(freshTurn(api, sessionId, text, options))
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

/** Retry transport work in order while retaining one admission key and the configured turn policy. */
async function promptAttempt(context: TurnContext, attempt = 0): Promise<string> {
  const { api, sessionId, text, options, state } = context
  try {
    const messages = await readTurnMessages(
      context,
      attempt,
      options.signal ?? new AbortController().signal,
    )
    const turnMessages = turnWindow(messages, text, state.admitted?.id)
    reportTurnUsage(context, turnMessages)
    assertTurnSucceeded(context, turnMessages)
    return freshReplyText(turnMessages && extractAssistantText(turnMessages), state)
  } catch (error) {
    throwIfSessionLost(error)
    if (error instanceof SessionTurnError) {
      throw error
    }
    if (permanentProviderError(error)) {
      throw new SessionRejectedError(formatTurnError(error), { cause: error })
    }
    if (error instanceof SessionInterruptedError) {
      await interruptRole(api, sessionId, options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS)
      throw error
    }
    // A turn never delivered is admitted again on its retry, as a failed admission is.
    if (error instanceof SessionUndeliveredError) {
      state.submitted = false
    }
    if (attempt < options.retries) {
      return promptAttempt(context, attempt + 1)
    }
    return exhaustedTurn(context, error)
  }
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
    if (reply.finish && TRUNCATED_FINISHES.has(reply.finish)) {
      throw new SessionTurnError(`assistant reply ended with finish=${reply.finish}`)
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
  appendDiagnostic(
    `role session ${sessionId}: a compaction hid the admitted request and no admission evidence correlated its reply; requesting the final report once`,
  )
  return promptAttempt({
    ...freshTurn(api, sessionId, COMPACTED_REPORT_REQUEST, options),
    recovery: true,
  })
}

export { COMPACTED_REPORT_REQUEST, promptAndExtract }
