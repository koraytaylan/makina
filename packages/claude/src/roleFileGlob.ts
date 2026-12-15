import { resolve } from "node:path"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import {
  expandBraces,
  hasParentTraversal,
  MAX_GLOB_EXPANSIONS,
  staticPrefix,
} from "@makina/core/roleGlobConfinement.ts"
import { judgePath, unpinnedDefect } from "./roleFilePaths.ts"
import {
  ALLOW,
  type HookInput,
  type HookVerdict,
  type PathLocation,
  refuse,
} from "./roleFileVerdict.ts"
import type { RoleRulesFile } from "./roleRules.ts"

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
  if (hasParentTraversal(plain)) {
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
