import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import {
  baseBranchProblem,
  isLandStrategy,
  LAND_STRATEGY_REQUIREMENT,
  parseFactoryConfig,
} from "./config.ts"
import { errorMessage } from "./errorMessage.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"
import { isPlainRecord, isPositiveSafeInteger } from "./record.ts"
import type { FactoryConfig, LandStrategy } from "./types.ts"

/** Refusal to persist settings whose resulting configuration fails validation. */
class ConfigEditError extends Error {}

/** Editor-owned top-level settings; omitted members preserve their current TOML values. */
interface ConfigValues {
  base_branch?: string
  land_strategy?: LandStrategy
  concurrency?: number
}

/** The one top-level key the editor takes as a number; every other editable key takes text. */
const CONCURRENCY_CONFIG_KEY = "concurrency" as const

/** The only top-level keys the editor may rewrite; all tables remain outside editor ownership. */
const CONFIG_EDIT_KEYS = ["base_branch", "land_strategy", CONCURRENCY_CONFIG_KEY] as const

type ConfigEditKey = (typeof CONFIG_EDIT_KEYS)[number]

/** Splits text into lines, capturing each `\n` or `\r\n` ending between them. */
const LINE_ENDING = /(\r?\n)/u

/**
 * Accept a branch name that can be written as one TOML scalar and matched by
 * later Git comparisons. The TUI trims before writing, so the headless tool
 * must not store surrounding whitespace that no branch name can ever carry.
 * @throws {ConfigEditError} When the value is empty, has surrounding whitespace, or contains control characters.
 */
function validatedBaseBranch(value: unknown): string {
  const problem = baseBranchProblem(value)
  if (problem !== undefined) {
    throw new ConfigEditError(problem)
  }
  return value as string
}

/**
 * Narrow untrusted editor input to typed values, refusing unknown keys and
 * any value whose type could not be emitted as exactly one TOML scalar.
 * @throws {ConfigEditError} When the input is not an object of known, well-typed settings.
 */
function validatedConfigValues(input: unknown): ConfigValues {
  if (!isPlainRecord(input)) {
    throw new ConfigEditError("settings must be an object")
  }
  const unknown = Object.keys(input).find(
    (key) => !(CONFIG_EDIT_KEYS as readonly string[]).includes(key),
  )
  if (unknown !== undefined) {
    throw new ConfigEditError(`unknown setting '${unknown}'`)
  }
  const { base_branch: baseBranch, land_strategy: landStrategy, concurrency } = input
  const result: ConfigValues = {}
  if (baseBranch !== undefined) {
    result.base_branch = validatedBaseBranch(baseBranch)
  }
  if (landStrategy !== undefined) {
    if (!isLandStrategy(landStrategy)) {
      throw new ConfigEditError(LAND_STRATEGY_REQUIREMENT)
    }
    result.land_strategy = landStrategy
  }
  if (concurrency !== undefined) {
    if (!isPositiveSafeInteger(concurrency)) {
      throw new ConfigEditError("concurrency must be an integer >= 1")
    }
    result.concurrency = concurrency
  }
  return result
}

/** Render one validated value as a single-line TOML scalar for its editor-owned key. */
function tomlScalar(key: ConfigEditKey, values: ConfigValues): string | undefined {
  const value = values[key]
  if (value === undefined) {
    return undefined
  }
  if (typeof value === "number") {
    return String(value)
  }
  return tomlString(value)
}

/**
 * Encode a TOML basic string. `validatedConfigValues` has already rejected every
 * `\p{Cc}` character, U+007F included, so JSON's quote and backslash escaping
 * alone yields a valid TOML basic string.
 */
const tomlString = (value: string) => JSON.stringify(value)

/**
 * The index of the first TOML table header at or after `from`, or
 * `lines.length` when none follows: the end of the table that precedes it.
 */
function tableBoundary(lines: readonly string[], from = 0): number {
  for (let i = from; i < lines.length; i += 1) {
    if (tomlTableHeaderPattern.test(lines[i])) {
      return i
    }
  }
  return lines.length
}

/**
 * The whitespace and `#` comment trailing a declaration's last line, or "" when
 * it has none. A `#` counts only where the declaration before it is complete
 * TOML, so a `#` inside a quoted value is never mistaken for a comment.
 * @param declaration The declaration's lines; earlier lines hold a multiline value's start.
 */
