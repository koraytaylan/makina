/**
 * The replacement of one plain `[table]` of a factory.toml, for the tables `/makina-init` writes
 * (a service, the delivery): the table is replaced whole, or appended when absent, and every other
 * line, comment and line ending is kept. A table the file spells another way (an inline table,
 * dotted keys) is refused rather than rewritten.
 */
import { parse } from "smol-toml"
import { ConfigEditError } from "./configEditValues.ts"
import {
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  spliceTomlLines,
  splitTomlLines,
  tableBoundary,
} from "./configTomlLines.ts"

/** One setting of a written table. */
type TableValue = string | boolean | number | readonly string[]

/** A table's settings in the order they are written. */
type TableEntries = readonly (readonly [string, TableValue | undefined])[]

/** A table name is a bare key of letters, so it needs no escaping in a header pattern. */
const BARE_TABLE_NAME = /^[a-z_]+$/u

function headerPattern(name: string): RegExp {
  return new RegExp(`^\\s*\\[\\s*(?:${name}|"${name}"|'${name}')\\s*\\]\\s*(?:#.*)?$`, "u")
}

/** One setting as a TOML declaration; JSON's string escapes are TOML's basic-string escapes. */
function declaration(key: string, value: TableValue): string {
  if (typeof value === "string") {
    return `${key} = ${JSON.stringify(value)}`
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return `${key} = ${value}`
  }
  return `${key} = [${value.map((item) => JSON.stringify(item)).join(", ")}]`
}

/**
 * `text` with its `[name]` table holding exactly `entries` (those not undefined).
 * @throws {ConfigEditError} When the table is written as an inline table or dotted keys.
 */
function replacedTable(text: string, name: string, entries: TableEntries): string {
  if (!BARE_TABLE_NAME.test(name)) {
    throw new ConfigEditError(`${name} is not a table name makina edits`)
  }
  const body = entries.flatMap(([key, value]) => {
    if (value === undefined) {
      return []
    }
    return [declaration(key, value)]
  })
  const split = splitTomlLines(text)
  const header = split.lines.findIndex((line) => headerPattern(name).test(line))
  if (header === -1) {
    if ((parse(text) as Record<string, unknown>)[name] !== undefined) {
      throw new ConfigEditError(
        `Write ${name} as a [${name}] table in .makina/factory.toml before changing it here.`,
      )
    }
    // One blank line separates the appended table from earlier content.
    const insertAt = insertionBeforeTrailingBlanks(split.lines, split.lines.length)
    const separator = [""].slice(0, Math.min(insertAt, 1))
    spliceTomlLines(split, insertAt, 0, [...separator, `[${name}]`, ...body])
  } else {
    // Blank lines before the next table stay where they are.
    const end = insertionBeforeTrailingBlanks(split.lines, tableBoundary(split.lines, header + 1))
    spliceTomlLines(split, header + 1, Math.max(0, end - header - 1), body)
  }
  return joinTomlLines(split)
}

export type { TableEntries, TableValue }
export { replacedTable }
