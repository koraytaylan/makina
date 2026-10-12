import { parseFactoryConfig } from "./config.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"
import type { FactoryConfig } from "./types.ts"

/** Refusal to persist settings whose resulting configuration fails validation. */
export class ConfigEditError extends Error {}

/** Editor-owned top-level settings; omitted members preserve their current TOML values. */
export interface ConfigValues {
  base_branch?: string
  land_strategy?: string
  concurrency?: number
}

/** Only these top-level keys may be rewritten; all tables remain outside editor ownership. */
const SCALARS: Array<{
  key: string
  pick: (values: ConfigValues) => string | undefined
}> = [
  {
    key: "base_branch",
    pick: (values) => (values.base_branch === undefined ? undefined : quote(values.base_branch)),
  },
  {
    key: "land_strategy",
    pick: (values) =>
      values.land_strategy === undefined ? undefined : quote(values.land_strategy),
  },
  {
    key: "concurrency",
    pick: (values) => (values.concurrency === undefined ? undefined : String(values.concurrency)),
  },
]

const quote = (value: string) => `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`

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
 */
export function applyConfigValues(text: string, values: ConfigValues): string {
  let next = text
  for (const scalar of SCALARS) {
    const value = scalar.pick(values)
    if (value !== undefined) {
      next = setTopLevelKey(next, scalar.key, value)
    }
  }
  return next
}

/** Apply values and validate the result fail-closed; returns the new text. */
export function editedConfig(
  text: string,
  values: ConfigValues,
): { text: string; config: FactoryConfig } {
  const next = applyConfigValues(text, values)
  let config: FactoryConfig
  try {
    config = parseFactoryConfig(next)
  } catch (error) {
    throw new ConfigEditError(
      `refusing to write settings that fail validation: ${(error as Error).message}`,
    )
  }
  return { text: next, config }
}