function trailingComment(declaration: readonly string[]): string {
  const last = declaration.at(-1) ?? ""
  const head = declaration.slice(0, -1)
  for (let index = last.indexOf("#"); index !== -1; index = last.indexOf("#", index + 1)) {
    const value = last.slice(0, index)
    if (isCompleteToml([...head, value].join("\n"))) {
      const whitespace = value.length - value.trimEnd().length
      return last.slice(index - whitespace)
    }
  }
  return ""
}

/** Whether text parses as TOML on its own, such as a declaration cut before a candidate comment. */
function isCompleteToml(text: string): boolean {
  try {
    parse(text)
    return true
  } catch {
    return false
  }
}

/**
 * A TOML text as lines plus the `\n` or `\r\n` ending after each of them; the
 * final line has no ending, so `endings` is always one shorter than `lines`.
 */
interface TomlLines {
  lines: string[]
  endings: string[]
  /** The ending inserted lines take: `\r\n` when the file uses it anywhere, else `\n`. */
  eol: string
}

/** Split text into lines without their endings, recording each ending to restore it. */
function splitTomlLines(text: string): TomlLines {
  const parts = text.split(LINE_ENDING)
  let eol = "\n"
  if (text.includes("\r\n")) {
    eol = "\r\n"
  }
  return {
    lines: parts.filter((_, index) => index % 2 === 0),
    endings: parts.filter((_, index) => index % 2 === 1),
    eol,
  }
}

/** Rejoin split lines with the endings they carry. */
function joinTomlLines({ lines, endings }: TomlLines): string {
  return lines.map((line, index) => `${line}${endings[index] ?? ""}`).join("")
}

/**
 * Replace `count` lines at `start` with `replacement`. A replaced block keeps
 * the ending after its last line, a removed block takes its own endings with it,
 * and inserted lines take the file's `eol`, so no line's ending is changed.
 */
function spliceTomlLines(
  text: TomlLines,
  start: number,
  count: number,
  replacement: readonly string[],
): void {
  const { lines, endings, eol } = text
  const atEnd = start + count >= lines.length
  if (count > 0 && replacement.length > 0) {
    endings.splice(start, count - 1, ...replacement.slice(1).map(() => eol))
  } else if (count > 0) {
    let choice: number
    if (atEnd) {
      choice = Math.max(0, start - 1)
    } else {
      choice = start
    }
    endings.splice(choice, count)
  } else if (atEnd) {
    endings.push(...replacement.map(() => eol))
  } else {
    endings.splice(start, 0, ...replacement.map(() => eol))
  }
  lines.splice(start, count, ...replacement)
  if (lines.length === 0) {
    lines.push("")
  }
}

/**
 * Match the start of one key's declaration in its bare, basic-quoted or
 * literal-quoted spelling. Callers pass only fixed identifier keys, so the key
 * needs no regular-expression escaping.
 */
function keyDeclarationPattern(key: string): RegExp {
  return new RegExp(`^\\s*(?:${key}|"${key}"|'${key}')\\s*=`, "u")
}

/**
 * The number of lines a declaration starting at `start` spans before `boundary`:
 * the shortest prefix that parses as complete TOML, so a multiline string ends
 * only at its closing quote; undefined when no prefix completes.
 */
function completeDeclarationLength(
  lines: readonly string[],
  start: number,
  boundary: number,
): number | undefined {
  for (let end = start + 1; end <= boundary; end += 1) {
    if (isCompleteToml(lines.slice(start, end).join("\n"))) {
      return end - start
    }
  }
  return undefined
}

/**
 * The number of lines a complete declaration starting at `start` spans before `boundary`.
 * @param label Names the declaration in the refusal, such as `architect model`.
 * @throws {ConfigEditError} When no prefix before the boundary is a complete declaration.
 */
function declarationLength(
  lines: readonly string[],
  start: number,
  boundary: number,
  label: string,
): number {
  const length = completeDeclarationLength(lines, start, boundary)
  if (length === undefined) {
    throw new ConfigEditError(`Cannot safely edit this ${label} declaration.`)
  }
  return length
}

/**
 * The index just past the last non-blank line before `end`, where an appended
 * declaration keeps a final newline final and an empty file gains no blank line.
 */
