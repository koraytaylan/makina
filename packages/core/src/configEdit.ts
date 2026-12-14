import { isDeepStrictEqual } from "node:util"
import { CONFIG_EDIT_KEYS } from "./commandText.ts"
import { parseFactoryConfig, parseToml } from "./config.ts"
import {
  ConfigEditError,
  type ConfigEditKey,
  type ConfigValues,
  validatedConfigValues,
} from "./configEditValues.ts"
import {
  completeDeclarationLength,
  findTopLevelLine,
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  keyDeclarationPattern,
  spliceTomlLines,
  splitTomlLines,
  tableBoundary,
  trailingComment,
} from "./configTomlLines.ts"
import { errorMessage } from "./errorMessage.ts"
import type { FactoryConfig } from "./types.ts"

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
  const existing = findTopLevelLine(lines, (line) => pattern.test(line), { to: boundary })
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

/** The settings of valid TOML without the editor-owned keys. */
function unownedSettings(text: string): Record<string, unknown> {
  const raw = parseToml(text)
  for (const key of CONFIG_EDIT_KEYS) {
    delete raw[key]
  }
  return raw
}

/** The settings of `text` without the editor-owned keys, or the refusal of text that is not valid TOML. */
function readUnowned(text: string): Record<string, unknown> | Error {
  try {
    return unownedSettings(text)
  } catch (error) {
    return error as Error
  }
}

/**
 * Apply values and validate the result fail-closed; returns the new text.
 * Besides validating the resulting configuration, the edit is refused when it
 * would change anything other than the editor-owned keys of valid TOML input.
 * An edit may repair an owned key the input cannot be read for; when the result
 * still cannot be read, the refusal is the input's, naming the line a person wrote.
 * @throws {Error} When neither the input nor the result is valid TOML: the input's line and column,
 *   and nothing of its text.
 * @throws {ConfigEditError} When the result or its scope is invalid.
 */
function editedConfig(text: string, values: unknown): { text: string; config: FactoryConfig } {
  const before = readUnowned(text)
  const next = applyConfigValues(text, values)
  let config: FactoryConfig
  try {
    config = parseFactoryConfig(next)
  } catch (error) {
    if (before instanceof Error) {
      throw before
    }
    throw new ConfigEditError(
      `refusing to write settings that fail validation: ${errorMessage(error)}`,
      { cause: error },
    )
  }
  if (!(before instanceof Error || isDeepStrictEqual(before, unownedSettings(next)))) {
    throw new ConfigEditError("refusing to write settings that change keys outside the editor")
  }
  return { text: next, config }
}

export { applyConfigValues, editedConfig }
