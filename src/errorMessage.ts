/** Convert an arbitrary thrown value to a useful message without unsafe assumptions. */
export const errorMessage = (value: unknown): string =>
  value instanceof Error ? value.message : String(value)

/**
 * A failure's errno code (`EACCES`, `EISDIR`, ...), else its message, for a diagnostic;
 * a thrown `null` or `undefined` has no code and falls back to its message.
 */
export const errorCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException | null | undefined)?.code ?? errorMessage(error)

// The leading `refused:` word of a refusal message, with any spacing after its colon.
const refusalPrefixPattern = /^refused:\s*/u

/** Whether a message is a host refusal (work refused before it started) rather than a failure. */
export const isRefusal = (message: string): boolean => refusalPrefixPattern.test(message)

/** A refusal's cause without its leading `refused:` word; other messages are returned unchanged. */
export const refusalReason = (message: string): string => message.replace(refusalPrefixPattern, "")

/** One `refused: <reason>` label for a message, carrying the prefix exactly once. */
export const asRefusal = (message: string): string => `refused: ${refusalReason(message)}`
