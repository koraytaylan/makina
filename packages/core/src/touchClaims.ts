/**
 * Canonical reading of plan `touches` claims, shared by plan validation and
 * execution-contract fixture ownership so both judge a claim identically.
 */

import { posix } from "node:path"
import { compareCodeUnits } from "./compare.ts"

/** Any glob metacharacter; a claim or claim segment holding one is read as a pattern. */
const GLOB_CHARACTER_PATTERN = /[*?[\]{}]/u
/** Any run of leading `./` segments, which name the same repository-relative path. */
const LEADING_CURRENT_DIRECTORY_PATTERN = /^(?:\.\/)+/u
const TRAILING_SLASHES_PATTERN = /\/+$/u
/** The canonical claim naming the whole repository. */
const REPOSITORY_ROOT = "."

/** Repository-relative claim with `./`, `//`, `.` segments and trailing slashes removed. */
function canonicalTouch(path: string): string {
  const normalized = posix
    .normalize(path)
    .replace(LEADING_CURRENT_DIRECTORY_PATTERN, "")
    .replace(TRAILING_SLASHES_PATTERN, "")
  if (normalized === "") {
    return REPOSITORY_ROOT
  }
  return normalized
}

function isGlob(path: string): boolean {
  return GLOB_CHARACTER_PATTERN.test(path)
}

/** Whether `parent` names a directory containing `child` (or the repository root). */
function containsPath(parent: string, child: string): boolean {
  return parent === REPOSITORY_ROOT || child.startsWith(`${parent}/`)
}

/** `path` and each of its ancestor directories, so a glob naming a directory covers its files. */
function pathAndAncestors(path: string): string[] {
  const segments = path.split("/")
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"))
}

/** Whether a glob claim matches the other claim (read literally) or one of its ancestors. */
function globCovers(glob: string, other: string): boolean {
  if (!isGlob(glob)) {
    return false
  }
  const matcher = new Bun.Glob(glob)
  return pathAndAncestors(other).some((candidate) => matcher.match(candidate))
}

/**
 * Whether the `touches` claim `touch` owns `path`, under the same reading as
 * claim overlap: after canonicalizing both (`./` prefixes, `.` segments and
 * trailing slashes removed), the claim equals the path, names a directory
 * containing it, or is a glob matching it or one of its ancestors.
 */
function touchCovers(touch: string, path: string): boolean {
  const claim = canonicalTouch(touch)
  const target = canonicalTouch(path)
  return claim === target || containsPath(claim, target) || globCovers(claim, target)
}

/**
 * Whether two canonical claims may name a common file: equal, one a directory
 * prefix of the other, or a glob matching the other. Glob-versus-glob overlap
 * is detected when either pattern matches the other read literally, which
 * catches nesting such as `src/**` and `src/*.ts`.
 */
function touchesOverlap(left: string, right: string): boolean {
  return (
    left === right ||
    containsPath(left, right) ||
    containsPath(right, left) ||
    globCovers(left, right) ||
    globCovers(right, left)
  )
}

/**
 * Whether a claim names exactly one file: no glob metacharacter and no directory
 * form, so a developer's edit scope is that file and nothing wider.
 */
function isExactFileTouch(touch: string): boolean {
  if (GLOB_CHARACTER_PATTERN.test(touch) || TRAILING_SLASHES_PATTERN.test(touch)) {
    return false
  }
  return canonicalTouch(touch) !== REPOSITORY_ROOT
}

/**
 * The changed paths no exact task touch claims, excluding paths the host protects
 * itself (`exempt`). Each path is compared canonically, and the result is sorted.
 */
function unclaimedChanges(
  changed: readonly string[],
  touches: readonly string[],
  exempt: (path: string) => boolean,
): string[] {
  const claimed = new Set(touches.map(canonicalTouch))
  const outside = changed.filter((path) => !(exempt(path) || claimed.has(canonicalTouch(path))))
  return [...new Set(outside)].sort(compareCodeUnits)
}

export {
  canonicalTouch,
  GLOB_CHARACTER_PATTERN,
  isExactFileTouch,
  LEADING_CURRENT_DIRECTORY_PATTERN,
  pathAndAncestors,
  REPOSITORY_ROOT,
  touchCovers,
  touchesOverlap,
  unclaimedChanges,
}
