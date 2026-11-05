/** A count with its noun, pluralized unless the count is one: "1 plan", "2 plans". */
export function countOf(count: number, noun: string): string {
  if (count === 1) {
    return `1 ${noun}`
  }
  return `${count} ${noun}s`
}
