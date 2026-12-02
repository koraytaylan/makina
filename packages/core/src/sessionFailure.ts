/** Classification and rendering of host session failures: session loss, failed turns and permanent provider errors. */

import { errorMessage } from "./errorMessage.ts"
import { SessionContentFilterError } from "./sessionContentFilterError.ts"
import { SessionLostError } from "./sessionLostError.ts"
import { SessionQuotaError } from "./sessionQuotaError.ts"
import { SessionRejectedError } from "./sessionRejectedError.ts"
import { SessionTransportError } from "./sessionTransportError.ts"
import { SessionTurnError } from "./sessionTurnError.ts"

/** The host error type of a provider connection failure. */
const PROVIDER_TRANSPORT_ERROR_TYPE = "provider.transport"

/** The host error type of a response the provider's content filter blocked. */
const PROVIDER_CONTENT_FILTER_ERROR_TYPE = "provider.content-filter"

/** The failed-turn error a host diagnostic is: a transport failure, a content-filter block, a permanent rejection or any other failed turn. */
function failedTurnError(error: unknown): SessionTurnError {
  const message = formatTurnError(error)
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { type?: unknown }).type === PROVIDER_TRANSPORT_ERROR_TYPE
  ) {
    return new SessionTransportError(message)
  }
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { type?: unknown }).type === PROVIDER_CONTENT_FILTER_ERROR_TYPE
  ) {
    return new SessionContentFilterError(message)
  }
  if (permanentProviderError(error)) {
    return providerRejection(error, message)
  }
  return new SessionTurnError(message)
}

/** The host error type of a refusal for want of credit. */
const PROVIDER_QUOTA_ERROR_TYPE = "provider.quota"
/** HTTP Payment Required: how a provider refuses a request its credit cannot cover. */
const HTTP_PAYMENT_REQUIRED = 402

/**
 * The permanent rejection a provider's refusal is: a refusal for want of credit is a
 * {@link SessionQuotaError}, which a fresh session may still get past once other requests settle.
 */
function providerRejection(
  error: unknown,
  message: string,
  options?: ErrorOptions,
): SessionRejectedError {
  const value = error as { type?: unknown; status?: unknown }
  if (value.type === PROVIDER_QUOTA_ERROR_TYPE || value.status === HTTP_PAYMENT_REQUIRED) {
    return new SessionQuotaError(message, options)
  }
  return new SessionRejectedError(message, options)
}

/**
 * Host diagnostic shapes that mean the session itself is gone, never a generic 404.
 * The `cause` chain is walked iteratively with a visited set, so a cyclic chain
 * terminates instead of replacing the real diagnostic with a stack overflow.
 */
function isSessionLostError(value: unknown): boolean {
  const visited = new Set<object>()
  let node = value
  while (node && typeof node === "object" && !visited.has(node)) {
    if (node instanceof SessionLostError) {
      return true
    }
    visited.add(node)
    const record = node as Record<string, unknown>
    for (const key of LOST_SESSION_FIELDS) {
      const field = record[key]
      if (typeof field === "string" && lostSessionField(key, field)) {
        return true
      }
    }
    node = record.cause
  }
  return false
}

const LOST_SESSION_FIELDS = ["name", "_tag", "type", "code", "message"] as const

/** The structured `code` a host or engine sets on an error that proves its session absent. */
const SESSION_NOT_FOUND_CODE = "session.not-found"

/**
 * Whether one diagnostic field names session loss. Structured tag fields must
 * equal a known tag exactly; the free-text `message` matches only a sentence
 * that starts with the tag or describes the session itself, so a provider or
 * tool failure that merely embeds a tag mid-text stays a terminal turn failure.
 */
function lostSessionField(key: (typeof LOST_SESSION_FIELDS)[number], field: string): boolean {
  if (key !== "message") {
    return (
      field === SESSION_NOT_FOUND_CODE ||
      field === "session.not_found" ||
      LOST_SESSION_TAG_PATTERN.test(field)
    )
  }
  return (
    LOST_SESSION_MESSAGE_TAG_PATTERN.test(field) ||
    LOST_SESSION_MESSAGE_PATTERN.test(field) ||
    LOST_SESSION_STATE_PATTERN.test(field)
  )
}

/**
 * A host failure that names session loss as a SessionLostError carrying it as
 * `cause`; an existing SessionLostError and every other failure are returned unchanged.
 */
