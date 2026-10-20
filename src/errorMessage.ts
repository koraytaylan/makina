/** Convert an arbitrary thrown value to a useful message without unsafe assumptions. */
export const errorMessage = (value: unknown): string =>
  value instanceof Error ? value.message : String(value)

/**
 * A failure's errno code (`EACCES`, `EISDIR`, ...), else its message, for a diagnostic;
 * a thrown `null` or `undefined` has no code and falls back to its message.
 */
export const errorCode = (error: unknown): string =>
  (error as NodeJS.ErrnoException | null | undefined)?.code ?? errorMessage(error)
