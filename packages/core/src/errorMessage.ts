import { excerpt, printableText } from "./excerpt.ts"
import { withoutSecrets } from "./journalRedaction.ts"

/** Convert an arbitrary thrown value to a useful message without unsafe assumptions. */
const errorMessage = (value: unknown): string => {
  if (value instanceof Error) {
    return value.message
  }
  return String(value)
}

/**
 * A failure's errno code (`EACCES`, `EISDIR`, ...), else its message, for a diagnostic;
 * a thrown `null` or `undefined` has no code and falls back to its message.
 */
const errorCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException | null | undefined)?.code ?? errorMessage(error)

// The leading `refused:` word of a refusal message, with any spacing after its colon.
const refusalPrefixPattern = /^refused:\s*/u

/** Whether a message is a host refusal (work refused before it started) rather than a failure. */
const isRefusal = (message: string): boolean => refusalPrefixPattern.test(message)

/** A refusal's cause without its leading `refused:` word; other messages are returned unchanged. */
const refusalReason = (message: string): string => message.replace(refusalPrefixPattern, "")

/**
 * The refusal for a reason taken literally: the prefix is added without stripping, so a reason that
 * itself begins with `refused:` (a path or name the role supplied) keeps that text.
 */
const refusalOf = (reason: string): string => `refused: ${reason}`

/** One `refused: <reason>` label for a message, carrying the prefix exactly once. */
const asRefusal = (message: string): string => refusalOf(refusalReason(message))

/** Plain words for the errno codes a stop, lock or state write can fail with; other codes name no cause. */
const PLAIN_FAILURE_CAUSES: ReadonlyMap<string, string> = new Map([
  ["EACCES", "permission was denied"],
  ["EPERM", "permission was denied"],
  ["EROFS", "the state location is read-only"],
  ["ENOSPC", "the disk is full"],
  ["EDQUOT", "the disk quota is used up"],
  ["EIO", "the disk reported an input or output error"],
  ["ENOENT", "a state file is missing"],
  ["ELOOP", "a state file is a symbolic link"],
  ["ENOTDIR", "a state path is not a directory"],
])

/** The cause for a failure whose code and refusal words do not say what went wrong. */
const UNEXPECTED_FAILURE_CAUSE = "an unexpected error occurred"

/** How many `cause` links of a failure are followed for an errno code, which also ends a cyclic chain. */
const CAUSE_CHAIN_STEPS = 4

/** The first string errno code on `error` or, within {@link CAUSE_CHAIN_STEPS} links, on its causes. */
const chainedCode = (error: unknown, steps = CAUSE_CHAIN_STEPS): string | undefined => {
  const failure = error as NodeJS.ErrnoException | null | undefined
  if (typeof failure?.code === "string") {
    return failure.code
  }
  if (steps === 0) {
    return undefined
  }
  return chainedCode(failure?.cause, steps - 1)
}

/**
 * A failure's cause in plain words for a person to read in a stop or lock line: the words for its
 * errno code, taken from the failure itself or else from its cause chain (a read failure wrapped with
 * its path), or a generic cause. The raw message is never returned, because it can carry a random
 * identifier, a state path or a parser's text.
 */
const plainFailureCause = (error: unknown): string =>
  PLAIN_FAILURE_CAUSES.get(chainedCode(error) ?? "") ?? UNEXPECTED_FAILURE_CAUSE

/**
 * A failure's cause in plain words for a person: a host refusal's own reason (its `refused:` word
 * stripped), else plainFailureCause. A raw message is never returned for any other error.
 */
const plainCauseText = (error: unknown): string => {
  const message = errorMessage(error)
  if (isRefusal(message)) {
    return refusalReason(message)
  }
  return plainFailureCause(error)
}

/** The longest failure message a person is shown; the journal keeps the whole of it. */
const MAX_SHOWN_FAILURE_CHARACTERS = 400

/**
 * A failure's cause for a person who has to see what went wrong: a refusal's own reason, else the plain words
 * of plainFailureCause followed by the failure's own message as one printable, bounded line. Credentials of a
 * known shape and the `secrets` values are removed from the message, which can still hold a path or an
 * identifier; it is the person's own machine's text, so it is shown rather than hidden behind a generic cause.
 */
const shownCause = (error: unknown, secrets: readonly string[] = []): string => {
  const cause = plainCauseText(error)
  const message = errorMessage(error)
  if (isRefusal(message)) {
    return cause
  }
  const line = withoutSecrets(printableText(message).replace(/\s+/gu, " ").trim(), secrets)
  if (line === "") {
    return cause
  }
  return `${cause}: ${excerpt(line, MAX_SHOWN_FAILURE_CHARACTERS)}`
}

export {
  asRefusal,
  CAUSE_CHAIN_STEPS,
  errorCode,
  errorMessage,
  isRefusal,
  plainCauseText,
  plainFailureCause,
  refusalOf,
  refusalReason,
  shownCause,
  UNEXPECTED_FAILURE_CAUSE,
}
