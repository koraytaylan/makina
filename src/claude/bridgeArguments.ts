/**
 * Parsers of the untrusted host_poll and host_reply arguments the MCP engine receives. Each one
 * returns a refusal instead of throwing, so an invalid call is answered, never trusted. They are the
 * only validation of these fields: the queue takes the typed values they return. The credential is
 * checked by the lifecycle before any parser runs.
 */

import { isPlainJsonObject } from "../record.ts"
import {
  type BridgeRefusalReason,
  type HostPollArguments,
  type HostReplyArguments,
  isBoundedNonEmptyString,
  isBridgeJson,
  isQueueId,
  isValidPollWaitMs,
  isWithinPayloadBound,
  MAX_LOOP_ID_LENGTH,
} from "./bridgeProtocol.ts"

/** The poll fields the queue takes, once the credential has been checked. */
type PollRequest = Omit<HostPollArguments, "token">
/** The reply fields the queue takes, once the credential has been checked. */
type ReplyRequest = Omit<HostReplyArguments, "token">

/** Whether an object's own keys are exactly the expected set. */
function hasExactKeys(input: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(input).length === keys.length && keys.every((key) => Object.hasOwn(input, key))
}

/** Parses untrusted host_poll arguments; returns a refusal instead of throwing. */
function parseHostPollArguments(
  input: unknown,
): PollRequest | { readonly refusal: BridgeRefusalReason } {
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["waitMs", "loopId", "token"]))) {
    return { refusal: "invalid-arguments" }
  }
  const { waitMs, loopId } = input
  if (!isValidPollWaitMs(waitMs)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBoundedNonEmptyString(loopId, MAX_LOOP_ID_LENGTH)) {
    return { refusal: "invalid-arguments" }
  }
  return { waitMs, loopId }
}

/** Parses untrusted host_reply arguments; returns a refusal instead of throwing. */
function parseHostReplyArguments(
  input: unknown,
): ReplyRequest | { readonly refusal: BridgeRefusalReason } {
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["id", "payload", "token"]))) {
    return { refusal: "invalid-arguments" }
  }
  const { id, payload } = input
  if (!isQueueId(id)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBridgeJson(payload)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isWithinPayloadBound(payload)) {
    return { refusal: "payload-too-large" }
  }
  return { id, payload }
}

export type { PollRequest, ReplyRequest }
export { parseHostPollArguments, parseHostReplyArguments }
