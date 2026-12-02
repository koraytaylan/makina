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

import { errorMessage } from "@makina/core/errorMessage.ts"
import { PARENT_ID_KEY, SESSION_ID_FIELD } from "@makina/core/externalKeys.ts"
import { isPlainRecord } from "@makina/core/record.ts"
import { REPEAT, repeatSequentially } from "@makina/core/sequential.ts"
import { SessionInterruptedError } from "@makina/core/sessionInterruptedError.ts"
import type { SessionSpec } from "@makina/core/sessionShapes.ts"
import {
  boundedHostRequest,
  HOST_REQUEST_TIMEOUT_MS,
  type SessionApi,
  TURN_INTERRUPTED_MESSAGE,
} from "@makina/core/sessions.ts"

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

/**
 * Run one anchor until its execution ends or `signal` aborts, then release it. The session is
 * kept: the run's role sessions are its children, and removing it would remove their transcripts.
 */
async function anchorOnce(
  api: OpenCodeSessionApi,
  hold: NonNullable<OpenCodeSessionApi["holdExecution"]>,
  options: LocationAnchorOptions,
  signal: AbortSignal,
): Promise<void> {
  const { id, held } = await openHeldSession(api, hold, {
    [PARENT_ID_KEY]: options.parentID,
    title: options.title,
    frame: ANCHOR_FRAME,
    report: options.onLost,
    signal,
  })
  try {
    options.onHeld(id)
    await executionEnded(api, id, signal)
  } finally {
    await releaseHeldSession(api, id, held, { report: options.onLost, keep: true })
  }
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
    api.wait({ [SESSION_ID_FIELD]: sessionId }, { signal: controller.signal }),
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
 * Interrupt a held session first, so its step ends without failing, then release
 * the hold, which fails the step should the interrupt not have applied, and,
 * unless `keep`, remove the session. Each failure is reported and never stops
 * the later steps.
 */
export async function releaseHeldSession(
  api: SessionApi,
  sessionId: string,
  held: ExecutionHold,
  options: { report: (message: string) => void; keep?: boolean },
): Promise<void> {
  const { report, keep = false } = options
  const interrupt = api.interrupt?.bind(api)
  try {
    if (interrupt) {
      await boundedHostRequest(
        (request) =>
          interrupt({ [SESSION_ID_FIELD]: sessionId, resume: false }, { signal: request }),
        HOST_REQUEST_TIMEOUT_MS,
      )
    }
  } catch (error) {
    report(`held session ${sessionId} could not be interrupted: ${errorMessage(error)}`)
  }
  held.release()
  if (keep) {
    return
  }
  try {
    await boundedHostRequest(
      (request) => api.remove({ [SESSION_ID_FIELD]: sessionId }, { signal: request }),
      HOST_REQUEST_TIMEOUT_MS,
    )
  } catch (error) {
    report(`held session ${sessionId} could not be removed: ${errorMessage(error)}`)
  }
}

/**
 * Create a child of `parentID` (with the parent's model) and hold its single
 * step before any model request: the session shows as executing until it is
 * released, yet never sends a model request. Its prompt starts with `frame`, a
 * frame {@link isAnchorTranscript} recognizes, so a step the host resumes after
 * a restart, with no hold left to claim it, fails instead of reaching a model.
 * A failure once the session exists interrupts, releases and removes it,
 * reporting each cleanup failure to `report`, before the failure is rethrown.
 */
export async function openHeldSession(
  api: OpenCodeSessionApi,
  hold: NonNullable<OpenCodeSessionApi["holdExecution"]>,
  options: {
    [PARENT_ID_KEY]: string
    title: string
    frame: string
    report: (message: string) => void
    signal?: AbortSignal
  },
): Promise<{ id: string; held: ExecutionHold }> {
  const { parentID, title, frame, report, signal } = options
  // The anchor takes the parent's bound checkout and model, so its turn resolves the same model;
  // without a parent model the host default applies, as the OpenCode adapter maps an empty model.
  const parent = await boundedHostRequest(
    (request) => api.get({ [SESSION_ID_FIELD]: parentID }, { signal: request }),
    HOST_REQUEST_TIMEOUT_MS,
    undefined,
    signal,
  )
  if (parent.directory === undefined) {
    throw new Error(`parent session ${parentID} has no bound checkout for its anchor`)
  }
  const spec: SessionSpec = {
    title,
    parentId: parentID,
    directory: parent.directory,
    rules: [],
    model: parent.model ?? "",
  }
  const { id } = await boundedHostRequest(
    (request) => api.create(spec, { signal: request }),
    HOST_REQUEST_TIMEOUT_MS,
    undefined,
    signal,
  )
  const held = hold({ [SESSION_ID_FIELD]: id })
  try {
    await boundedHostRequest(
      (request) =>
        api.prompt({ [SESSION_ID_FIELD]: id, text: `${frame}\n${title}` }, { signal: request }),
      HOST_REQUEST_TIMEOUT_MS,
      undefined,
      signal,
    )
    await boundedHostRequest(
      () => held.engaged,
      ANCHOR_ENGAGE_TIMEOUT_MS,
      "the held session's turn never reached the hold",
      signal,
    )
  } catch (error) {
    await releaseHeldSession(api, id, held, { report })
    throw error
  }
  return { id, held }
}

/** First line of every anchor prompt; it marks an anchor's transcript for the hold hook. */
export const ANCHOR_FRAME =
  "[makina location anchor — keeps this location loaded while a background run works; the host holds this turn before any model request]"

/** First line of every run status session's prompt; it marks a status transcript for the hold hook. */
export const STATUS_FRAME =
  "[makina run status — shows a background run's current work in its title; the host holds this turn before any model request]"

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
  holdExecution?: (input: { [SESSION_ID_FIELD]: string }) => ExecutionHold
}

export interface LocationAnchorOptions {
  /** The invoking session; the anchor inherits its location and model. */
  [PARENT_ID_KEY]: string
  title: string
  /** Told each time an anchor's step is held, so the hold is observable. */
  onHeld: (sessionId: string) => void
  /** Told each time an anchor ends or fails before the run settles. */
  onLost: (message: string) => void
  /** Told once when no anchor can hold the location any more. */
  onFailure: (message: string) => void
}

/** Whether a host transcript starts with an anchor or run status prompt. */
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
      (part.text.startsWith(ANCHOR_FRAME) || part.text.startsWith(STATUS_FRAME)),
  )
}

/**
 * Hold the parent's location with one executing anchor session at a time,
 * replacing an anchor that ends early up to {@link MAX_ANCHOR_STARTS} starts.
 * The returned stop interrupts and releases the current anchor and resolves
 * once it no longer executes; it never rejects. An anchor stays in the session
 * tree as the parent of the role sessions the run started under it.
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
