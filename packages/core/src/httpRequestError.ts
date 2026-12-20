/** Why a service request did not produce a usable reply. */
export type HttpFailureKind =
  | "network"
  | "certificate"
  | "timeout"
  | "cooldown"
  | "status"
  | "redirect"
  | "oversize"
  | "malformed"
  | "insecure"

/**
 * A service request that produced no usable reply. Its message names the service, the method and the
 * URL's path, never a header, a query string or a token, and it keeps no cause, because the transport's
 * own error carries the full URL.
 */
export class HttpRequestError extends Error {
  static retryTime(error: unknown): number | undefined {
    if (error instanceof HttpRequestError) {
      return error.retryAt
    }
  }

  /** The service's name as a person reads it: "GitHub", "GitLab", "Azure DevOps" or "Jira". */
  readonly service: string
  /** A "cooldown" means no attempt of this request was sent. */
  readonly kind: HttpFailureKind
  /** The HTTP status of the reply, or of the earlier reply that imposed a cooldown. */
  readonly status: number | undefined

  /** Earliest retry permitted by the service, in epoch milliseconds. */
  readonly retryAt: number | undefined

  constructor(
    service: string,
    kind: HttpFailureKind,
    message: string,
    response?: number | { status: number | undefined; retryAt?: number },
  ) {
    super(message)
    this.name = "HttpRequestError"
    this.service = service
    this.kind = kind
    if (typeof response === "number") {
      this.status = response
    } else {
      this.status = response?.status
      this.retryAt = response?.retryAt
    }
  }
}
