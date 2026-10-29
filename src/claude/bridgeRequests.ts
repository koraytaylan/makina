/**
 * Payload kinds of the host requests the main-session producer queues for the mod, and their pure
 * guard. The engine's producer and the mod both import it, so it imports only the pure wire module.
 */

import { isPlainJsonObject } from "../record.ts"
import { type BridgeJson, isBridgeJson } from "./bridgeProtocol.ts"

/** Fields of a ui.refresh payload: its kind alone. */
const KIND_ONLY_FIELDS = 1
/** Fields of a text payload: its kind and its text. */
const KIND_AND_TEXT_FIELDS = 2

/** A final report the mod submits as a prompt; the producer that queued it has already framed the text. */
interface ReportRequestPayload {
  readonly kind: "report"
  readonly text: string
}

/** A command notice the mod shows on the transcript and as a toast; it starts no model turn. */
interface NoticeRequestPayload {
  readonly kind: "notice"
  readonly text: string
}

/** A progress milestone the mod shows on the transcript; it starts no model turn. */
interface ActivityRequestPayload {
  readonly kind: "activity"
  readonly text: string
}

/** A request to redraw the host's status surfaces; the producer coalesces it while one is unacked. */
interface UiRefreshRequestPayload {
  readonly kind: "ui.refresh"
}

/** Payload of one queued host request, discriminated by its kind. */
type HostRequestPayload =
  | ReportRequestPayload
  | NoticeRequestPayload
  | ActivityRequestPayload
  | UiRefreshRequestPayload

/** Kind of a queued host request, the discriminant of its payload. */
type HostRequestKind = HostRequestPayload["kind"]

/**
 * Whether a value is a host request payload: one of the four kinds with exactly its own fields, and
 * JSON that crosses the bridge. The mod checks each delivered payload with it before acting on the kind.
 */
function isHostRequestPayload(value: unknown): value is HostRequestPayload & BridgeJson {
  if (!(isPlainJsonObject(value) && isBridgeJson(value))) {
    return false
  }
  const fieldCount = Object.keys(value).length
  if (value.kind === "ui.refresh") {
    return fieldCount === KIND_ONLY_FIELDS
  }
  const textKind = value.kind === "report" || value.kind === "notice" || value.kind === "activity"
  return textKind && fieldCount === KIND_AND_TEXT_FIELDS && typeof value.text === "string"
}

export type {
  ActivityRequestPayload,
  HostRequestKind,
  HostRequestPayload,
  NoticeRequestPayload,
  ReportRequestPayload,
  UiRefreshRequestPayload,
}
export { isHostRequestPayload }
