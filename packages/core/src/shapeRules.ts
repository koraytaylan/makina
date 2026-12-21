/**
 * The field rules of the records the host keeps as JSON and reads back fail closed: each field typed
 * and bounded, every text one printable line, no unknown key.
 */
import { printableText } from "./excerpt.ts"
import { isNonNegativeSafeInteger, isPlainRecord } from "./record.ts"

type Check = (value: unknown) => boolean

/** One field: its key, whether it is required, its check and what a failed check says of it. */
interface Rule {
  readonly key: string
  readonly required: boolean
  readonly valid: Check
  readonly expected: string
}

/** A printable one-line string of at most `limit` characters; empty only when `empty` allows it. */
function line(limit: number, empty = false): Check {
  return (value) =>
    typeof value === "string" &&
    (empty || value !== "") &&
    value.length <= limit &&
    printableText(value) === value
}

function oneOf(values: readonly string[]): Check {
  return (value) => typeof value === "string" && values.includes(value)
}

/** A list of at most `limit` entries that each pass `entry`. */
function listOfValid(limit: number, entry: Check): Check {
  return (value) => Array.isArray(value) && value.length <= limit && value.every(entry)
}

function timestamp(value: unknown): boolean {
  return isNonNegativeSafeInteger(value)
}

function isTrue(value: unknown): boolean {
  return value === true
}

function ruleIssue(record: Record<string, unknown>, rule: Rule, name: string): string | undefined {
  const value = record[rule.key]
  if (value === undefined) {
    if (rule.required) {
      return `${name}.${rule.key} is missing`
    }
    return undefined
  }
  if (!rule.valid(value)) {
    return `${name}.${rule.key} is not ${rule.expected}`
  }
  return undefined
}

/** Why `value` is not a record of exactly the keys `rules` name, each as its rule says, or undefined. */
function recordIssue(value: unknown, rules: readonly Rule[], name: string): string | undefined {
  if (!isPlainRecord(value)) {
    return `${name} is not an object`
  }
  const unknown = Object.keys(value).find((key) => !rules.some((rule) => rule.key === key))
  if (unknown !== undefined) {
    return `${name} has the unknown key ${JSON.stringify(unknown)}`
  }
  return rules.map((rule) => ruleIssue(value, rule, name)).find((issue) => issue !== undefined)
}

export type { Check, Rule }
export { isTrue, line, listOfValid, oneOf, recordIssue, timestamp }
