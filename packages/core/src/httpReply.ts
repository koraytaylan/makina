/** Reading a service's reply within its bounds: the body under a byte cap, its message and its wait. */
import { Buffer } from "node:buffer"
import { printableExcerpt } from "./excerpt.ts"
import {
  CONTENT_LENGTH_HEADER,
  PRIVATE_TOKEN_HEADER,
  RATELIMIT_REMAINING_HEADER,
  RATELIMIT_RESET_HEADER,
  RETRY_AFTER_HEADER,
  X_RATELIMIT_REMAINING_HEADER,
  X_RATELIMIT_RESET_HEADER,
} from "./externalKeys.ts"
import type { ServiceRequest } from "./httpClient.ts"
import { ignoreRejection } from "./noop.ts"
import { isPlainRecord } from "./record.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/** Bound on the service's own message quoted in a failure. */
const MAX_SERVICE_MESSAGE_CHARACTERS = 300

/** Milliseconds in one second, for the services' second-valued headers. */
const MS_PER_SECOND = 1000

/**
 * The shortest secret value removed from a quoted service message. A shorter header or query value is
 * an ordinary word (`asc`, `100`) and stays; a shorter credential cannot be removed without removing
 * every such word too, so it withholds the service's message instead.
 */
const MIN_SCRUBBED_LENGTH = 4

/** The values a quoted service message must never hold. */
interface QuotedSecrets {
  /** Values removed when at least MIN_SCRUBBED_LENGTH long: header values, the query and its values. */
  readonly values: readonly string[]
  /** The credentials a request carries, each removed, or the message withheld when one is too short. */
  readonly credentials: readonly string[]
}

/** An `Authorization` value of the two schemes the services are sent: its scheme and its credential. */
const AUTHORIZATION_CREDENTIAL = /^(?<scheme>Bearer|Basic) +(?<credential>\S+)$/iu

/** A header value that is a whole number of seconds, or of epoch seconds. */
const WHOLE_SECONDS = /^\d+$/u

/** The reply's body: its bytes, or "oversize" once it passed the byte cap and was cancelled. */
type BoundedBody = Uint8Array | "oversize"

/**
 * The reply's body read while it streams, stopping and cancelling the stream as soon as it passes
 * `maxBytes`; a `Content-Length` already over the cap is refused before any byte is read.
 */
function readBoundedBody(response: Response, maxBytes: number): Promise<BoundedBody> {
  const { body } = response
  if (body === null) {
    return Promise.resolve(new Uint8Array())
  }
  const declared = response.headers.get(CONTENT_LENGTH_HEADER)?.trim()
  if (declared !== undefined && WHOLE_SECONDS.test(declared) && Number(declared) > maxBytes) {
    ignoreRejection(body.cancel())
    return Promise.resolve("oversize")
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  return repeatSequentially(async (): Promise<BoundedBody | typeof REPEAT> => {
    const { done, value } = await reader.read()
    if (done) {
      return Buffer.concat(chunks, total)
    }
    total += value.byteLength
    if (total > maxBytes) {
      ignoreRejection(reader.cancel())
      return "oversize"
    }
    chunks.push(value)
    return REPEAT
  })
}

/** The marker parsedBody returns for a body that is not UTF-8 JSON. */
const MALFORMED: unique symbol = Symbol("malformed")

/** What a 2xx body holds: its parsed JSON, `undefined` when empty, or MALFORMED. */
function parsedBody(bytes: Uint8Array): unknown {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return MALFORMED
  }
  if (text.trim() === "") {
    return undefined
  }
  try {
    return JSON.parse(text)
  } catch {
    return MALFORMED
  }
}

function firstString(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value
  }
  if (Array.isArray(value)) {
    return value.find((entry): entry is string => typeof entry === "string")
  }
  return undefined
}

/** The first string among a record's values: Jira's `errors` names each refused field with its reason. */
function firstFieldMessage(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return undefined
  }
  return firstString(Object.values(value))
}

/**
 * Every value a failure must never quote: each header's value, the query and each of its values, and the
 * credential a header carries. That is the value of GitLab's `PRIVATE-TOKEN`, the token after `Bearer `,
 * and of a `Basic` pair its encoded form and, decoded, the password; its user name too when it is not an
 * e-mail address, since a token may be sent in its place, while an e-mail address names an account and an
 * empty name is nothing.
 */
