/** Reading a service's reply within its bounds: the body under a byte cap, its message and its wait. */
import { Buffer } from "node:buffer"
import { printableExcerpt } from "./excerpt.ts"
import {
  CONTENT_LENGTH_HEADER,
  RETRY_AFTER_HEADER,
  X_RATELIMIT_REMAINING_HEADER,
  X_RATELIMIT_RESET_HEADER,
} from "./externalKeys.ts"
import { ignoreRejection } from "./noop.ts"
import { isPlainRecord } from "./record.ts"
import { REPEAT, repeatSequentially } from "./sequential.ts"

/** Bound on the service's own message quoted in a failure. */
const MAX_SERVICE_MESSAGE_CHARACTERS = 300

/** Milliseconds in one second, for the services' second-valued headers. */
const MS_PER_SECOND = 1000

/** The shortest header or query value scrubbed from a quoted service message; shorter ones are ordinary words. */
const MIN_SCRUBBED_LENGTH = 4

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

/** Every value of `values` long enough to be a secret, removed from `text` by splitting on it. */
function scrubbed(text: string, values: readonly string[]): string {
  return values
    .filter((value) => value.length >= MIN_SCRUBBED_LENGTH)
    .reduce((kept, value) => kept.split(value).join("[redacted]"), text)
}

/**
 * The service's own message in a failed reply's body, printable and bounded: a top-level string
 * `message` (GitHub, GitLab), or the first string of a top-level `errorMessages` (Jira), `error`, or
 * the values of `errors` (Jira, when it refuses a field and leaves `errorMessages` empty).
 * Every value in `secrets` is removed first, so a service that echoes a token or query does not leak it.
 */
function serviceMessage(body: BoundedBody, secrets: readonly string[]): string | undefined {
  if (body === "oversize") {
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
 * The wait, in milliseconds, the service asked for: `Retry-After` in seconds, or else, when GitHub's
 * `x-ratelimit-remaining` is 0, the time left until its `x-ratelimit-reset` (UTC epoch seconds).
 */
function serviceWaitMs(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get(RETRY_AFTER_HEADER)?.trim()
  if (retryAfter !== undefined && WHOLE_SECONDS.test(retryAfter)) {
    return Number(retryAfter) * MS_PER_SECOND
  }
  const reset = headers.get(X_RATELIMIT_RESET_HEADER)?.trim()
  if (primaryLimitSpent(headers) && reset !== undefined && WHOLE_SECONDS.test(reset)) {
    return Math.max(0, Number(reset) * MS_PER_SECOND - now)
  }
  return undefined
}

/** Whether GitHub says its primary rate limit is spent (`x-ratelimit-remaining: 0`). */
function primaryLimitSpent(headers: Headers): boolean {
  return headers.get(X_RATELIMIT_REMAINING_HEADER)?.trim() === "0"
}

export type { BoundedBody }
export {
  MALFORMED,
  MAX_SERVICE_MESSAGE_CHARACTERS,
  MS_PER_SECOND,
  parsedBody,
  primaryLimitSpent,
  readBoundedBody,
  serviceMessage,
  serviceWaitMs,
}
