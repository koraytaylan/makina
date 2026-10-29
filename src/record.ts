/** Whether a value is a non-null, non-array object usable as a string-keyed record. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Whether a value is a plain object literal: not an array, class instance or other exotic value. */
export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false
  }
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** Whether an object's own keys are exactly `keys`, so a misspelled key is refused rather than ignored. */
export function hasExactKeys(input: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(input).length === keys.length && keys.every((key) => Object.hasOwn(input, key))
}

/** Whether a value is a safe non-negative integer, as every persisted counter must be. */
export function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** Whether a value is an integer of at least 1 that a JavaScript number represents exactly. */
export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
}

/** Whether a value is absent or a string, the shape of an optional record field. */
export function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string"
}

/** Whether a value is a finite number, as every persisted timestamp must be. */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}
