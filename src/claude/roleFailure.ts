/**
 * The failure text of a role turn whose result record did not succeed. It joins the result text and
 * the provider diagnostics in the errors list, which carry the cause of an error subtype; each
 * diagnostic is bounded, and only the first few are kept.
 */

import { excerpt } from "../excerpt.ts"
import type { JsonRecord } from "./roleSession.ts"

/** Named cap on the provider diagnostics from a failed result's errors list that its failure text keeps. */
const MAX_FAILURE_DIAGNOSTICS = 5

/** Named cap on the characters of each provider diagnostic a failure text keeps. */
const MAX_FAILURE_DIAGNOSTIC_CHARACTERS = 500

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

export { failureText, MAX_FAILURE_DIAGNOSTIC_CHARACTERS, MAX_FAILURE_DIAGNOSTICS }
