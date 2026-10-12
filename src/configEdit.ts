import type { FactoryConfig } from "./types.ts"
import { parseFactoryConfig } from "./config.ts"

export class ConfigEditError extends Error {}

export interface ConfigValues {
  base_branch?: string
  land_strategy?: string
  concurrency?: number
  /** `provider/model`; an empty string unsets the role. */
  developer?: string
  reviewer?: string
  architect?: string
}

const SCALARS: Array<{ key: string; pick: (values: ConfigValues) => string | undefined }> = [
  { key: "base_branch", pick: (values) => (values.base_branch !== undefined ? quote(values.base_branch) : undefined) },
  { key: "land_strategy", pick: (values) => (values.land_strategy !== undefined ? quote(values.land_strategy) : undefined) },
  { key: "concurrency", pick: (values) => (values.concurrency !== undefined ? String(values.concurrency) : undefined) },
]

const ROLE_KEYS = ["developer", "reviewer", "architect"] as const

const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`

function tableBoundary(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) return i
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

function findSection(lines: string[], header: string): { start: number; end: number } {
  const start = lines.findIndex((line) => new RegExp(`^\\s*${header}\\s*$`).test(line))
  if (start === -1) return { start: -1, end: -1 }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) {
      end = i
      break
    }
  }
  return { start, end }
}

function setModelsRoles(text: string, roles: Partial<Record<(typeof ROLE_KEYS)[number], string>>): string {
  const lines = text.split("\n")
  const section = findSection(lines, "\\[models\\]")
  if (section.start === -1) {
    const block = ["[models]"]
    for (const role of ROLE_KEYS) {
      if (roles[role] !== undefined && roles[role] !== "") block.push(`${role} = ${quote(roles[role]!)}`)
    }
    const trimmed = text.replace(/\n*$/, "")
    return trimmed + "\n\n" + block.join("\n") + "\n"
  }
  for (const role of ROLE_KEYS) {
    const value = roles[role]
    if (value === undefined) continue
    const pattern = new RegExp(`^\\s*${role}\\s*=.*$`)
    let replaced = false
    for (let i = section.start + 1; i < section.end; i++) {
      if (pattern.test(lines[i])) {
        if (value === "") {
          lines.splice(i, 1)
          i--
          section.end--
        } else {
          lines[i] = `${role} = ${quote(value)}`
        }
        replaced = true
        break
      }
    }
    if (!replaced && value !== "") {
      lines.splice(section.end, 0, `${role} = ${quote(value)}`)
      section.end++
    }
  }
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
    if (value !== undefined) next = setTopLevelKey(next, scalar.key, value)
  }
  const roles: Partial<Record<(typeof ROLE_KEYS)[number], string>> = {}
  for (const role of ROLE_KEYS) {
    if (values[role] !== undefined) roles[role] = values[role]
  }
  if (Object.keys(roles).length > 0) next = setModelsRoles(next, roles)
  return next
}

/** Apply values and validate the result fail-closed; returns the new text. */
export function editedConfig(text: string, values: ConfigValues): { text: string; config: FactoryConfig } {
  const next = applyConfigValues(text, values)
  let config: FactoryConfig
  try {
    config = parseFactoryConfig(next)
  } catch (error) {
    throw new ConfigEditError(`refusing to write settings that fail validation: ${(error as Error).message}`)
  }
  return { text: next, config }
}