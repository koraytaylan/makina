import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import { errorMessage } from "./errorMessage.ts"
import type { SessionApi } from "./sessions.ts"

const MOVE_TIMEOUT_MS = 30_000

/** Await actual host movement, not just admission, without waiting for the invoking conversation to become idle. */
export async function moveInitializedSession(
  api: SessionApi,
  events: PluginContext["event"],
  target: { sessionId: string; directory: string },
  timeoutMs = MOVE_TIMEOUT_MS,
): Promise<void> {
  const { sessionId, directory } = target
  const controller = new AbortController()
  const confirmation = observeMove(events, sessionId, directory, controller.signal).then(
    () => undefined,
    (error: unknown) => new Error(errorMessage(error), { cause: error }),
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      applyMove(api, target, controller.signal, confirmation),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error("timed out awaiting host confirmation of session movement"))
          controller.abort()
        }, timeoutMs)
      }),
    ])
  } catch (error) {
    throw new Error(
      `repository initialized in ${directory}, but session move failed: ${errorMessage(error)}`,
      { cause: error },
    )
  } finally {
    clearTimeout(timer)
    controller.abort()
    await confirmation
  }
}

async function applyMove(
  api: SessionApi,
  target: { sessionId: string; directory: string },
  signal: AbortSignal,
  confirmation: Promise<Error | undefined>,
): Promise<void> {
  const { sessionId, directory } = target
  if (!api.move) throw new Error("host cannot move this session")
  await api.move({ sessionID: sessionId, directory, delivery: "steer" }, { signal })
  const info = await api.get({ sessionID: sessionId }, { signal })
  const location = info.location as { directory?: string } | string | undefined
  const actual = typeof location === "string" ? location : location?.directory
  if (actual === directory) return
  // Admission can return before the inbox move reaches its execution boundary;
  // the matching durable event is authoritative even if metadata still lags.
  const error = await confirmation
  if (error) throw error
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
    )
      return
  }
  throw new Error("session move event stream ended before confirmation")
}
