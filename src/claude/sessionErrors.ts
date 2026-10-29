/**
 * Refusals and the not-this-session error of the Claude Code session API, and the attempt wrapper that turns a thrown error into a rejection.
 */

import { asRefusal } from "../errorMessage.ts"

/** Refusal for a session id this engine neither owns as its main session nor reserved as a role. */
const NOT_THIS_SESSION = "session is not this Claude Code session"

export function refusal(message: string): Error {
  return new Error(asRefusal(message))
}

export function notThisSession(): Error {
  return refusal(NOT_THIS_SESSION)
}

/** Runs `work` so that a synchronous throw settles as a rejection, like every SessionApi call. */
export function attempt<T>(work: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve) => resolve(work()))
}
