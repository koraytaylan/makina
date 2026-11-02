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

/** One `refused: <reason>` label for a message, carrying the prefix exactly once. */
const asRefusal = (message: string): string => `refused: ${refusalReason(message)}`

export { asRefusal, errorCode, errorMessage, isRefusal, refusalReason }
