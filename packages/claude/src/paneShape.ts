/**
 * The one way the pane's wire parsers hold a record to its shape: every key it has must be one the
 * shape names, every required key must be there, and every value must pass its field's guard. Pure, so
 * the mod can load it.
 */

import { isNonNegativeSafeInteger, isPlainRecord } from "../../core/src/record.ts"

/** A field of a shape: whether the record must have it, and what a value must be. */
interface Field {
  readonly required: boolean
  readonly ok: (value: unknown) => boolean
}

/** The fields of the record type `Type`, each named: a key the type lacks, or one it omits, does not compile. */
type Shape<Type> = { readonly [Key in keyof Type]-?: Field }

/** A field the record must have. */
function required(ok: (value: unknown) => boolean): Field {
  return { required: true, ok }
}

/** A field the record may leave out. */
function optional(ok: (value: unknown) => boolean): Field {
  return { required: false, ok }
}

/** A guard for a string of at most `limit` characters. */
function textOf(limit: number): (value: unknown) => boolean {
  return (value) => typeof value === "string" && value.length <= limit
}

/** A guard for one of the words `words`. */
function wordOf(words: readonly string[]): (value: unknown) => boolean {
  return (value) => typeof value === "string" && words.includes(value)
}

/** A guard for a list of at most `limit` values each passing `ok`. */
function listOf(ok: (value: unknown) => boolean, limit: number): (value: unknown) => boolean {
  return (value) => Array.isArray(value) && value.length <= limit && value.every(ok)
}

/** A guard for a record that passes `shape`. */
function recordOf<Type>(shape: Shape<Type>): (value: unknown) => boolean {
  return (value) => parseShape<Type>(value, shape) !== undefined
}

/** Whether a value is a non-negative whole number. */
function isCount(value: unknown): boolean {
  return isNonNegativeSafeInteger(value)
}

/** Whether a value is a boolean. */
function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean"
}

/** The record `value` when it passes `shape`, else undefined. */
function parseShape<Type>(value: unknown, shape: Shape<Type>): Type | undefined {
  if (!isPlainRecord(value)) {
    return undefined
  }
  const fields = new Map<string, Field>(Object.entries(shape))
  if (!Object.keys(value).every((key) => fields.has(key))) {
    return undefined
  }
  for (const [key, field] of fields) {
    const found = value[key]
    if (found === undefined) {
      if (field.required) {
        return undefined
      }
    } else if (!field.ok(found)) {
      return undefined
    }
  }
  return value as Type
}

export type { Field, Shape }
export { isBoolean, isCount, listOf, optional, parseShape, recordOf, required, textOf, wordOf }
