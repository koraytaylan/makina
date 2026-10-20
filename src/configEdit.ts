import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { parseFactoryConfig } from "./config.ts"
import { errorMessage } from "./errorMessage.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"
import type { FactoryConfig } from "./types.ts"

/** Refusal to persist settings whose resulting configuration fails validation. */
export class ConfigEditError extends Error {}

/** Editor-owned top-level settings; omitted members preserve their current TOML values. */
export interface ConfigValues {
  base_branch?: string
  land_strategy?: "squash" | "merge"
  concurrency?: number
}

/** The only top-level keys the editor may rewrite; all tables remain outside editor ownership. */
export const CONFIG_EDIT_KEYS = ["base_branch", "land_strategy", "concurrency"] as const

type ConfigEditKey = (typeof CONFIG_EDIT_KEYS)[number]

const CONTROL_CHARACTER = /\p{Cc}/u
const DELETE_CHARACTER = /\u007f/gu

/**
 * Narrow untrusted editor input to typed values, refusing unknown keys and
 * any value whose type could not be emitted as exactly one TOML scalar.
 * @throws {ConfigEditError} When the input is not an object of known, well-typed settings.
 */
export function validatedConfigValues(values: unknown): ConfigValues {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    throw new ConfigEditError("settings must be an object")
  }
  const input = values as Record<string, unknown>
  const unknown = Object.keys(input).find(
    (key) => !(CONFIG_EDIT_KEYS as readonly string[]).includes(key),
  )
  if (unknown !== undefined) {
    throw new ConfigEditError(`unknown setting '${unknown}'`)
  }
  const { base_branch: baseBranch, land_strategy: landStrategy, concurrency } = input
  const result: ConfigValues = {}
  if (baseBranch !== undefined) {
    if (
      typeof baseBranch !== "string" ||
      baseBranch.trim() === "" ||
      CONTROL_CHARACTER.test(baseBranch)
    ) {
      throw new ConfigEditError("base_branch must be a non-empty string without control characters")
    }
    result.base_branch = baseBranch
  }
  if (landStrategy !== undefined) {
    if (landStrategy !== "squash" && landStrategy !== "merge") {
      throw new ConfigEditError("land_strategy must be 'squash' or 'merge'")
    }
    result.land_strategy = landStrategy
  }
  if (concurrency !== undefined) {
    if (typeof concurrency !== "number" || !Number.isSafeInteger(concurrency) || concurrency < 1) {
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
  return typeof value === "number" ? String(value) : tomlString(value)
}

/**
 * Encode a TOML basic string: JSON escapes quotes, backslashes and C0 controls
 * with sequences TOML shares, and DEL, which JSON leaves raw, is escaped too.
 */
const tomlString = (value: string) =>
  JSON.stringify(value).replace(DELETE_CHARACTER, String.raw`\u007F`)

function tableBoundary(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (tomlTableHeaderPattern.test(lines[i])) {
      return i
    }
  }
  return lines.length
}

function setTopLevelKey(text: string, key: string, value: string): string {
  const lines = text.split("\n")
  const boundary = tableBoundary(lines)
  const pattern = new RegExp(`^\\s*${key}\\s*=.*$`)
  for (let i = 0; i < boundary; i++) {
    if (pattern.test(lines[i])) {
      lines[i] = `${key} = ${value}`
      return lines.join("\n")
    }
  }
  lines.splice(boundary, 0, `${key} = ${value}`)
  return lines.join("\n")
}

/**
 * Apply configuration values to a factory.toml text, preserving comments and
 * every section the editor does not own ([caps], [[gates]]).
 * @throws {ConfigEditError} When the values are not known, well-typed settings.
 */
export function applyConfigValues(text: string, values: unknown): string {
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
export function editedConfig(
  text: string,
  values: unknown,
): { text: string; config: FactoryConfig } {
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
