/**
 * Keep a background run's invoking location loaded while the run works.
 *
 * OpenCode unloads a location's services, and with them this plugin instance
 * and its run, once the location has gone `experimental.location_idle_timeout`
 * (60 minutes by default) without session events stamped with that location,
 * unless one of its sessions is executing or owns a background job. Plugin
 * calls such as title updates and synthetic messages are not stamped, so only
 * an executing session keeps the location. The anchor is a child of the
 * invoking session, which inherits its location, whose single step the session
 * adapter holds in the host's `context` hook, before any model request, until
 * the run settles.
 */

import { errorMessage } from "../errorMessage.ts"
import { isPlainRecord } from "../record.ts"
import { REPEAT, repeatSequentially } from "../sequential.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
  SessionInterruptedError,
  TURN_INTERRUPTED_MESSAGE,
} from "../sessions.ts"

/** Bound for an admitted anchor turn to reach the hold. */
const ANCHOR_ENGAGE_TIMEOUT_MS = HOST_REQUEST_TIMEOUT_MS

async function keepAnchored(
  api: OpenCodeSessionApi,
  options: LocationAnchorOptions,
  signal: AbortSignal,
): Promise<void> {
  const hold = api.holdExecution?.bind(api)
  if (!hold) {
    options.onFailure("the session adapter cannot hold a session's execution")
    return
  }
  const exhausted = await repeatSequentially(
    async (started): Promise<string | undefined | typeof REPEAT> => {
      const lost = await anchorOnce(api, hold, options, signal).then(
        () => "the anchor session stopped executing",
        errorMessage,
      )
      if (signal.aborted) {
        return undefined
      }
      options.onLost(lost)
      if (started + 1 < MAX_ANCHOR_STARTS) {
        return REPEAT
      }
      return lost
    },
  )
  if (exhausted !== undefined) {
    options.onFailure(
      `${exhausted}; ${MAX_ANCHOR_STARTS} anchor sessions ended before the run settled`,
    )
  }
}

/** Run one anchor until its execution ends or `signal` aborts, then remove it. */
async function anchorOnce(
  api: OpenCodeSessionApi,
  hold: NonNullable<OpenCodeSessionApi["holdExecution"]>,
  options: LocationAnchorOptions,
  signal: AbortSignal,
): Promise<void> {
  const input: Record<string, unknown> = { parentID: options.parentID, title: options.title }
  const model = await parentModel(api, options.parentID, signal)
  if (model) {
    input.model = model
  }
  const { id } = await boundedHostRequest(
    (request) => api.create(input, { signal: request }),
    HOST_REQUEST_TIMEOUT_MS,
    undefined,
    signal,
  )
  const held = hold({ sessionID: id })
  try {
    await boundedHostRequest(
      (request) =>
        api.prompt(
          { sessionID: id, text: `${ANCHOR_FRAME}\n${options.title}` },
          { signal: request },
        ),
      HOST_REQUEST_TIMEOUT_MS,
      undefined,
      signal,
    )
    await boundedHostRequest(
      () => held.engaged,
      ANCHOR_ENGAGE_TIMEOUT_MS,
      "the anchor's turn never reached the hold",
      signal,
    )
    options.onHeld(id)
    await executionEnded(api, id, signal)
  } finally {
    await releaseAnchor(api, id, held, options.onLost)
  }
}

/** The parent's model, so the anchor's turn resolves the same model; without one the host default applies. */
async function parentModel(
  api: SessionApi,
  parentId: string,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const info = await boundedHostRequest(
    (request) => api.get({ sessionID: parentId }, { signal: request }),
    HOST_REQUEST_TIMEOUT_MS,
    undefined,
    signal,
  )
  if (isPlainRecord(info.model)) {
    return info.model
  }
  return undefined
}

/** Wait, unbounded but abortable, until the anchor's execution ends. */
function executionEnded(api: SessionApi, sessionId: string, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) {
    return Promise.reject(new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE))
  }
  const controller = new AbortController()
  const abort = (): void => controller.abort()
  signal.addEventListener("abort", abort, { once: true })
  return Promise.race([
    api.wait({ sessionID: sessionId }, { signal: controller.signal }),
    new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(new SessionInterruptedError(TURN_INTERRUPTED_MESSAGE)),
        { once: true },
      )
    }),
  ]).finally(() => signal.removeEventListener("abort", abort))
}

