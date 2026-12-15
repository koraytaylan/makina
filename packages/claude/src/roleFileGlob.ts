import { resolve } from "node:path"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { GLOB_WILDCARD_PATTERN } from "@makina/core/roleCheckoutOnly.ts"
import { judgePath, unpinnedDefect } from "./roleFilePaths.ts"
import {
  ALLOW,
  type HookInput,
  type HookVerdict,
  type PathLocation,
  refuse,
} from "./roleFileVerdict.ts"
import type { RoleRulesFile } from "./roleRules.ts"

/** The top-level brace alternatives after the `{` at `open`, and the index of its matching `}`; undefined when unbalanced. */
function braceAlternatives(
  pattern: string,
  open: number,
): { readonly alternatives: string[]; readonly close: number } | undefined {
  const alternatives: string[] = []
  let depth = 0
  let start = open + 1
  for (let index = open; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === "{") {
      depth += 1
    } else if (char === "}") {
      depth -= 1
      if (depth === 0) {
        alternatives.push(pattern.slice(start, index))
        return { alternatives, close: index }
      }
    } else if (char === "," && depth === 1) {
      alternatives.push(pattern.slice(start, index))
      start = index + 1
    }
  }
  return undefined
}

/**
 * The plain patterns a Glob pattern's brace alternatives stand for, nested braces included, or undefined
 * when the braces are unbalanced or the expansion passes MAX_GLOB_EXPANSIONS.
 */
function expandBraces(pattern: string): string[] | undefined {
  const open = pattern.indexOf("{")
  if (open === -1) {
    return [pattern]
  }
  const braces = braceAlternatives(pattern, open)
  if (braces === undefined) {
    return undefined
  }
  const prefix = pattern.slice(0, open)
  const suffix = pattern.slice(braces.close + 1)
  const expanded: string[] = []
  for (const alternative of braces.alternatives) {
    const plain = expandBraces(`${prefix}${alternative}${suffix}`)
    if (plain === undefined) {
      return undefined
    }
    expanded.push(...plain)
    if (expanded.length > MAX_GLOB_EXPANSIONS) {
      return undefined
    }
  }
  return expanded
}

/** The literal leading path of a glob pattern. An absolute pattern with no static segment is the filesystem root. */
function staticPrefix(pattern: string): string {
  const fixed: string[] = []
  for (const segment of pattern.split("/")) {
    if (GLOB_WILDCARD_PATTERN.test(segment)) {
      break
    }
    fixed.push(segment)
  }
  const prefix = fixed.join("/")
  if (prefix === "" && pattern.startsWith("/")) {
    return "/"
  }
  return prefix
}

/** The searched path and the refusal an expansion that escapes it carries. */
interface GlobExpansion {
  readonly base: string
  readonly path: string
  readonly plain: string
  readonly escapes: HookVerdict
}

/**
 * What lets a tool read one plain pattern of a Glob as another pattern than the hook judges: a defect of the
 * pattern's own text, or of its static prefix as the directory a tool would search.
 */
function unpinnedPattern(plain: string, prefix: string, base: string): string | undefined {
  const defect = unpinnedDefect(plain, base)
  if (defect !== undefined) {
    return defect
  }
  const directoryDefect = unpinnedDefect(prefix, base)
  if (directoryDefect !== undefined) {
    return `has the static directory ${JSON.stringify(prefix)}, which ${directoryDefect}`
  }
  return undefined
}

/**
 * Judges one plain pattern of a Glob: a tool must read it as the hook does, it may not climb with '..', and its
 * static prefix must pass the rules.
 */
type JudgedRulesFile = RoleRulesFile & { readonly canonicalProtected?: readonly string[] }

async function judgeExpansion(
  input: HookInput,
  file: JudgedRulesFile,
  { base, path, plain, escapes }: GlobExpansion,
): Promise<HookVerdict> {
  const prefix = staticPrefix(plain)
  const defect = unpinnedPattern(plain, prefix, base)
  if (defect !== undefined) {
    return refuse(
      `Glob pattern ${JSON.stringify(plain)} ${defect}, so a tool could read it as another pattern than the one judged; name the searched directory in path and the pattern relative to it`,
    )
  }
  if (plain.split("/").includes("..")) {
    return escapes
  }
  const absolute = resolve(base, prefix)
  const prefixed = await judgePath(input, file, "glob", { absolute, path: prefix || path })
  if (prefixed.decision === "deny") {
    return prefixed
  }
  if (!inPathTree(await canonicalPath(absolute), await canonicalPath(base))) {
    return escapes
  }
  return ALLOW
}

/** The most plain patterns one Glob pattern's brace alternatives may stand for; more is refused, never judged in part. */
export const MAX_GLOB_EXPANSIONS = 64

/**
 * Judges a Glob call's searched path: the search as a search, then each plain pattern its brace alternatives
 * stand for, by the static prefix of that pattern as a path of its own. A pattern whose expansion climbs out
 * of the searched path ('..') or lands outside it is refused by name, so no alternative reaches state the search misses.
 */
export async function judgeGlob(
  input: HookInput,
  file: JudgedRulesFile,
  location: PathLocation,
): Promise<HookVerdict> {
  const { absolute: base, path } = location
  const canonicalProtected =
    file.canonicalProtected ?? (await Promise.all(file.protectedPaths.map((p) => canonicalPath(p))))
  const judgedFile: JudgedRulesFile = { ...file, canonicalProtected }
  const searched = await judgePath(input, judgedFile, "glob", location)
  if (searched.decision === "deny") {
    return searched
  }
  const { pattern } = input.toolInput
  if (typeof pattern !== "string" || pattern.length === 0) {
    return refuse("Glob call names no pattern")
  }
  const expansions = expandBraces(pattern)
  if (expansions === undefined) {
    return refuse(
      `Glob pattern ${pattern} is unbalanced or expands past ${MAX_GLOB_EXPANSIONS} patterns`,
    )
  }
  const escapes = refuse(`Glob pattern ${pattern} escapes the searched path ${path}`)
  const verdicts = await Promise.all(
    expansions.map((plain) => judgeExpansion(input, judgedFile, { base, path, plain, escapes })),
  )
  return verdicts.find((verdict) => verdict.decision === "deny") ?? ALLOW
}
