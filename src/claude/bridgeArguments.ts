/**
 * Parsers of the untrusted host_poll and host_reply arguments the MCP engine receives. Each one
 * returns a refusal instead of throwing, so an invalid call is answered, never trusted.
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
  MAX_BRIDGE_TOKEN_LENGTH,
  MAX_LOOP_ID_LENGTH,
} from "./bridgeProtocol.ts"

/** Whether an object's own keys are exactly the expected set. */
function hasExactKeys(input: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(input).length === keys.length && keys.every((key) => Object.hasOwn(input, key))
}

/** Parses untrusted host_poll arguments; returns a refusal instead of throwing. */
function parseHostPollArguments(
  input: unknown,
): HostPollArguments | { readonly refusal: BridgeRefusalReason } {
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["waitMs", "loopId", "token"]))) {
    return { refusal: "invalid-arguments" }
  }
  const { waitMs, loopId, token } = input
  if (!isValidPollWaitMs(waitMs)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBoundedNonEmptyString(loopId, MAX_LOOP_ID_LENGTH)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBoundedNonEmptyString(token, MAX_BRIDGE_TOKEN_LENGTH)) {
    return { refusal: "unauthorized" }
  }
  return { waitMs, loopId, token }
}

/** Parses untrusted host_reply arguments; returns a refusal instead of throwing. */
function parseHostReplyArguments(
  input: unknown,
): HostReplyArguments | { readonly refusal: BridgeRefusalReason } {
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["id", "payload", "token"]))) {
    return { refusal: "invalid-arguments" }
  }
  const { id, payload, token } = input
  if (!isQueueId(id)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBridgeJson(payload)) {
    return { refusal: "invalid-arguments" }
  }
  if (!isBoundedNonEmptyString(token, MAX_BRIDGE_TOKEN_LENGTH)) {
    return { refusal: "unauthorized" }
  }
  return { id, payload, token }
}

export { parseHostPollArguments, parseHostReplyArguments }
