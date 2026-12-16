/** Bounded stall-aware turn wait and host/transcript activity checks. */

import { errorMessage } from "./errorMessage.ts"
import { SESSION_ID_FIELD } from "./externalKeys.ts"
import { SessionInterruptedError } from "./sessionInterruptedError.ts"
import type { TranscriptMessage } from "./sessionShapes.ts"
import { SessionStallError } from "./sessionStallError.ts"
import { boundedHostRequest, HOST_REQUEST_TIMEOUT_MESSAGE, type SessionApi } from "./sessions.ts"
import { sha256Hex } from "./sha256.ts"
import { TransientError } from "./transientError.ts"
import type { Message } from "./turnTranscript.ts"
import { verificationActivity } from "./verificationRegistry.ts"

/** Maximum zero-activity wall-clock duration before a stalled turn fails recoverably. */
const DEFAULT_TURN_STALL_MS = 900_000

function transcriptActivityKey(
  messages: readonly TranscriptMessage[],
  excludedIds: ReadonlySet<string | undefined> = new Set(),
): string {
  const fresh = messages.filter((raw) => !excludedIds.has((raw as Message).id))
  const tools: string[] = []
  for (const row of fresh) {
    if ("activity" in row && row.activity) {
      tools.push(row.activity)
    }
  }
  return sha256Hex(JSON.stringify([fresh.length, fresh.at(-1), tools]))
}

async function readHostActivity(
  api: SessionApi,
  sessionId: string,
  timeoutMs: number,
  cancellation?: AbortSignal,
): Promise<string | undefined> {
  const activity = api.activity?.bind(api)
  if (activity === undefined) {
    return undefined
  }
  try {
    const value = await boundedHostRequest(
      (signal) => Promise.resolve(activity({ [SESSION_ID_FIELD]: sessionId }, { signal })),
      timeoutMs,
      HOST_REQUEST_TIMEOUT_MESSAGE,
      cancellation,
    )
    if (value === undefined) {
      return undefined
    }
    return String(value)
  } catch (error) {
    if (error instanceof SessionInterruptedError) {
      throw error
    }
    return undefined
  }
}

interface WaitTurnState {
  lastActivityAt: number
  lastActivityKey: string | undefined
  lastHostActivity: string | undefined
  verificationRevision: number
  needsKeySync?: boolean
}

async function syncTranscriptKey(
  api: SessionApi,
  sessionId: string,
  state: WaitTurnState,
  options: {
    readonly timeoutMs: number
    readonly cancellation?: AbortSignal
    readonly excludedIds?: ReadonlySet<string | undefined>
  },
): Promise<void> {
  state.needsKeySync = false
  try {
    const messages = await boundedHostRequest(
      (signal) => api.context({ [SESSION_ID_FIELD]: sessionId }, { signal }),
      options.timeoutMs,
      HOST_REQUEST_TIMEOUT_MESSAGE,
      options.cancellation,
    )
    state.lastActivityKey = transcriptActivityKey(messages, options.excludedIds)
  } catch (error) {
    if (error instanceof SessionInterruptedError) {
      throw error
    }
  }
}

async function probeTranscriptActivity(
  api: SessionApi,
  sessionId: string,
  state: WaitTurnState,
  options: {
    readonly timeoutMs: number
    readonly cancellation?: AbortSignal
    readonly stallTimeoutMs: number
    readonly excludedIds?: ReadonlySet<string | undefined>
  },
): Promise<void> {
  let messages: readonly TranscriptMessage[]
  try {
    messages = await boundedHostRequest(
      (signal) => api.context({ [SESSION_ID_FIELD]: sessionId }, { signal }),
      options.timeoutMs,
      HOST_REQUEST_TIMEOUT_MESSAGE,
      options.cancellation,
    )
  } catch (probeError) {
    if (probeError instanceof SessionInterruptedError) {
      throw probeError
    }
    throw new SessionStallError(
      `session turn stalled and activity check failed: ${errorMessage(probeError)}`,
      { cause: probeError },
    )
  }
  const activityKey = transcriptActivityKey(messages, options.excludedIds)
  if (state.lastActivityKey !== undefined && activityKey === state.lastActivityKey) {
    throw new SessionStallError(
      `session turn stalled with no transcript activity for ${options.stallTimeoutMs}ms`,
    )
  }
  state.lastActivityKey = activityKey
  state.lastActivityAt = Date.now()
  state.needsKeySync = false
}

async function waitTurnSlice(
  api: SessionApi,
  sessionId: string,
  state: WaitTurnState,
  options: {
    readonly timeoutMs: number
    readonly cancellation?: AbortSignal
    readonly stallTimeoutMs: number
    readonly excludedIds?: ReadonlySet<string | undefined>
  },
): Promise<unknown> {
  try {
    return await boundedHostRequest(
      (signal) => api.wait({ [SESSION_ID_FIELD]: sessionId }, { signal }),
      options.timeoutMs,
      HOST_REQUEST_TIMEOUT_MESSAGE,
      options.cancellation,
    )
  } catch (error) {
    if (!(error instanceof TransientError && error.message === HOST_REQUEST_TIMEOUT_MESSAGE)) {
      throw error
    }
    const hostActivity = await readHostActivity(
      api,
      sessionId,
      options.timeoutMs,
      options.cancellation,
    )
    const verification = verificationActivity(sessionId)
    if (
      verification.phase ||
      verification.revision !== state.verificationRevision ||
      (hostActivity !== undefined && hostActivity !== state.lastHostActivity)
    ) {
      state.verificationRevision = verification.revision
      state.lastHostActivity = hostActivity ?? state.lastHostActivity
      state.lastActivityAt = Date.now()
      state.needsKeySync = true
      return waitTurnSlice(api, sessionId, state, options)
    }
    if (Date.now() - state.lastActivityAt >= options.stallTimeoutMs) {
      await probeTranscriptActivity(api, sessionId, state, options)
    } else if (state.needsKeySync) {
      await syncTranscriptKey(api, sessionId, state, options)
    }
    return waitTurnSlice(api, sessionId, state, options)
  }
}

/** Expired wait requests only renew observation up to `stallTimeoutMs` with no transcript or host activity. */
function waitForTurn(
  api: SessionApi,
  sessionId: string,
  timeoutMs: number,
  options: {
    readonly cancellation?: AbortSignal
    readonly stallTimeoutMs?: number
    readonly initialActivityKey?: string
    readonly initialHostActivity?: string
    readonly excludedIds?: ReadonlySet<string | undefined>
  } = {},
): Promise<unknown> {
  const {
    cancellation,
    stallTimeoutMs = DEFAULT_TURN_STALL_MS,
    initialActivityKey,
    initialHostActivity,
    excludedIds,
  } = options
  const state = {
    lastActivityAt: Date.now(),
    lastActivityKey: initialActivityKey,
    lastHostActivity: initialHostActivity,
    verificationRevision: verificationActivity(sessionId).revision,
  }
  return waitTurnSlice(api, sessionId, state, {
    timeoutMs,
    cancellation,
    stallTimeoutMs,
    excludedIds,
  })
}

export { DEFAULT_TURN_STALL_MS, readHostActivity, transcriptActivityKey, waitForTurn }
