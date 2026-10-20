import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { MODEL_ROLES, type ModelRole, parseFactoryConfig } from "./config.ts"
import {
  ConfigEditError,
  joinTomlLines,
  spliceTomlLines,
  splitTomlLines,
  type TomlLines,
  trailingComment,
} from "./configEdit.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"

const modelsHeaderPattern = /^\s*\[\s*(?:models|"models"|'models')\s*\]\s*(?:#.*)?$/u

/**
 * Edit only the requested role override in a conventional [models] table, preserving
 * other settings, comments and line endings; null removes the override to restore
 * inheritance. Other TOML representations are refused rather than rewritten
 * destructively, and so is any result that changes a setting besides the override.
 */
function editedRoleModel(text: string, role: ModelRole, model: string | null): string {
  const before = parseFactoryConfig(text)
  if (before.models[role] === (model ?? undefined)) {
    return text
  }
  const split = splitTomlLines(text)
  const header = split.lines.findIndex((line) => modelsHeaderPattern.test(line))
  if (header === -1) {
    if (parse(text).models !== undefined) {
      throw new ConfigEditError(`Use a [models] table before editing the ${role} model.`)
    }
    // Append before trailing blank lines so a final newline stays final and an
    // empty file gains no leading blank line; one blank line separates the table.
    let insertAt = split.lines.length
    while (insertAt > 0 && split.lines[insertAt - 1].trim() === "") insertAt -= 1
    spliceTomlLines(split, insertAt, 0, [
      ...(insertAt > 0 ? [""] : []),
      "[models]",
      `${role} = ${JSON.stringify(model)}`,
    ])
  } else {
    editModelTable(split, header, role, model)
  }
  const next = joinTomlLines(split)
  const after = parseFactoryConfig(next)
  if (
    after.models[role] !== (model ?? undefined) ||
    !isDeepStrictEqual(withoutRoleModel(text, role), withoutRoleModel(next, role))
  ) {
    throw new ConfigEditError(`Cannot safely edit this ${role} model declaration.`)
  }
  return next
}

/** Parsed settings without one role override: everything an edit of it must keep. */
function withoutRoleModel(text: string, role: ModelRole): Record<string, unknown> {
  const { models, ...settings } = parse(text) as Record<string, unknown>
  if (typeof models !== "object" || models === null || Array.isArray(models)) {
    return models === undefined ? settings : { ...settings, models }
  }
  const kept = Object.fromEntries(Object.entries(models).filter(([key]) => key !== role))
  // A table holding only the edited override is the one an append creates.
  return Object.keys(kept).length === 0 ? settings : { ...settings, models: kept }
}

function editModelTable(
  split: TomlLines,
  header: number,
  role: ModelRole,
  model: string | null,
): void {
  const { lines } = split
  const keyPattern = new RegExp(`^\\s*(?:${role}|"${role}"|'${role}')\\s*=`, "u")
  const relativeBoundary = lines
    .slice(header + 1)
    .findIndex((line) => tomlTableHeaderPattern.test(line))
  const boundary = relativeBoundary === -1 ? lines.length : header + 1 + relativeBoundary
  const relativeKey = lines.slice(header + 1, boundary).findIndex((line) => keyPattern.test(line))
  if (relativeKey === -1) {
    if (model !== null) {
      spliceTomlLines(split, header + 1, 0, [`${role} = ${JSON.stringify(model)}`])
    }
    return
  }
  const key = header + 1 + relativeKey
  const length = declarationLength(lines, key, boundary, role)
  // A removed override takes its comment with it; a replaced one keeps it.
  const comment = trailingComment(lines.slice(key, key + length))
  const replacement = model === null ? [] : [`${role} = ${JSON.stringify(model)}${comment}`]
  spliceTomlLines(split, key, length, replacement)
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

export { editedAllRoleModels, editedRoleModel }
