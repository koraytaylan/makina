/** Admission and observation of one prompt turn: baseline, admission, wait and compaction-bounded messages. */

import { setTimeout as delay } from "node:timers/promises"
import { doublingBackoffMs } from "./backoff.ts"
import { PROMPT_ID_KEY, SESSION_ID_FIELD } from "./externalKeys.ts"
import { journalEvent } from "./journal.ts"
import { noop } from "./noop.ts"
import { stopDeadlockedRoleProcesses } from "./roleEnvironment.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import type { TranscriptMessage } from "./sessionShapes.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MESSAGE,
  HOST_REQUEST_TIMEOUT_MS,
  type PromptInput,
  type PromptOptions,
  type SessionApi,
  TURN_INTERRUPTED_MESSAGE,
} from "./sessions.ts"
import { TransientError } from "./transientError.ts"
import type { Message } from "./turnTranscript.ts"

interface TurnContext {
  api: SessionApi
  sessionId: string
  text: string
  options: PromptOptions
  /** Set on the one report-recovery turn, which never starts another. */
  recovery: boolean
  state: {
    admissionId: string
    admitted?: { id?: string }
    submitted: boolean
    baselineCaptured: boolean
    previousIds: Set<string | undefined>
    /** Messages whose token usage `onUsage` already received. */
    countedIds: Set<string>
    /**
     * A fresh completed compaction hid the admitted request and no admission
     * evidence proves the turn ours or another's, so its reply cannot be correlated.
     */
    hiddenByCompaction?: boolean
  }
}

function turnHostRequest<T>(
  context: TurnContext,
  work: (requestSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  return boundedHostRequest(
    work,
    context.options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS,
    HOST_REQUEST_TIMEOUT_MESSAGE,
    context.options.signal,
  )
}

/** How often a waiting turn reports its elapsed time to {@link PromptOptions.onWait}. */
const TURN_WAIT_TICK_MS = 30_000

/** Runs `work` while `onTick` reports the elapsed time each interval; the tick never outlives the wait. */
async function reportingWait(
  onTick: ((elapsedMs: number) => void) | undefined,
  work: Promise<unknown>,
  intervalMs = TURN_WAIT_TICK_MS,
): Promise<unknown> {
  if (onTick === undefined) {
    return work
  }
  const started = Date.now()
  const timer = setInterval(() => onTick(Date.now() - started), intervalMs)
  try {
    return await work
  } finally {
    clearInterval(timer)
  }
}

/**
 * The tick of a waiting turn: its elapsed time for `onWait`, and a look at the role's processes, which kills each
 * deadlocked one and tells `onNotice` (stopDeadlockedRoleProcesses). Two looks find a deadlock, so one is found within
 * two ticks of forming. A look still under way skips the next tick's, so looks never pile up.
 */
function turnTick(context: TurnContext): (elapsedMs: number) => void {
  const { api, sessionId, options } = context
  let looking = false
  return (elapsedMs) => {
    options.onWait?.(elapsedMs)
    if (looking) {
      return
    }
    looking = true
    stopDeadlockedRoleProcesses(api, sessionId)
      .then((reports) => {
        for (const report of reports) {
          options.onNotice?.(report)
        }
      }, noop)
      .finally(() => {
        looking = false
      })
  }
}

/** Expired wait requests only renew observation; they never interrupt the worker or resubmit work. */
function waitForTurn(
  api: SessionApi,
  sessionId: string,
  timeoutMs: number,
  cancellation?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const next = (): void => {
      boundedHostRequest(
        (signal) => api.wait({ [SESSION_ID_FIELD]: sessionId }, { signal }),
        timeoutMs,
        HOST_REQUEST_TIMEOUT_MESSAGE,
        cancellation,
      ).then(resolve, (error: unknown) => {
        if (error instanceof TransientError && error.message === HOST_REQUEST_TIMEOUT_MESSAGE) {
          next()
          return
        }
        reject(error)
      })
    }
    next()
  })
}

async function readTurnMessages(
  context: TurnContext,
  attempt: number,
  signal: AbortSignal,
): Promise<readonly TranscriptMessage[]> {
  const { api, sessionId, text, options, state } = context
  if (attempt > 0) {
    await sleep(doublingBackoffMs(options.backoffMs, attempt), signal)
  }
  if (!state.baselineCaptured) {
    const before = await turnHostRequest(context, (requestSignal) =>
      api.context({ [SESSION_ID_FIELD]: sessionId }, { signal: requestSignal }),
    )
    for (const message of before) {
      state.previousIds.add((message as Message).id)
    }
    state.baselineCaptured = true
  }
  if (!state.submitted) {
    const input: PromptInput = {
      ...options.attachments,
      [SESSION_ID_FIELD]: sessionId,
      id: state.admissionId,
      text,
    }
    if (options.delivery) {
      input.delivery = options.delivery
    }
    state.admitted = (await turnHostRequest(context, (requestSignal) =>
      api.prompt(input, { signal: requestSignal }),
    )) as { id?: string } | undefined
    state.submitted = true
    journalEvent("prompt", { sessionId, admissionId: state.admissionId, text })
  }
  await reportingWait(
    turnTick(context),
    waitForTurn(
      api,
      sessionId,
      options.requestTimeoutMs ?? HOST_REQUEST_TIMEOUT_MS,
      options.signal,
    ),
    options.waitTickMs,
  )
  const messages = await turnHostRequest(context, (requestSignal) =>
    api.context({ [SESSION_ID_FIELD]: sessionId }, { signal: requestSignal }),
  )
  journalEvent("turn", {
    sessionId,
    attempt,
    messages: messages.filter((raw) => !state.previousIds.has((raw as Message).id)),
  })
  const promptId = state.admitted?.id
  if (!promptId || messages.some((raw) => (raw as Message).id === promptId)) {
    return messages
  }
  return compactedTurnMessages(context, messages, promptId)
}

/** Restore only a host-proven boundary; never treat summary prose or a merely new reply as correlation. */
function compactedTurnMessages(
  context: TurnContext,
  messages: readonly TranscriptMessage[],
  promptId: string,
): readonly TranscriptMessage[] {
  const compacted = messages.findIndex((raw) => {
    const message = raw as Message
    return (
      message.type === "compaction" &&
      message.status === "completed" &&
      Boolean(message.id) &&
      !context.state.previousIds.has(message.id)
    )
  })
  if (compacted === -1 || messages.some((raw) => (raw as Message).type === "user")) {
    return messages
  }
  const admission = { [SESSION_ID_FIELD]: context.sessionId, [PROMPT_ID_KEY]: promptId }
  if (!context.api.ownsCompactedTurn?.(admission)) {
    context.state.hiddenByCompaction = !context.api.foreignAdmission?.(admission)
    return messages
  }
  // The native admission hook observed this exact prompt and no subsequent prompt;
  // the fresh completed compaction therefore replaced its boundary, not another turn's.
  return [{ type: "user", id: promptId, text: context.text }, ...messages.slice(compacted)]
}

/**
 * Waits `ms` unless `signal` aborts first; an abort (including one already
 * signalled) rejects with the shared turn-interruption error so retry loops stop.
 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal }).catch(() => {
    throw new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)
  })
}

export type { TurnContext }
export { readTurnMessages, reportingWait, sleep }
