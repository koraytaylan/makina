import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { CONFIG_EDIT_KEYS } from "./commandText.ts"
import { parseFactoryConfig } from "./config.ts"
import {
  ConfigEditError,
  type ConfigEditKey,
  type ConfigValues,
  validatedConfigValues,
} from "./configEditValues.ts"
import {
  completeDeclarationLength,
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

export { applyConfigValues, editedConfig }