function insertionBeforeTrailingBlanks(lines: readonly string[], end: number): number {
  let insertAt = end
  while (insertAt > 0 && lines[insertAt - 1].trim() === "") {
    insertAt -= 1
  }
  return insertAt
}

/**
 * Set one top-level key, replacing a bare or quoted declaration in place, a
 * multiline value included, with its trailing comment kept, or inserting it
 * after the last non-blank line before the first table. Every existing line
 * keeps its own ending.
 */
function setTopLevelKey(text: string, key: string, value: string): string {
  const split = splitTomlLines(text)
  const { lines } = split
  const boundary = tableBoundary(lines)
  const pattern = keyDeclarationPattern(key)
  const declaration = `${key} = ${value}`
  const existing = lines.slice(0, boundary).findIndex((line) => pattern.test(line))
  if (existing === -1) {
    spliceTomlLines(split, insertionBeforeTrailingBlanks(lines, boundary), 0, [declaration])
  } else {
    // An incomplete declaration is invalid TOML that only its own line can
    // repair; editedConfig still validates the whole result fail-closed.
    const length = completeDeclarationLength(lines, existing, boundary) ?? 1
    const comment = trailingComment(lines.slice(existing, existing + length))
    spliceTomlLines(split, existing, length, [`${declaration}${comment}`])
  }
  return joinTomlLines(split)
}

/**
 * Apply configuration values to a factory.toml text, preserving comments and
 * every section the editor does not own ([caps], [[gates]]).
 * @throws {ConfigEditError} When the values are not known, well-typed settings.
 */
function applyConfigValues(text: string, values: unknown): string {
  const checked = validatedConfigValues(values)
  let next = text
  for (const key of CONFIG_EDIT_KEYS) {
    const value = tomlScalar(key, checked)
    if (value !== undefined) {
      next = setTopLevelKey(next, key, value)
    }
  }
  return next
}

/** Parse TOML without the editor-owned keys, or undefined when the text is not valid TOML. */
function unownedSettings(text: string): Record<string, unknown> | undefined {
  try {
    const raw = parse(text) as Record<string, unknown>
    for (const key of CONFIG_EDIT_KEYS) {
      delete raw[key]
    }
    return raw
  } catch {
    return undefined
  }
}

/**
 * Apply values and validate the result fail-closed; returns the new text.
 * Besides validating the resulting configuration, the edit is refused when it
 * would change anything other than the editor-owned keys of valid TOML input.
 * @throws {ConfigEditError} When the input, the result, or its scope is invalid.
 */
function editedConfig(text: string, values: unknown): { text: string; config: FactoryConfig } {
  const next = applyConfigValues(text, values)
  let config: FactoryConfig
  try {
    config = parseFactoryConfig(next)
  } catch (error) {
    throw new ConfigEditError(
      `refusing to write settings that fail validation: ${errorMessage(error)}`,
      { cause: error },
    )
  }
  const before = unownedSettings(text)
  if (before !== undefined && !isDeepStrictEqual(before, unownedSettings(next))) {
    throw new ConfigEditError("refusing to write settings that change keys outside the editor")
  }
  return { text: next, config }
}

/**
 * The settings the config editor dialog changed relative to the current config: a base branch that
 * differs after trimming, a land strategy that differs, and a concurrency that differs.
 */
function changedSettings(
  config: FactoryConfig,
  baseBranch: string,
  land: LandStrategy,
  concurrency: number | null,
): ConfigValues {
  const values: ConfigValues = {}
  if (baseBranch.trim() !== "" && baseBranch.trim() !== config.baseBranch) {
    values.base_branch = baseBranch.trim()
  }
  if (land !== config.landStrategy) {
    values.land_strategy = land
  }
  if (concurrency !== null && concurrency !== config.concurrency) {
    values.concurrency = concurrency
  }
  return values
}

export type { ConfigValues, TomlLines }
export {
  applyConfigValues,
  CONCURRENCY_CONFIG_KEY,
  CONFIG_EDIT_KEYS,
  ConfigEditError,
  changedSettings,
  declarationLength,
  editedConfig,
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  keyDeclarationPattern,
  spliceTomlLines,
  splitTomlLines,
  tableBoundary,
  trailingComment,
  validatedConfigValues,
}
