/** Return a value the test asserts is present, failing with the labelled expression when it is absent. */
export function required<T>(value: T | null | undefined, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`${label} is missing`)
  }
  return value
}
