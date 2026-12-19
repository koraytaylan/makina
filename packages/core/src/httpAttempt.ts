/** One attempt of a service request: the fetch under its deadline and the judgement of its response. */
import { CONTENT_TYPE_HEADER } from "./externalKeys.ts"
import type { HttpLimits, HttpMethod, ServiceReply, ServiceRequest } from "./httpClient.ts"
import {
  type BoundedBody,
  MALFORMED,
  MS_PER_SECOND,
  parsedBody,
  primaryLimitSpent,
  quotedSecrets,
  readBoundedBody,
  serviceMessage,
  serviceWaitMs,
} from "./httpReply.ts"
import { HttpRequestError } from "./httpRequestError.ts"
import { journalEvent } from "./journal.ts"
import { ignoreRejection } from "./noop.ts"

/** First status of the success range. */
const FIRST_SUCCESS_STATUS = 200
/** First status of the redirect range, which also ends the success range. */
const FIRST_REDIRECT_STATUS = 300
/** Not modified: a conditional GET confirmed the cached resource is unchanged. */
const NOT_MODIFIED_STATUS = 304
/** Case-insensitive header name for conditional ETag validation. */
const IF_NONE_MATCH_HEADER = "if-none-match"
/** First status past the redirect range. */
const FIRST_CLIENT_ERROR_STATUS = 400
/** Forbidden: GitHub's answer when its primary rate limit is spent, among others. */
const FORBIDDEN_STATUS = 403
/** Not found: a lookup's answer for what the service does not know, which an adapter may read as absence. */
const NOT_FOUND_STATUS = 404
/** Too many requests: the service refused the request without acting on it. */
const TOO_MANY_REQUESTS_STATUS = 429
/** Bad gateway: a proxy lost the service's answer, and the service may have acted. */
const BAD_GATEWAY_STATUS = 502
/** Service unavailable: the service refused the request without acting on it. */
const SERVICE_UNAVAILABLE_STATUS = 503
/** Gateway timeout: a proxy gave up waiting on a service that may have acted. */
const GATEWAY_TIMEOUT_STATUS = 504

/** Statuses retried for an idempotent request. */
const RETRIED_STATUSES: ReadonlySet<number> = new Set([
  TOO_MANY_REQUESTS_STATUS,
  BAD_GATEWAY_STATUS,
  SERVICE_UNAVAILABLE_STATUS,
  GATEWAY_TIMEOUT_STATUS,
])

/** Statuses that prove the service did not act, so even a non-idempotent request is retried. */
const UNACTED_STATUSES: ReadonlySet<number> = new Set([
  TOO_MANY_REQUESTS_STATUS,
  SERVICE_UNAVAILABLE_STATUS,
])

/**
 * Methods whose repetition has the effect of one request (RFC 9110, section 9.2.2). `POST` and `PATCH`
 * are not: a retry after a timeout, a broken connection or a 502 or 504 may reach a service that already
 * acted, and open a second pull request or post a comment twice. So they are retried only when the
 * failure proves the service never acted: a refused connection, a 429 or 503, or GitHub's rate-limit 403.
 */
const IDEMPOTENT_METHODS: ReadonlySet<HttpMethod> = new Set(["GET", "PUT", "DELETE"])

/** The transport error codes of a connection the service never accepted. */
const REFUSED_CONNECTION_CODES: ReadonlySet<string> = new Set(["ECONNREFUSED", "ConnectionRefused"])

/**
 * The transport error codes of a server certificate that no authority this process trusts has signed:
 * a self-signed certificate, or one signed by an authority of the server's owner, as a service a
 * company hosts itself often has. By default the runtime trusts the authorities it ships with and
 * does not read the operating system's, so such a server fails here even where a browser reaches it.
 */
const UNTRUSTED_ISSUER_CODES: ReadonlySet<string> = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_UNTRUSTED",
])

/** The variable that names a file of further certificate authorities, read when the host starts. */
const EXTRA_AUTHORITIES_VARIABLE = "NODE_EXTRA_CA_CERTS"

/** A transport error code short and plain enough to name in a failure. */
const PRINTABLE_ERROR_CODE = /^[A-Za-z_]{1,40}$/u

/** The media type of a JSON request body. */
const JSON_MEDIA_TYPE = "application/json"

/** One failed attempt: its error, whether it may be retried and the wait the service asked for. */
interface AttemptFailure {
  readonly error: HttpRequestError
  readonly retryable: boolean
  readonly waitMs: number | undefined
}

