/** Noun endings whose plural takes "es": "class", "box", "branch", "wish". */
const SIBILANT_ENDING = /(?:s|x|ch|sh)$/u

/** A count with its noun, pluralized unless the count is one: "1 plan", "2 plans", "2 classes". */
export function countOf(count: number, noun: string): string {
  if (count === 1) {
    return `1 ${noun}`
  }
  if (SIBILANT_ENDING.test(noun)) {
    return `${count} ${noun}es`
  }
  return `${count} ${noun}s`
}
