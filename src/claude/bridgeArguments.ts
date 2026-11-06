/**
 * Parsers of the untrusted host_poll and host_reply arguments the MCP engine receives. Each one
 * returns a refusal instead of throwing, so an invalid call is answered, never trusted. They are the
 * only validation of these fields: the queue takes the typed values they return. The credential is
 * checked by the lifecycle before any parser runs.
 */

import { PRODUCT_NAME } from "../commandText.ts"
import { asRefusal } from "../errorMessage.ts"
import { hasExactKeys, isPlainJsonObject } from "../record.ts"
import {
  isBoundedNonEmptyString,
  isBridgeJson,
  isQueueId,
  isValidPollWaitMs,
  isWithinPayloadBound,
} from "./bridgeGuards.ts"
import {
  type BridgeRefusalReason,
  bridgeRefusal,
  type CommandRequest,
  type HostRoleEventResult,
  MAX_COMMAND_ARGS_LENGTH,
  MAX_LOOP_ID_LENGTH,
  type PollRequest,
  type ReplyRequest,
} from "./bridgeProtocol.ts"
import { commandLabel } from "./commandCatalog.ts"
import { isCommandName, MAX_COMMAND_NAME_LENGTH } from "./commandRegistry.ts"
import { isRoleWireEvent, type RoleWireEvent } from "./roleWireEvents.ts"

/** A host_command the parser refused: its reason, and the refusal text that names the command and says nothing ran. */
interface CommandRejection {
  readonly refusal: BridgeRefusalReason
  readonly message: string
}

/**
 * The rejection of a host_command: the command is named only when its name has the registry's shape,
 * so a malformed name never reaches the person's toast or transcript.
 */
function commandRejection(
  name: unknown,
  refusal: BridgeRefusalReason,
  detail: string,
): CommandRejection {
  let subject = `${PRODUCT_NAME} command`
  if (isCommandName(name)) {
    subject = commandLabel(name)
  }
  return { refusal, message: asRefusal(`${subject} ${detail}; nothing ran`) }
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

/** Parses untrusted host_role_event arguments; returns the refusal instead of throwing. */
function parseHostRoleEventArguments(
  input: unknown,
): RoleWireEvent | Extract<HostRoleEventResult, { readonly ok: false }> {
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["event", "token"]))) {
    return bridgeRefusal("invalid-arguments", asRefusal("role event arguments are invalid"))
  }
  const { event } = input
  if (!(isBridgeJson(event) && isRoleWireEvent(event))) {
    return bridgeRefusal("invalid-arguments", asRefusal("role event is not a known event"))
  }
  if (!isWithinPayloadBound(event)) {
    return bridgeRefusal("payload-too-large", asRefusal("role event is too large for the bridge"))
  }
  return event
}

/**
 * Parses untrusted host_command arguments; returns a rejection instead of throwing. The name is only
 * shape-checked here: the router refuses a name outside the command table as unknown-command.
 */
function parseHostCommandArguments(input: unknown): CommandRequest | CommandRejection {
  let record: Record<string, unknown> = {}
  if (isPlainJsonObject(input)) {
    record = input
  }
  const { name, args } = record
  // The length bound is judged before the shape checks, so an over-long text is named as such whatever else is wrong.
  if (typeof args === "string" && args.length > MAX_COMMAND_ARGS_LENGTH) {
    return commandRejection(
      name,
      "invalid-arguments",
      `arguments are longer than ${MAX_COMMAND_ARGS_LENGTH} characters`,
    )
  }
  if (!(isPlainJsonObject(input) && hasExactKeys(input, ["name", "args", "token"]))) {
    return commandRejection(name, "invalid-arguments", "arguments are invalid")
  }
  if (!isBoundedNonEmptyString(name, MAX_COMMAND_NAME_LENGTH)) {
    return commandRejection(name, "invalid-arguments", "arguments are invalid")
  }
  if (typeof args !== "string") {
    return commandRejection(name, "invalid-arguments", "arguments are invalid")
  }
  return { name, args }
}

export {
  parseHostCommandArguments,
  parseHostPollArguments,
  parseHostReplyArguments,
  parseHostRoleEventArguments,
}