/** What one request is, for its failures: the service, the method and the URL's path only. */
interface RequestLabel {
  readonly service: string
  readonly method: HttpMethod
  readonly path: string
  readonly idempotent: boolean
}

function requestLabel(request: ServiceRequest, url: URL): RequestLabel {
  return {
    service: request.service,
    method: request.method,
    path: url.pathname,
    idempotent: request.idempotent ?? IDEMPOTENT_METHODS.has(request.method),
  }
}

/** The request as a failure names it: its method and its URL's path. */
function namedRequest(label: RequestLabel): string {
  return `${label.method} ${label.path}`
}

function failure(
  label: RequestLabel,
  kind: HttpRequestError["kind"],
  message: string,
  retryable = false,
): AttemptFailure {
  return { error: new HttpRequestError(label.service, kind, message), retryable, waitMs: undefined }
}

function requestInit(request: ServiceRequest, signal: AbortSignal): RequestInit {
  if (request.body === undefined) {
    return { method: request.method, headers: request.headers, redirect: "manual", signal }
  }
  return {
    method: request.method,
    headers: { ...request.headers, [CONTENT_TYPE_HEADER]: request.contentType ?? JSON_MEDIA_TYPE },
    body: JSON.stringify(request.body),
    redirect: "manual",
    signal,
  }
}

/**
 * One attempt of `request` under a deadline of `limits.timeoutMs` that covers its body read too: the 2xx
 * reply, or the failure. The caller's abort rejects with its signal's reason instead.
 */
async function attemptOnce(
  request: ServiceRequest,
  label: RequestLabel,
  limits: HttpLimits,
): Promise<ServiceReply | AttemptFailure> {
  const started = Date.now()
  // Never the headers, which hold the credential.
  const asked = {
    service: request.service,
    method: request.method,
    url: request.url,
    body: request.body,
  }
  try {
    const outcome = await sentOnce(request, label, limits)
    journalEvent("http", { ...asked, ms: Date.now() - started, ...journaledOutcome(outcome) })
    return outcome
  } catch (error) {
    journalEvent("http", { ...asked, ms: Date.now() - started, aborted: error })
    throw error
  }
}

function journaledOutcome(outcome: ServiceReply | AttemptFailure): Record<string, unknown> {
  if ("error" in outcome) {
    return { error: outcome.error, retryable: outcome.retryable, waitMs: outcome.waitMs }
  }
  return { status: outcome.status, reply: outcome.body }
}

async function sentOnce(
  request: ServiceRequest,
  label: RequestLabel,
  limits: HttpLimits,
): Promise<ServiceReply | AttemptFailure> {
  const deadline = AbortSignal.timeout(limits.timeoutMs)
  let signal = deadline
  if (request.signal !== undefined) {
    signal = AbortSignal.any([request.signal, deadline])
  }
  const init = requestInit(request, signal)
  try {
    const response = await fetch(request.url, init)
    return await judgedResponse(request, label, limits, response)
  } catch (error) {
    request.signal?.throwIfAborted()
    if (deadline.aborted) {
      return timeoutFailure(label, limits)
    }
    return networkFailure(label, error)
  }
}

function timeoutFailure(label: RequestLabel, limits: HttpLimits): AttemptFailure {
  const seconds = limits.timeoutMs / MS_PER_SECOND
  const message = `${label.service} did not answer ${namedRequest(label)} within ${seconds} s`
  return failure(label, "timeout", message, label.idempotent)
}

/**
 * The failure of a server whose certificate no trusted authority signed. It is never retried: the
 * certificate is the same at the next attempt, and what changes it is the host's own environment.
 */
function certificateFailure(label: RequestLabel, code: string): AttemptFailure {
  const message = `${label.service} did not answer ${namedRequest(label)}: its certificate is signed by no authority the host trusts (${code}). By default the host trusts the authorities it ships with, not the operating system's: for a server with a certificate authority of its own, set ${EXTRA_AUTHORITIES_VARIABLE} to that authority's certificate file in the shell that starts the host`
  return failure(label, "certificate", message)
}

