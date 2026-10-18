import { parse } from "smol-toml"
import { parseFactoryConfig } from "./config.ts"
import { ConfigEditError } from "./configEdit.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"

const modelsHeaderPattern = /^\s*\[\s*(?:models|"models"|'models')\s*\]\s*(?:#.*)?$/u
/** Factory roles whose model overrides can be edited independently. */
const MODEL_ROLES = ["architect", "developer", "orchestrator", "reviewer"] as const
type ModelRole = (typeof MODEL_ROLES)[number]

/**
 * Edit only the requested role override in a conventional [models] table, preserving
 * other settings and comments; null removes the override to restore inheritance.
 * Other TOML representations are refused rather than rewritten destructively.
 */
function editedRoleModel(text: string, role: ModelRole, model: string | null): string {
  const before = parseFactoryConfig(text)
  if (before.models[role] === (model ?? undefined)) {
    return text
  }
  const lines = text.split("\n")
  const header = lines.findIndex((line) => modelsHeaderPattern.test(line))
  if (header === -1) {
    if (parse(text).models !== undefined) {
      throw new ConfigEditError(`Use a [models] table before editing the ${role} model.`)
    }
    lines.push("", "[models]", `${role} = ${JSON.stringify(model)}`)
  } else {
    editModelTable(lines, header, role, model)
  }
  const next = lines.join("\n")
  const after = parseFactoryConfig(next)
  if (after.models[role] !== (model ?? undefined)) {
    throw new ConfigEditError(`Cannot safely edit this ${role} model declaration.`)
  }
  return next
}

function editModelTable(
  lines: string[],
  header: number,
  role: ModelRole,
  model: string | null,
): void {
  const keyPattern = new RegExp(`^\\s*(?:${role}|"${role}"|'${role}')\\s*=`, "u")
  const relativeBoundary = lines
    .slice(header + 1)
    .findIndex((line) => tomlTableHeaderPattern.test(line))
  const boundary = relativeBoundary === -1 ? lines.length : header + 1 + relativeBoundary
  const relativeKey = lines.slice(header + 1, boundary).findIndex((line) => keyPattern.test(line))
  if (relativeKey === -1) {
    if (model !== null) {
      lines.splice(header + 1, 0, `${role} = ${JSON.stringify(model)}`)
    }
    return
  }
  const key = header + 1 + relativeKey
  const length = declarationLength(lines, key, boundary, role)
  const replacement = model === null ? [] : [`${role} = ${JSON.stringify(model)}`]
  lines.splice(key, length, ...replacement)
}

function declarationLength(
  lines: string[],
  start: number,
  boundary: number,
  role: ModelRole,
): number {
  for (let end = start + 1; end <= boundary; end += 1) {
    try {
      parse(lines.slice(start, end).join("\n"))
      return end - start
    } catch {
      // A multiline string is not a complete declaration until its closing quote.
    }
  }
  throw new ConfigEditError(`Cannot safely edit this ${role} model declaration.`)
}

/**
 * Remove every role override so all roles inherit the main chat's selected
 * model, preserving other settings and comments.
 */
function editedAllRoleModels(text: string): string {
  return MODEL_ROLES.reduce((current, role) => editedRoleModel(current, role, null), text)
}

export { editedAllRoleModels, editedRoleModel, MODEL_ROLES, type ModelRole }