/**
 * Interrupt the anchor first, so its step ends without failing, then release the
 * hold, which fails the step should the interrupt not have applied, and remove
 * the session. Each failure is reported and never stops the later steps.
 */
async function releaseAnchor(
  api: SessionApi,
  sessionId: string,
  held: ExecutionHold,
  report: (message: string) => void,
): Promise<void> {
  const interrupt = api.interrupt?.bind(api)
  try {
    if (interrupt) {
      await boundedHostRequest(
        (request) => interrupt({ sessionID: sessionId, resume: false }, { signal: request }),
        HOST_REQUEST_TIMEOUT_MS,
      )
    }
  } catch (error) {
    report(`anchor ${sessionId} could not be interrupted: ${errorMessage(error)}`)
  }
  held.release()
  try {
    await boundedHostRequest(
      (request) => api.remove({ sessionID: sessionId }, { signal: request }),
      HOST_REQUEST_TIMEOUT_MS,
    )
  } catch (error) {
    report(`anchor ${sessionId} could not be removed: ${errorMessage(error)}`)
  }
}

/** First line of every anchor prompt; it marks an anchor's transcript for the hold hook. */
export const ANCHOR_FRAME =
  "[makina location anchor — keeps this location loaded while a background run works; the host holds this turn before any model request]"

/** Ending of every anchor session title, after the run it keeps loaded. */
export const ANCHOR_TITLE_SUFFIX = " · keeps this location loaded"

/** Title of the anchor session for the run of plan `slug`. */
export function anchorTitle(slug: string): string {
  return `Makina run ${slug}${ANCHOR_TITLE_SUFFIX}`
}

/** Anchor sessions one run may start; an anchor ends early only when something else stops it. */
export const MAX_ANCHOR_STARTS = 4

/** A held session step: `engaged` settles once the host's step reaches the hold. */
export interface ExecutionHold {
  engaged: Promise<void>
  release: () => void
}

/** The OpenCode session adapter: the core session API plus execution holds. */
export interface OpenCodeSessionApi extends SessionApi {
  /**
   * Plugin-owned adapter capability: hold the session's next model step in the
   * host's `context` hook, before any model request, until released; the hold
   * then fails that step, so no request is ever sent.
   */
  holdExecution?: (input: { sessionID: string }) => ExecutionHold
}

export interface LocationAnchorOptions {
  /** The invoking session; the anchor inherits its location and model. */
  parentID: string
  title: string
  /** Told each time an anchor's step is held, so the hold is observable. */
  onHeld: (sessionId: string) => void
  /** Told each time an anchor ends or fails before the run settles. */
  onLost: (message: string) => void
  /** Told once when no anchor can hold the location any more. */
  onFailure: (message: string) => void
}

/** Whether a host transcript starts with an anchor prompt. */
export function isAnchorTranscript(messages: readonly unknown[]): boolean {
  const [first] = messages
  if (!(isPlainRecord(first) && first.role === "user" && Array.isArray(first.content))) {
    return false
  }
  return first.content.some(
    (part: unknown) =>
      isPlainRecord(part) &&
      part.type === "text" &&
      typeof part.text === "string" &&
      part.text.startsWith(ANCHOR_FRAME),
  )
}

/**
 * Hold the parent's location with one executing anchor session at a time,
 * replacing an anchor that ends early up to {@link MAX_ANCHOR_STARTS} starts.
 * The returned stop interrupts, releases and removes the current anchor and
 * resolves once it is gone; it never rejects.
 */
export function startLocationAnchor(
  api: OpenCodeSessionApi,
  options: LocationAnchorOptions,
): () => Promise<void> {
  const controller = new AbortController()
  const anchored = keepAnchored(api, options, controller.signal)
  return () => {
    controller.abort()
    return anchored
  }
}
