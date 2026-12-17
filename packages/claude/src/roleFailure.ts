/**
 * The failure of a role turn. Its text, for a result record that did not succeed, joins the result
 * text and the provider diagnostics in the errors list, which carry the cause of an error subtype;
 * each diagnostic is bounded, and only the first few are kept. Its class comes from the API failure
 * record Claude writes when its own request retries end.
 */

import { excerpt } from "@makina/core/excerpt.ts"
import { isNonNegativeSafeInteger } from "@makina/core/record.ts"
import { PROVIDER_TRANSPORT_ERROR_TYPE } from "@makina/core/sessionFailure.ts"
import type { JsonRecord } from "./roleSession.ts"

/** Named cap on the provider diagnostics from a failed result's errors list that its failure text keeps. */
const MAX_FAILURE_DIAGNOSTICS = 5

/** Named cap on the characters of each provider diagnostic a failure text keeps. */
const MAX_FAILURE_DIAGNOSTIC_CHARACTERS = 500

/** The error kind Claude gives a 5xx answer and a request nothing answered; only the first has a status. */
const SERVER_ERROR_KIND = "server_error"

/** The API error names of a failed connection that a fresh session would only repeat: local configuration, not a lost connection. */
const PERMANENT_CONNECTION_ERRORS: ReadonlySet<unknown> = new Set([
  "tls_untrusted_ca",
  "gateway_content_type",
])

const MIN_HTTP_STATUS = 100
const MAX_HTTP_STATUS = 599

type ProviderDiagnostic =
  | string
  | { readonly status: number; readonly message: string }
  | { readonly type: typeof PROVIDER_TRANSPORT_ERROR_TYPE; readonly message: string }

/** Leave HTTP classification to the core. Only an unanswered server error proves a lost connection. */
function providerDiagnostic(
  message: string,
  kind: unknown,
  status: unknown,
  errorName?: unknown,
): ProviderDiagnostic {
  if (isNonNegativeSafeInteger(status) && status >= MIN_HTTP_STATUS && status <= MAX_HTTP_STATUS) {
    return { status, message }
  }
  if (
    kind === SERVER_ERROR_KIND &&
    (status === undefined || status === null) &&
    !PERMANENT_CONNECTION_ERRORS.has(errorName)
  ) {
    return { type: PROVIDER_TRANSPORT_ERROR_TYPE, message }
  }
  return message
}

/** The failure text of an errored result: its diagnostics, else its subtype, else a generic error. */
function failureText(record: JsonRecord): string {
  const diagnostics: string[] = []
  if (typeof record.result === "string" && record.result !== "") {
    diagnostics.push(excerpt(record.result, MAX_FAILURE_DIAGNOSTIC_CHARACTERS))
  }
  if (Array.isArray(record.errors)) {
    for (const error of record.errors.slice(0, MAX_FAILURE_DIAGNOSTICS)) {
      if (typeof error === "string" && error !== "") {
        diagnostics.push(excerpt(error, MAX_FAILURE_DIAGNOSTIC_CHARACTERS))
      }
    }
  }
  if (diagnostics.length > 0) {
    return diagnostics.join("; ")
  }
  if (typeof record.subtype === "string") {
    return record.subtype
  }
  return "error"
}

export {
  failureText,
  MAX_FAILURE_DIAGNOSTIC_CHARACTERS,
  MAX_FAILURE_DIAGNOSTICS,
  type ProviderDiagnostic,
  providerDiagnostic,
}
