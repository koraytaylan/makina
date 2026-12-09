/**
 * The mod's answers to the requests its engine server pushes. Delivery is at-least-once: the server
 * pushes a request again to a later attach until the mod has answered it, so the mod records what it
 * has applied and never applies a request twice. Request ids are one server's own, so that record
 * belongs to one server and starts over with the next.
 */

import { doublingBackoffMs } from "../../core/src/backoff.ts"
import { plainCauseText } from "../../core/src/errorMessage.ts"
import { reloadSafeRegistry } from "../../core/src/hostRegistry.ts"
import { REPEAT, repeatSequentially } from "../../core/src/sequential.ts"
import {
  BRIDGE_REPLY_CALL,
  BRIDGE_RETRY_BACKOFF_MS,
  type BridgeJson,
  type HostReplyResult,
  type HostRequest,
} from "./bridgeProtocol.ts"
import { parseHostReplyResult } from "./bridgeReplies.ts"
import { applyRequest, MOD_HANDLER } from "./modDelivery.ts"
import { REFUSED_CAUSES } from "./modFacts.ts"
import { callEngineAt, type EngineAccess, logDebug, logTranscript, sleepFor } from "./modSupport.ts"
import type { ModHookContext } from "./modTypes.js"
import { PANE_TITLE } from "./paneModel.ts"
import { forgetOldestSettled } from "./settledIds.ts"

/**
 * Registry name of the delivery record, so a reloaded mod applies nothing the earlier one applied. A
 * record of an earlier shape stays behind under its own name, so this name changes with the shape.
 */
const DELIVERY_REGISTRY_NAME = "claudeModDeliveries"

/** Attempts at one answer the server did not take, each after a doubling delay, before the attach is given up. */
const REPLY_ATTEMPTS = 5

/** What the mod has applied and what the server has taken its answer to, for one engine server. */
interface DeliveryRecord {
  /** The socket of the server the ids below are of; another server's attach clears them. */
  server: string | undefined
  /** Applied, answer not yet taken: the answer to give again when the request is pushed again. Bounded by MAX_SETTLED_IDS. */
  readonly applied: Map<string, BridgeJson>
  /** Answered ids, bounded by MAX_SETTLED_IDS, so a request pushed again is never applied again. */
  readonly answered: Set<string>
  /** Applies under way, so a request pushed again meanwhile, to a reloaded mod too, waits for its payload. */
  readonly applying: Map<string, Promise<BridgeJson>>
}

/** The delivery record, shared by every attach of this process. */
function deliveryRecord(): DeliveryRecord {
  return reloadSafeRegistry(
    DELIVERY_REGISTRY_NAME,
    (): DeliveryRecord => ({
      server: undefined,
      applied: new Map(),
      answered: new Set(),
      applying: new Map(),
    }),
  )
}

/** Whose requests are delivered: the server they came from, and the session's end. */
interface DeliveryTarget {
  readonly access: EngineAccess
  readonly signal: AbortSignal
}

/** Binds the delivery record to the server at `socket`: another server's ids mean nothing here, so they are cleared. */
function bindDeliveryRecord(socket: string): void {
  const record = deliveryRecord()
  if (record.server !== socket) {
    record.applied.clear()
    record.answered.clear()
    record.applying.clear()
    record.server = socket
  }
}

/** Records one request as answered and forgets its kept answer. */
function settle(record: DeliveryRecord, id: string): void {
  record.applied.delete(id)
  record.answered.add(id)
  forgetOldestSettled(record.answered)
}

/**
 * The payload `request` is answered with: the one kept from its apply, the one of its apply under way,
 * or that of an apply started now. Each id is applied once.
 */
async function appliedPayload(
  $: ModHookContext,
  record: DeliveryRecord,
  request: HostRequest,
  signal: AbortSignal,
): Promise<BridgeJson> {
  const kept = record.applied.get(request.id)
  if (kept !== undefined) {
    return kept
  }
  const applying = record.applying.get(request.id) ?? applyRequest($, request, signal)
  record.applying.set(request.id, applying)
  try {
    const payload = await applying
    record.applied.set(request.id, payload)
    forgetOldestSettled(record.applied)
    return payload
  } finally {
    record.applying.delete(request.id)
  }
}

/** Sends one answer and reads what the server made of it. */
async function answerOnce(
  $: ModHookContext,
  access: EngineAccess,
  id: string,
  payload: BridgeJson,
): Promise<HostReplyResult> {
  return parseHostReplyResult(
    await callEngineAt($, access, { name: BRIDGE_REPLY_CALL, body: { id, payload } }),
  )
}

/**
 * Answers one request, trying again after a doubling delay while the server is busy or does not
 * answer, REPLY_ATTEMPTS times in all.
 * @throws {Error} The last failure, when no attempt reached a server that took or refused the answer.
 */
function answerUntilTaken(
  $: ModHookContext,
  target: DeliveryTarget,
  id: string,
  payload: BridgeJson,
): Promise<HostReplyResult> {
  let attempts = 0
  return repeatSequentially<HostReplyResult>(async () => {
    attempts += 1
    try {
      const result = await answerOnce($, target.access, id, payload)
      if (result.ok || result.reason !== "lane-full" || attempts === REPLY_ATTEMPTS) {
        return result
      }
    } catch (error) {
      if (attempts === REPLY_ATTEMPTS || target.signal.aborted) {
        throw error
      }
    }
    await sleepFor($, doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, attempts), target.signal)
    return REPEAT
  })
}

/**
 * Tells the server that an answer it refused will not come: a small answer in its place, so the
 * engine does not wait for one. The refusal is written on the transcript once.
 */
async function answerRefused(
  $: ModHookContext,
  target: DeliveryTarget,
  id: string,
  refused: Exclude<HostReplyResult, { ok: true }>,
): Promise<void> {
  const reason = REFUSED_CAUSES[refused.reason]
  logTranscript($, `a reply to ${PANE_TITLE} was not accepted: ${reason}`)
  try {
    await answerOnce($, target.access, id, {
      handledBy: MOD_HANDLER,
      outcome: "reply-refused",
      reason,
    })
  } catch (error) {
    logDebug($, `the engine was not told of a refused reply: ${plainCauseText(error)}`)
  }
}

/**
 * Delivers one pushed request: applies it unless it was applied before or is being applied, and
 * answers it. An answer
 * the server did not take stays kept, so the request pushed again is answered and not applied again.
 * A request the engine no longer waits on, or whose answer it refused for good, is done with; a
 * closed queue is left for the stream's end to report.
 * @throws {Error} When no attempt at the answer reached the server.
 */
async function deliver(
  $: ModHookContext,
  target: DeliveryTarget,
  request: HostRequest,
): Promise<void> {
  const record = deliveryRecord()
  if (record.answered.has(request.id)) {
    return
  }
  const payload = await appliedPayload($, record, request, target.signal)
  const reply = await answerUntilTaken($, target, request.id, payload)
  if (reply.ok || reply.reason === "unknown-id") {
    settle(record, request.id)
  } else if (reply.reason !== "closed") {
    await answerRefused($, target, request.id, reply)
    settle(record, request.id)
  }
}

export type { DeliveryTarget }
export { bindDeliveryRecord, DELIVERY_REGISTRY_NAME, deliver, REPLY_ATTEMPTS }