function quotedSecrets(request: ServiceRequest): QuotedSecrets {
  const url = new URL(request.url)
  const headers = Object.entries(request.headers)
  const values = [
    ...headers.map(([, value]) => value),
    url.search.slice(1),
    ...url.searchParams.values(),
  ]
  const credentials: string[] = []
  for (const [name, header] of headers) {
    const { scheme, credential = "" } = AUTHORIZATION_CREDENTIAL.exec(header)?.groups ?? {}
    if (name.toLowerCase() === PRIVATE_TOKEN_HEADER) {
      credentials.push(header)
    } else if (scheme?.toLowerCase() === "bearer") {
      credentials.push(credential)
    } else if (scheme !== undefined) {
      values.push(credential)
      const pair = Buffer.from(credential, "base64").toString("utf8")
      const separator = pair.indexOf(":")
      const user = pair.slice(0, Math.max(separator, 0))
      credentials.push(pair.slice(separator + 1))
      if (!user.includes("@")) {
        values.push(user)
      }
    }
  }
  return { values, credentials }
}

/** Every secret of `secrets` long enough to be one, removed from `text` by splitting on it. */
function scrubbed(text: string, secrets: QuotedSecrets): string {
  return [...secrets.credentials, ...secrets.values]
    .filter((value) => value.length >= MIN_SCRUBBED_LENGTH)
    .sort((left, right) => right.length - left.length)
    .reduce((kept, value) => kept.split(value).join("[redacted]"), text)
}

/**
 * The service's own message in a failed reply's body, printable and bounded: a top-level string
 * `message` (GitHub, GitLab), or the first string of a top-level `errorMessages` (Jira), `error`, or
 * the values of `errors` (Jira, when it refuses a field and leaves `errorMessages` empty).
 * Every secret is removed first, so a service that echoes a token or query does not leak it; no message
 * is quoted when a credential is too short to remove.
 */
function serviceMessage(body: BoundedBody, secrets: QuotedSecrets): string | undefined {
  if (
    body === "oversize" ||
    secrets.credentials.some((credential) => credential.length < MIN_SCRUBBED_LENGTH)
  ) {
    return undefined
  }
  const parsed = parsedBody(body)
  if (!isPlainRecord(parsed)) {
    return undefined
  }
  const message =
    firstString(parsed.message) ??
    firstString(parsed.errorMessages) ??
    firstString(parsed.error) ??
    firstFieldMessage(parsed.errors)
  if (message === undefined || message.trim() === "") {
    return undefined
  }
  return printableExcerpt(scrubbed(message.trim(), secrets), MAX_SERVICE_MESSAGE_CHARACTERS)
}

/**
 * The wait, in milliseconds, the service asked for: `Retry-After` (in seconds or as an HTTP-date),
 * else when GitHub's `x-ratelimit-remaining` or GitLab's `ratelimit-remaining` is 0, the time left
 * until the matching `*-reset` header (UTC epoch seconds).
 */
function serviceWaitMs(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get(RETRY_AFTER_HEADER)?.trim()
  if (retryAfter !== undefined) {
    if (WHOLE_SECONDS.test(retryAfter)) {
      return Number(retryAfter) * MS_PER_SECOND
    }
    const parsedDate = Date.parse(retryAfter)
    if (!Number.isNaN(parsedDate)) {
      return Math.max(0, parsedDate - now)
    }
  }
  const reset =
    resetTimestamp(headers, X_RATELIMIT_REMAINING_HEADER, X_RATELIMIT_RESET_HEADER) ??
    resetTimestamp(headers, RATELIMIT_REMAINING_HEADER, RATELIMIT_RESET_HEADER)
  if (reset !== undefined) {
    return Math.max(0, reset - now)
  }
  return undefined
}

function resetTimestamp(
  headers: Headers,
  remainingHeader: string,
  resetHeader: string,
): number | undefined {
  if (headers.get(remainingHeader)?.trim() !== "0") {
    return undefined
  }
  const reset = headers.get(resetHeader)?.trim()
  if (reset !== undefined && WHOLE_SECONDS.test(reset)) {
    return Number(reset) * MS_PER_SECOND
  }
  return undefined
}

/** Whether GitHub or GitLab says its primary rate limit is spent (`*-ratelimit-remaining: 0`). */
function primaryLimitSpent(headers: Headers): boolean {
  return (
    headers.get(X_RATELIMIT_REMAINING_HEADER)?.trim() === "0" ||
    headers.get(RATELIMIT_REMAINING_HEADER)?.trim() === "0"
  )
}

export type { BoundedBody }
export {
  MALFORMED,
  MS_PER_SECOND,
  parsedBody,
  primaryLimitSpent,
  quotedSecrets,
  readBoundedBody,
  serviceMessage,
  serviceWaitMs,
}