function asSessionLost(error: unknown, message: string): unknown {
  if (error instanceof SessionLostError || !isSessionLostError(error)) {
    return error
  }
  return new SessionLostError(message, { cause: error })
}

/** A deleted session will never answer; retrying it would only burn the transport budget. */
function throwIfSessionLost(error: unknown): void {
  if (isSessionLostError(error)) {
    throw asSessionLost(error, "a role session no longer exists")
  }
}

const LOST_SESSION_TAG_PATTERN = /^Session\.?NotFound(?:Error)?$/u
// A message may lead with the host tag ("Session.NotFoundError: ses_1"), but a
// tag embedded later in the text belongs to some other failure.
const LOST_SESSION_MESSAGE_TAG_PATTERN = /^Session\.?NotFound(?:Error)?\b/u
// Free-text fallbacks are anchored to a sentence about the session itself
// ("Session not found", "session ses_1 was deleted"), so a provider or tool
// failure that merely mentions a session ("session.failed: Model not found")
// stays a terminal turn failure instead of triggering fresh-session recovery.
const LOST_SESSION_MESSAGE_PATTERN = /^session(?: [\w-]+)? (?:was )?not found\b/iu
const LOST_SESSION_STATE_PATTERN =
  /^session(?: [\w-]+)? (?:does not exist|no longer exists|was deleted|has been deleted)\b/iu
/** Lowest HTTP status in the client-error (4xx) class. */
const HTTP_CLIENT_ERROR_MIN = 400
/** Lowest HTTP status in the server-error (5xx) class. */
const HTTP_SERVER_ERROR_MIN = 500
/** HTTP Request Timeout: a transient 4xx status that warrants a retry. */
const HTTP_REQUEST_TIMEOUT = 408
/** HTTP Too Many Requests: a transient 4xx status that warrants a retry. */
const HTTP_TOO_MANY_REQUESTS = 429

/**
 * Render a thrown host value without losing its diagnostic: strings pass
 * through, `Error`s render as their message like every other host report, and
 * plain tagged host/provider objects are formatted from their type, status and
 * message (never their response body) instead of collapsing to `[object Object]`.
 */
function describeHostError(error: unknown): string {
  if (typeof error === "string" || error instanceof Error) {
    return errorMessage(error)
  }
  return formatTurnError(error)
}

function permanentProviderError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false
  }
  const value = error as { type?: unknown; status?: unknown }
  if (value.type === "provider.invalid-request") {
    return true
  }
  return (
    typeof value.status === "number" &&
    value.status >= HTTP_CLIENT_ERROR_MIN &&
    value.status < HTTP_SERVER_ERROR_MIN &&
    value.status !== HTTP_REQUEST_TIMEOUT &&
    value.status !== HTTP_TOO_MANY_REQUESTS
  )
}

/** The type rendered for a host failure that names none. */
const DEFAULT_TURN_ERROR_TYPE = "session.failed"

/** The message rendered for a host failure that carries no diagnostic text. */
const MISSING_TURN_DIAGNOSTIC = "host supplied no diagnostic"

/**
 * Render a host failure as `<type>[ (HTTP n)]: <message>`. A missing, string or
 * diagnostic-free object error uses the same shape and fallbacks, so one host
 * condition never surfaces in two spellings.
 */
function formatTurnError(error: unknown): string {
  if (!error || typeof error !== "object") {
    let choice: string
    if (typeof error === "string" && error) {
      choice = error
    } else {
      choice = MISSING_TURN_DIAGNOSTIC
    }
    return `${DEFAULT_TURN_ERROR_TYPE}: ${choice}`
  }
  const value = error as { type?: unknown; message?: unknown; status?: unknown }
  let type: string
  if (typeof value.type === "string") {
    ;({ type } = value)
  } else {
    type = DEFAULT_TURN_ERROR_TYPE
  }
  let status: string
  if (typeof value.status === "number") {
    status = ` (HTTP ${value.status})`
  } else {
    status = ""
  }
  let message: string
  if (typeof value.message === "string") {
    ;({ message } = value)
  } else {
    message = MISSING_TURN_DIAGNOSTIC
  }
  // Deliberately exclude response bodies, which may contain credentials or unrelated request data.
  return `${type}${status}: ${message}`
}

export {
  asSessionLost,
  describeHostError,
  failedTurnError,
  formatTurnError,
  isSessionLostError,
  PROVIDER_TRANSPORT_ERROR_TYPE,
  permanentProviderError,
  providerRejection,
  SESSION_NOT_FOUND_CODE,
  throwIfSessionLost,
}
