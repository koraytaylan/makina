/** Convert an arbitrary thrown value to a useful message without unsafe assumptions. */
export const errorMessage = (value: unknown): string =>
  value instanceof Error ? value.message : String(value)
