import { errorMessage } from "@makina/core/errorMessage.ts"
import { SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
} from "@makina/core/sessions.ts"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"

/** Bounded grace window for the move event stream to settle on cleanup after aborting. */
const CONFIRMATION_DRAIN_MS = 1000

/** The host session API with its `move` capability, bound and known present. */
interface InitHost {
  api: SessionApi
  move: NonNullable<SessionApi["move"]>
}

/**
 * Await actual host movement, not just admission, without waiting for the
 * invoking conversation to become idle. The caller supplies the host's bound
 * `move` capability, having refused already when the host lacks one.
 */
async function moveInitializedSession(
  host: InitHost,
  events: PluginContext["event"],
  target: { sessionId: string; directory: string },
  timeoutMs = HOST_REQUEST_TIMEOUT_MS,
): Promise<void> {
  const { sessionId, directory } = target
  const controller = new AbortController()
  const confirmation = observeMove(events, sessionId, directory, controller.signal).then(
    () => undefined,
    (error: unknown) => new Error(errorMessage(error), { cause: error }),
  )
  try {
    await boundedHostRequest(
      (signal) => applyMove(host, target, signal, confirmation),
      timeoutMs,
      "timed out awaiting host confirmation of session movement",
    )
  } catch (error) {
    throw new Error(
      `repository initialized in ${directory}, but session move failed: ${errorMessage(error)}`,
      { cause: error },
    )
  } finally {
    // The bounded move cannot cancel or drain the event subscription itself.
    controller.abort()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      confirmation,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CONFIRMATION_DRAIN_MS)
        timer.unref?.()
      }),
    ])
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

async function applyMove(
  host: InitHost,
  target: { sessionId: string; directory: string },
  signal: AbortSignal,
  confirmation: Promise<Error | undefined>,
): Promise<void> {
  const { api, move } = host
  const { sessionId, directory } = target
  await move({ [SESSION_ID_FIELD]: sessionId, directory, delivery: "steer" }, { signal })
  const info = await api.get({ [SESSION_ID_FIELD]: sessionId }, { signal })
  if (info.directory === directory) {
    return
  }
  // Admission can return before the inbox move reaches its execution boundary;
  // the matching durable event is authoritative even if metadata still lags.
  const error = await confirmation
  if (error) {
    throw error
  }
}

async function observeMove(
  events: PluginContext["event"],
  sessionId: string,
  directory: string,
  signal: AbortSignal,
): Promise<void> {
  for await (const event of events.subscribe({ signal })) {
    if (
      event.type === "session.moved" &&
      event.data.sessionID === sessionId &&
      event.data.location.directory === directory
    ) {
      return
    }
  }
  throw new Error("session move event stream ended before confirmation")
}

export type { InitHost }
export { moveInitializedSession }
