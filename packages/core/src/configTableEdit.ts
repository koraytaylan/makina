/**
 * The replacement of one plain `[table]` of a factory.toml, for the tables `/makina-init` writes
 * (a service, the delivery): the table is replaced whole, or appended when absent, and every other
 * line, comment and line ending is kept. A table the file spells another way (an inline table,
 * dotted keys) is refused rather than rewritten.
 */
import { isDeepStrictEqual } from "node:util"
import { parseToml } from "./config.ts"
import { ConfigEditError } from "./configEditValues.ts"
import {
  findTopLevelLine,
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  spliceTomlLines,
  splitTomlLines,
  tableBodyEnd,
  tableBoundary,
} from "./configTomlLines.ts"
import { isPlainRecord } from "./record.ts"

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
  const header = findTopLevelLine(split.lines, (line) => headerPattern(name).test(line))
  if (header === -1) {
    if (parseToml(text)[name] !== undefined) {
      throw new ConfigEditError(
        `Write ${name} as a [${name}] table in .makina/factory.toml before changing it here.`,
      )
    }
    // One blank line separates the appended table from earlier content.
    const insertAt = insertionBeforeTrailingBlanks(split.lines, split.lines.length)
    const separator = [""].slice(0, Math.min(insertAt, 1))
    spliceTomlLines(split, insertAt, 0, [...separator, `[${name}]`, ...body])
  } else {
    // Blank lines and section comments before the next table stay where they are.
    const end = tableBodyEnd(split.lines, header + 1, tableBoundary(split.lines, header + 1))
    spliceTomlLines(split, header + 1, Math.max(0, end - header - 1), body)
  }
  return joinTomlLines(split)
}

/** A setting a table already holds, as `replacedTable` writes it, or undefined when it is not text, a flag, a number or a list of texts. */
function writableValue(value: unknown): TableValue | undefined {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
    return value
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value
  }
  return undefined
}

/**
 * `text` with its `[name]` table holding `entries`, and the settings of `keep` the table already
 * has and `entries` does not state, so a setting the answers know nothing of is not lost on a
 * rerun. A table that already holds exactly that is left as written, comments and all.
 * @throws {ConfigEditError} When the table is written as an inline table or dotted keys.
 */
function replacedTableKeeping(
  text: string,
  name: string,
  entries: TableEntries,
  keep: readonly string[],
): string {
  const wanted = new Map<string, TableValue>()
  for (const [key, value] of entries) {
    if (value !== undefined) {
      wanted.set(key, value)
    }
  }
  const existing = parseToml(text)[name]
  if (isPlainRecord(existing)) {
    for (const key of keep) {
      const value = writableValue(existing[key])
      if (value !== undefined && !wanted.has(key)) {
        wanted.set(key, value)
      }
    }
    if (isDeepStrictEqual({ ...existing }, Object.fromEntries(wanted))) {
      return text
    }
  }
  return replacedTable(text, name, [...wanted])
}

export type { TableEntries, TableValue }
export { replacedTableKeeping }
