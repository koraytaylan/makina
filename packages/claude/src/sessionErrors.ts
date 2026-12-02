/**
 * Refusals and the not-this-session error of the Claude Code session API, and the attempt wrapper that turns a thrown error into a rejection.
 */

import { asRefusal } from "@makina/core/errorMessage.ts"
import { SESSION_NOT_FOUND_CODE } from "@makina/core/sessionFailure.ts"

/**
 * The text every not-this-session rejection carries: notThisSession() builds its error from it, so
 * a caller that asserts the rejection compares against the same string the engine rejects with.
 */
export const NOT_THIS_SESSION_REFUSAL = asRefusal("session is not this Claude Code session")

export function refusal(message: string): Error {
  return new Error(asRefusal(message))
}

/** A session this engine does not own: carries the not-found code that classifies it as lost. */
export function notThisSession(): Error {
  return Object.assign(new Error(NOT_THIS_SESSION_REFUSAL), { code: SESSION_NOT_FOUND_CODE })
}

/** Runs `work` so that a synchronous throw settles as a rejection, like every SessionApi call. */
export function attempt<T>(work: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(work()))
}
