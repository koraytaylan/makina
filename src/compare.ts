/**
 * Order strings by UTF-16 code units, independently of the host locale, so
 * digests, listings and scheduling built from the order are identical on every
 * host. Equivalent to the default `Array.prototype.sort` order, for use where
 * a comparator is required, such as when sorting by a string key.
 */
export function compareCodeUnits(left: string, right: string): number {
  return Number(left > right) - Number(left < right)
}
