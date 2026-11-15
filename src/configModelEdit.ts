import { isDeepStrictEqual } from "node:util"
import { parse } from "smol-toml"
import { parseFactoryConfig } from "./config.ts"
import { ConfigEditError } from "./configEditValues.ts"
import { MODEL_ROLES, type ModelRole, RETIRED_MODEL_ROLE } from "./configModels.ts"
import {
  declarationLength,
  insertionBeforeTrailingBlanks,
  joinTomlLines,
  keyDeclarationPattern,
  spliceTomlLines,
  splitTomlLines,
  type TomlLines,
  tableBoundary,
  trailingComment,
} from "./configTomlLines.ts"
import { isPlainRecord } from "./record.ts"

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
    // A removal reaches here only with no override to remove; the early return covers it.
    if (model !== null) {
      // One blank line separates the appended table from earlier content.
      const insertAt = insertionBeforeTrailingBlanks(split.lines, split.lines.length)
      let choice: string[]
      if (insertAt > 0) {
        choice = [""]
      } else {
        choice = []
      }
      spliceTomlLines(split, insertAt, 0, [...choice, "[models]", roleDeclaration(role, model)])
    }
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
function withoutRoleModel(text: string, role: string): Record<string, unknown> {
  const { models, ...settings } = parse(text) as Record<string, unknown>
  if (!isPlainRecord(models)) {
    if (models === undefined) {
      return settings
    }
    return { ...settings, models }
  }
  const kept = Object.fromEntries(Object.entries(models).filter(([key]) => key !== role))
  // A table holding only the edited override is the one an append creates.
  if (Object.keys(kept).length === 0) {
    return settings
  }
  return { ...settings, models: kept }
}

/**
 * One role override declaration. Model ids are not screened for control
 * characters, so JSON escaping covers the common cases and the post-edit
 * `parseFactoryConfig` check refuses any result TOML would reject (raw U+007F).
 */
function roleDeclaration(role: string, model: string, comment = ""): string {
  return `${role} = ${JSON.stringify(model)}${comment}`
}

function editModelTable(
  split: TomlLines,
  header: number,
  role: string,
  model: string | null,
): void {
  const { lines } = split
  const keyPattern = keyDeclarationPattern(role)
  const boundary = tableBoundary(lines, header + 1)
  const relativeKey = lines.slice(header + 1, boundary).findIndex((line) => keyPattern.test(line))
  if (relativeKey === -1) {
    if (model !== null) {
      spliceTomlLines(split, header + 1, 0, [roleDeclaration(role, model)])
    }
    return
  }
  const key = header + 1 + relativeKey
  const length = declarationLength(lines, key, boundary, `${role} model`)
  // A removed override takes its comment with it; a replaced one keeps it.
  const comment = trailingComment(lines.slice(key, key + length))
  let replacement: string[]
  if (model === null) {
    replacement = []
  } else {
    replacement = [roleDeclaration(role, model, comment)]
  }
  spliceTomlLines(split, key, length, replacement)
}

/**
 * Remove the retired role's leftover declaration, which names no role and no edit can set, so a
 * reset leaves a table that says only what the factory reads. Like any role edit it refuses a
 * representation it cannot edit line by line, and any result that changes another setting.
 */
function withoutRetiredModel(text: string): string {
  const { models } = parse(text)
  if (!isPlainRecord(models) || models[RETIRED_MODEL_ROLE] === undefined) {
    return text
  }
  const split = splitTomlLines(text)
  const header = split.lines.findIndex((line) => modelsHeaderPattern.test(line))
  if (header === -1) {
    throw new ConfigEditError(
      `Use a [models] table before removing the retired ${RETIRED_MODEL_ROLE} model.`,
    )
  }
  editModelTable(split, header, RETIRED_MODEL_ROLE, null)
  const next = joinTomlLines(split)
  const after = parse(next).models
  if (
    (isPlainRecord(after) && after[RETIRED_MODEL_ROLE] !== undefined) ||
    !isDeepStrictEqual(
      withoutRoleModel(text, RETIRED_MODEL_ROLE),
      withoutRoleModel(next, RETIRED_MODEL_ROLE),
    )
  ) {
    throw new ConfigEditError(
      `Cannot safely remove this retired ${RETIRED_MODEL_ROLE} model declaration.`,
    )
  }
  return next
}

/**
 * Remove every role override so all roles inherit the main chat's selected
 * model, and the retired role's leftover with them, preserving other settings and comments.
 */
function editedAllRoleModels(text: string): string {
  return withoutRetiredModel(
    MODEL_ROLES.reduce((current, role) => editedRoleModel(current, role, null), text),
  )
}

export { editedAllRoleModels, editedRoleModel }
