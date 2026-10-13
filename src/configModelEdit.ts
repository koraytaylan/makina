import { parse } from "smol-toml"
import { parseFactoryConfig } from "./config.ts"
import { ConfigEditError } from "./configEdit.ts"
import { tomlTableHeaderPattern } from "./patterns.ts"

const modelsHeaderPattern = /^\s*\[\s*(?:models|"models"|'models')\s*\]\s*(?:#.*)?$/u
const architectKeyPattern = /^\s*(?:architect|"architect"|'architect')\s*=/u

/**
 * Edit only the architect override in a conventional [models] table, preserving
 * other settings and comments; null removes the override to restore inheritance.
 * Other TOML representations are refused rather than rewritten destructively.
 */
function editedArchitectModel(text: string, model: string | null): string {
  const before = parseFactoryConfig(text)
  if (before.models.architect === (model ?? undefined)) {
    return text
  }
  const lines = text.split("\n")
  const header = lines.findIndex((line) => modelsHeaderPattern.test(line))
  if (header === -1) {
    if (parse(text).models !== undefined) {
      throw new ConfigEditError("Use a [models] table before editing the architect model.")
    }
    lines.push("", "[models]", `architect = ${JSON.stringify(model)}`)
  } else {
    editModelTable(lines, header, model)
  }
  const next = lines.join("\n")
  const after = parseFactoryConfig(next)
  if (after.models.architect !== (model ?? undefined)) {
    throw new ConfigEditError("Cannot safely edit this architect model declaration.")
  }
  return next
}

function editModelTable(lines: string[], header: number, model: string | null): void {
  const relativeBoundary = lines
    .slice(header + 1)
    .findIndex((line) => tomlTableHeaderPattern.test(line))
  const boundary = relativeBoundary === -1 ? lines.length : header + 1 + relativeBoundary
  const relativeKey = lines
    .slice(header + 1, boundary)
    .findIndex((line) => architectKeyPattern.test(line))
  if (relativeKey === -1) {
    if (model !== null) {
      lines.splice(header + 1, 0, `architect = ${JSON.stringify(model)}`)
    }
    return
  }
  const key = header + 1 + relativeKey
  const length = declarationLength(lines, key, boundary)
  const replacement = model === null ? [] : [`architect = ${JSON.stringify(model)}`]
  lines.splice(key, length, ...replacement)
}

function declarationLength(lines: string[], start: number, boundary: number): number {
  for (let end = start + 1; end <= boundary; end += 1) {
    try {
      parse(lines.slice(start, end).join("\n"))
      return end - start
    } catch {
      // A multiline string is not a complete declaration until its closing quote.
    }
  }
  throw new ConfigEditError("Cannot safely edit this architect model declaration.")
}

export { editedArchitectModel }
