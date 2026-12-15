/**
 * Jira's REST API version 2 as the Jira work source reaches it, on Jira Cloud and on Jira Data Center: the
 * requests that carry each deployment's credential, the issue key that may enter a path, and the guards
 * that read a reply's fields. Version 2 on both, because it reads and writes an issue's description and a
 * comment's body as text, where Cloud's version 3 uses the Atlassian Document Format.
 */
import { asRefusal } from "./errorMessage.ts"
import { printableExcerpt } from "./excerpt.ts"
import { ACCEPT_HEADER, AUTHORIZATION_HEADER, USER_AGENT_HEADER } from "./externalKeys.ts"
import type { HttpLimits, HttpMethod, ServiceRequest } from "./httpClient.ts"
import { serviceRequest } from "./httpClient.ts"
import { isPlainRecord } from "./record.ts"
import { basicAuthorization, bearerAuthorization } from "./serviceToken.ts"
import type { JiraDeployment } from "./types.ts"

/** One Jira site as makina reaches it; `token` is the secret itself and is never logged. */
interface JiraConnection {
  /** The site's address, such as `https://example.atlassian.net`, with no trailing slash. */
  readonly site: string
  readonly deployment: JiraDeployment
  /** The account's email, which Jira Cloud's basic authentication pairs with the API token. Cloud only. */
  readonly email?: string
  readonly token: string
}

/** A connection, the `Authorization` value its deployment takes, and the HTTP bounds of every request. */
interface JiraContext {
  readonly site: string
  readonly deployment: JiraDeployment
  readonly authorization: string
  readonly limits: HttpLimits | undefined
}

const JIRA_SERVICE = "Jira"
/** The generic client name every request carries, naming no person and no contact. */
const USER_AGENT = "makina"
/** The media type every reply is asked in. */
const JSON_MEDIA_TYPE = "application/json"
/** The root of the REST API version 2 under a site. */
const API_ROOT = "/rest/api/2"

/** An issue key: the project key (an upper-case letter, then upper-case letters, digits or `_`), `-`, the number. */
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u
/** Cap on an issue key's length: Jira's longest project key (255) and number, so no key grows a path unbounded. */
const MAX_ISSUE_KEY_LENGTH = 300
/** Cap on an untrusted value quoted in a failure. */
const MAX_QUOTED_CHARACTERS = 80

/** Trailing slashes of a site's address. */
const TRAILING_SLASHES = /\/+$/u

/** The context of `connection`, refused when a Cloud connection lacks its account email. */
function jiraContext(connection: JiraConnection, limits: HttpLimits | undefined): JiraContext {
  const site = connection.site.replace(TRAILING_SLASHES, () => "")
  if (connection.deployment === "datacenter") {
    const authorization = bearerAuthorization(connection.token)
    return { site, deployment: connection.deployment, authorization, limits }
  }
  if (connection.email === undefined || connection.email.trim() === "") {
    throw new Error(
      asRefusal(
        "a Jira Cloud connection needs the account email its API token belongs to; set jira.email_env",
      ),
    )
  }
  const authorization = basicAuthorization(connection.email.trim(), connection.token)
  return { site, deployment: connection.deployment, authorization, limits }
}

/** Whether `key` has the shape of a Jira issue key, so it may enter a request path as it is. */
function isIssueKey(key: string): boolean {
  return key.length <= MAX_ISSUE_KEY_LENGTH && ISSUE_KEY_PATTERN.test(key)
}

/** `key` when it is a Jira issue key; refused otherwise, before any request is built from it. */
function issueKey(key: string): string {
  if (!isIssueKey(key)) {
    const quoted = printableExcerpt(key, MAX_QUOTED_CHARACTERS)
    throw new Error(
      asRefusal(
        `the Jira issue key "${quoted}" is not a key such as ABC-123, so no request was sent`,
      ),
    )
  }
  return key
}

/** The URL of `path` under the site's API root, with `query`. */
function apiUrl(
  context: JiraContext,
  path: string,
  query: Readonly<Record<string, string>> = {},
): string {
  const url = new URL(`${context.site}${API_ROOT}${path}`)
  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, value)
  }
  return url.href
}

function jiraRequest(
  context: JiraContext,
  method: HttpMethod,
  url: string,
  signal: AbortSignal | undefined,
): ServiceRequest {
  const headers = {
    [ACCEPT_HEADER]: JSON_MEDIA_TYPE,
    [AUTHORIZATION_HEADER]: context.authorization,
    [USER_AGENT_HEADER]: USER_AGENT,
  }
  return { service: JIRA_SERVICE, method, url, headers, signal }
}

/** The JSON body of `method path` under the API root, with `query` and, when given, `body`. */
async function jiraCall(
  context: JiraContext,
  method: HttpMethod,
  path: string,
  options: {
    readonly query?: Readonly<Record<string, string>>
    readonly body?: unknown
    readonly idempotent?: boolean
    readonly signal: AbortSignal | undefined
  },
): Promise<unknown> {
  const url = apiUrl(context, path, options.query)
  const request: ServiceRequest = {
    ...jiraRequest(context, method, url, options.signal),
    body: options.body,
  }
  if (options.idempotent !== undefined) {
    Object.assign(request, { idempotent: options.idempotent })
  }
  return (await serviceRequest(request, context.limits)).body
}

/** The failure of Jira's reply to `operation`, which lacks `field` in the shape `expected` names. */
function replyFailure(operation: string, field: string, expected: string): Error {
  return new Error(`Jira answered ${operation} without ${field} as ${expected}`)
}

/** The record `value` is, or the failure naming `field` of the reply to `operation`. */
function recordOf(value: unknown, operation: string, field: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw replyFailure(operation, field, "an object")
  }
  return value
}

/** The list `value` is, or the failure naming `field` of the reply to `operation`. */
function listOf(value: unknown, operation: string, field: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw replyFailure(operation, field, "a list")
  }
  return value
}

/** The text `value` is, or the failure naming `field` of the reply to `operation`. */
function textOf(value: unknown, operation: string, field: string): string {
  if (typeof value !== "string") {
    throw replyFailure(operation, field, "text")
  }
  return value
}

export type { JiraConnection, JiraContext }
export {
  apiUrl,
  isIssueKey,
  issueKey,
  JIRA_SERVICE,
  jiraCall,
  jiraContext,
  jiraRequest,
  listOf,
  MAX_ISSUE_KEY_LENGTH,
  recordOf,
  replyFailure,
  textOf,
}
