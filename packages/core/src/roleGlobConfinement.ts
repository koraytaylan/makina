/**
 * Pure glob pattern confinement helpers shared by Claude Code's Glob hook and OpenCode's
 * checkout-only `glob` tool guard: brace expansion, static prefix extraction, home shorthand
 * expansion, and parent-directory traversal checks.
 */

import { homedir } from "node:os"
import { GLOB_WILDCARD_PATTERN } from "./roleCheckoutOnly.ts"

/** The most plain patterns one glob's brace alternatives may stand for; more is refused whole. */
const MAX_GLOB_EXPANSIONS = 64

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
 * The plain patterns a glob pattern's brace alternatives stand for, nested braces included, or undefined
 * when the braces are unbalanced or the expansion passes {@link MAX_GLOB_EXPANSIONS}.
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

/** True when any path segment in `pattern` is `..`. */
function hasParentTraversal(pattern: string): boolean {
  return pattern.split("/").includes("..")
}

/**
 * True when a `..` segment appears at or after the first wildcard segment, where no static prefix
 * directory can bound where the wildcard resolves before climbing back out.
 */
function hasPostWildcardTraversal(pattern: string): boolean {
  const segments = pattern.split("/")
  const wildcardIndex = segments.findIndex((segment) => GLOB_WILDCARD_PATTERN.test(segment))
  if (wildcardIndex === -1) {
    return false
  }
  return segments.slice(wildcardIndex + 1).includes("..")
}

/**
 * Expands a leading `~` or `~/` home shorthand in a glob pattern or path using `home` (defaults
 * to the process home directory), returning `pattern` unchanged when no home shorthand leads it.
 */
function expandHomePrefix(pattern: string, separator = "/", home: string = homedir()): string {
  if (pattern === "~") {
    return home
  }
  if (pattern.startsWith("~/")) {
    return `${home}${separator}${pattern.slice(2)}`
  }
  return pattern
}

export {
  expandBraces,
  expandHomePrefix,
  hasParentTraversal,
  hasPostWildcardTraversal,
  MAX_GLOB_EXPANSIONS,
  staticPrefix,
}