/** A thrown transport or body-read error, named by its code alone: its message and fields hold the URL. */
function networkFailure(label: RequestLabel, error: unknown): AttemptFailure {
  const code = (error as { readonly code?: unknown } | null)?.code
  if (typeof code === "string" && UNTRUSTED_ISSUER_CODES.has(code)) {
    return certificateFailure(label, code)
  }
  const refused = typeof code === "string" && REFUSED_CONNECTION_CODES.has(code)
  let cause = "the connection failed"
  if (refused) {
    cause = "the connection was refused"
  } else if (typeof code === "string" && PRINTABLE_ERROR_CODE.test(code)) {
    cause = `the connection failed (${code})`
  }
  const message = `${label.service} did not answer ${namedRequest(label)}: ${cause}`
  return failure(label, "network", message, label.idempotent || refused)
}

function hasIfNoneMatch(request: ServiceRequest): boolean {
  if (request.method !== "GET") {
    return false
  }
  return Object.keys(request.headers).some((key) => key.toLowerCase() === IF_NONE_MATCH_HEADER)
}

async function judgedResponse(
  request: ServiceRequest,
  label: RequestLabel,
  limits: HttpLimits,
  response: Response,
): Promise<ServiceReply | AttemptFailure> {
  const { body: stream, status } = response
  if (status === NOT_MODIFIED_STATUS && hasIfNoneMatch(request)) {
    if (stream !== null) {
      ignoreRejection(stream.cancel())
    }
    return {
      status,
      body: undefined,
      header: (name) => response.headers.get(name) ?? undefined,
    }
  }
  if (status >= FIRST_REDIRECT_STATUS && status < FIRST_CLIENT_ERROR_STATUS) {
    if (stream !== null) {
      ignoreRejection(stream.cancel())
    }
    const message = `${label.service} redirected ${namedRequest(label)} with ${status}; a redirect is never followed, so the credential never reaches another address`
    return {
      error: new HttpRequestError(label.service, "redirect", message, status),
      retryable: false,
      waitMs: undefined,
    }
  }
  const body = await readBoundedBody(response, limits.maxBytes)
  if (status < FIRST_SUCCESS_STATUS || status >= FIRST_REDIRECT_STATUS) {
    return statusFailure(request, label, response, body)
  }
  return successReply(label, limits, response, body)
}

function successReply(
  label: RequestLabel,
  limits: HttpLimits,
  response: Response,
  body: BoundedBody,
): ServiceReply | AttemptFailure {
  if (body === "oversize") {
    const message = `${label.service} sent a reply to ${namedRequest(label)} larger than ${limits.maxBytes} bytes`
    return failure(label, "oversize", message)
  }
  const parsed = parsedBody(body)
  if (parsed === MALFORMED) {
    const message = `${label.service} answered ${namedRequest(label)} with a body that is not JSON`
    return failure(label, "malformed", message)
  }
  return {
    status: response.status,
    body: parsed,
    header: (name) => response.headers.get(name) ?? undefined,
  }
}

/** Largest epoch millisecond value an HTTP deadline can name and still render as a date. */
const MAX_DATE_MS = 8_640_000_000_000_000

function statusFailure(
  request: ServiceRequest,
  label: RequestLabel,
  response: Response,
  body: BoundedBody,
): AttemptFailure {
  const { status } = response
  const now = Date.now()
  const waitMs = serviceWaitMs(response.headers, now)
  const rateLimited =
    status === TOO_MANY_REQUESTS_STATUS ||
    (status === FORBIDDEN_STATUS && (primaryLimitSpent(response.headers) || waitMs !== undefined))
  let message = `${label.service} refused ${namedRequest(label)} with ${status}`
  const quoted = serviceMessage(body, quotedSecrets(request))
  if (quoted !== undefined) {
    message = `${message}: ${quoted}`
  }
  const retried = rateLimited || RETRIED_STATUSES.has(status)
  let retryAt: number | undefined
  if (waitMs !== undefined) {
    const at = Math.min(MAX_DATE_MS, now + waitMs)
    if (retried) {
      retryAt = at
    }
    const next = new Date(at).toISOString()
    message = `${message}; ${label.service} allows the next request at ${next}`
  }
  const unacted = rateLimited || UNACTED_STATUSES.has(status)
  return {
    error: new HttpRequestError(label.service, "status", message, { status, retryAt }),
    retryable: retried && (label.idempotent || unacted),
    waitMs,
  }
}

export type { AttemptFailure, RequestLabel }
export { attemptOnce, NOT_FOUND_STATUS, NOT_MODIFIED_STATUS, namedRequest, requestLabel }
