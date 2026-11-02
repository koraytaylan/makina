/**
 * The role hook's judgement of file tools (Read, Grep, Glob, Edit, Write, NotebookEdit): protected state,
 * then the write-confinement refusals, then the rules. A Glob is judged on its search path and on its
 * pattern's static prefix, so a pattern cannot name state the search path does not.
 */

import { relative, resolve } from "node:path"
import { env as processEnvironment } from "node:process"
import { asRefusal } from "../errorMessage.ts"
import { canonicalPath } from "../fsPath.ts"
import { inPathTree } from "../planPaths.ts"
import {
  confinesToCheckout,
  GLOB_WILDCARD_PATTERN,
  inReadableTree,
  outsideCheckoutRefusal,
} from "../roleCheckoutOnly.ts"
import { confinementRefusal, sharedGitRefusal } from "../roleConfinement.ts"
import { GLOB_TOOL, GREP_TOOL, type RoleRulesFile, ruleVerdict } from "./roleRules.ts"

/** The tool call the hook reads from Claude Code's stdin, under camelCase names. */
interface HookInput {
  readonly toolName: string
  readonly toolInput: Record<string, unknown>
  readonly cwd: string
}

/** The hook's answer: an allow (optionally with the rewritten tool input) or a deny with its reason. */
type HookVerdict =
  | { readonly decision: "allow"; readonly updatedInput?: Record<string, unknown> }
  | { readonly decision: "deny"; readonly reason: string }

const ALLOW: HookVerdict = { decision: "allow" }

/** A deny whose reason carries the refusal prefix, as every host refusal does. */
function refuse(reason: string): HookVerdict {
  return { decision: "deny", reason: asRefusal(reason) }
}

/** A path a file tool reaches: absolute, and as the call names it for refusals. */
interface PathLocation {
  readonly absolute: string
  readonly path: string
}

/** The input fields a file tool may act on: a file, a notebook, or a search's root. */
const PATH_FIELDS = ["file_path", "notebook_path", "path"] as const

/**
 * Every path field the call names, as the call names it. A search that names none searches its working
 * directory; any other call with no path, or a path field that is not a non-empty string, is refused.
 */
function pathArguments(toolName: string, input: Record<string, unknown>, cwd: string): string[] {
  const named: string[] = []
  for (const field of PATH_FIELDS) {
    const candidate = input[field]
    if (candidate !== undefined) {
      if (typeof candidate !== "string" || candidate.length === 0) {
        throw new Error(asRefusal(`${toolName} call names no path`))
      }
      named.push(candidate)
    }
  }
  if (named.length === 0) {
    if (toolName === GREP_TOOL || toolName === GLOB_TOOL) {
      return [cwd]
    }
    throw new Error(asRefusal(`${toolName} call names no path`))
  }
  return named
}

/** The most plain patterns one Glob pattern's brace alternatives may stand for; more is refused, never judged in part. */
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

/**
 * The names a rule's resource is matched against: a path inside the root by its absolute and root-relative
 * forms, else the blanket candidate `*`, since a path outside the root has no root-relative name.
 */
function ruleCandidates(target: string, root: string): string[] {
  if (!inPathTree(target, root)) {
    return ["*"]
  }
  return [target, relative(root, target) || "."]
}

/**
 * The refusal a checkout-only role gets for a path outside its checkout and readable trees. A role with no
 * confinement has no recorded checkout, so nothing is inside one and the refusal names none.
 */
function checkoutOnlyPathRefusal(path: string, confinement: RoleRulesFile["confinement"]): string {
  if (confinement === null) {
    return `${path} is outside your checkout, and this role has no recorded checkout to read from; work from your packet and the files in it`
  }
  return outsideCheckoutRefusal(path, confinement)
}

/**
 * Judges one path a file tool reaches: protected state first, then the write-confinement refusals, then the
 * rules. The rules match a path inside the role's checkout by its checkout-relative name, so a leading `**`
 * cannot reach outside the checkout; a path outside it is covered only by a blanket rule. The role's own
 * checkout may sit inside protected state (a planning worktree does), so protected state that encloses the
 * checkout stays reachable from it; protected state nested inside the checkout never is.
 */
async function judgePath(
  input: HookInput,
  file: RoleRulesFile,
  action: string,
  { absolute, path }: PathLocation,
): Promise<HookVerdict> {
  const target = await canonicalPath(absolute)
  const protectedPaths = await Promise.all(file.protectedPaths.map((p) => canonicalPath(p)))
  const checkout = file.confinement?.checkout
  const ownCheckout = checkout !== undefined && inPathTree(target, checkout)
  const encloses = (protectedPath: string): boolean =>
    ownCheckout && checkout !== undefined && inPathTree(checkout, protectedPath)
  if (
    protectedPaths.some(
      (protectedPath) => inPathTree(target, protectedPath) && !encloses(protectedPath),
    )
  ) {
    return refuse(`${path} holds role state and is not reachable from this role`)
  }
  // A search of a tree that holds role state would read the state through the search itself.
  if (protectedPaths.some((protectedPath) => inPathTree(protectedPath, target))) {
    return refuse(`${path} contains role state and is not searchable from this role`)
  }
  // A checkout-only role reaches nothing outside its own checkout but reads its readable trees.
  const readable = action !== "edit" && (await inReadableTree(target, processEnvironment))
  if (confinesToCheckout(file.rules) && !ownCheckout && !readable) {
    return refuse(checkoutOnlyPathRefusal(path, file.confinement))
  }
  // An edit of a role with no confinement has no checkout to write under, so it is refused, as Bash is.
  if (action === "edit") {
    if (file.confinement === null) {
      return refuse(`${path} has no confinement for this role, so it cannot be edited`)
    }
    if (!inPathTree(target, file.confinement.checkout)) {
      return refuse(confinementRefusal(path, file.confinement))
    }
    // A main working tree's checkout holds the shared Git directory, which Bash writes through that checkout
    // (bashWritesSharedGit) while edits never do; a linked worktree's own Git directory lies outside its
    // checkout, so the check above already refuses it.
    if (inPathTree(target, file.confinement.commonDirectory)) {
      return refuse(sharedGitRefusal(path, file.confinement))
    }
  }
  const root = checkout ?? (await canonicalPath(input.cwd))
  if (ruleVerdict(file.rules, action, ruleCandidates(target, root)) === "deny") {
    return refuse(`${input.toolName} on ${path} is not allowed for this role`)
  }
  return ALLOW
}

/**
 * Judges a Glob call's searched path: the search as a search, then each plain pattern its brace alternatives
 * stand for, by the static prefix of that pattern as a path of its own. A pattern whose expansion climbs out
 * of the searched path ('..') or lands outside it is refused by name, so no alternative reaches state the search misses.
 */
async function judgeGlob(
  input: HookInput,
  file: RoleRulesFile,
  location: PathLocation,
): Promise<HookVerdict> {
  const { absolute: base, path } = location
  const searched = await judgePath(input, file, "glob", location)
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
    expansions.map((plain) => judgeExpansion(input, file, { base, path, plain, escapes })),
  )
  return verdicts.find((verdict) => verdict.decision === "deny") ?? ALLOW
}

/** The searched path and the refusal an expansion that escapes it carries. */
interface GlobExpansion {
  readonly base: string
  readonly path: string
  readonly plain: string
  readonly escapes: HookVerdict
}

/** Judges one plain pattern of a Glob: it may not climb with '..', and its static prefix must pass the rules. */
async function judgeExpansion(
  input: HookInput,
  file: RoleRulesFile,
  { base, path, plain, escapes }: GlobExpansion,
): Promise<HookVerdict> {
  if (plain.split("/").includes("..")) {
    return escapes
  }
  const prefix = staticPrefix(plain)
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
 * Judges a read, search or edit of the file tools on every path field the call names; a Glob is also judged
 * on its pattern. Two different paths in one call must both lie inside the role's checkout, since the tool may
 * act on either one, so one that does not is refused before any of them is judged.
 */
async function decideFileUse(
  input: HookInput,
  file: RoleRulesFile,
  action: string,
): Promise<HookVerdict> {
  const locations = pathArguments(input.toolName, input.toolInput, input.cwd).map((path) => ({
    absolute: resolve(input.cwd, path),
    path,
  }))
  if (new Set(locations.map((location) => location.absolute)).size > 1) {
    const root = await canonicalPath(file.confinement?.checkout ?? input.cwd)
    const placed = await Promise.all(
      locations.map(async (location) => ({
        location,
        inside: inPathTree(await canonicalPath(location.absolute), root),
      })),
    )
    const outside = placed.find((entry) => !entry.inside)
    if (outside !== undefined) {
      return refuse(
        `${input.toolName} names two paths and ${outside.location.path} is outside this role's checkout`,
      )
    }
  }
  const verdicts = await Promise.all(
    locations.map((location) => judgeLocation(input, file, action, location)),
  )
  return verdicts.find((verdict) => verdict.decision === "deny") ?? ALLOW
}

/** Judges one path a file tool names: a Glob by its search and pattern, any other call as its action. */
function judgeLocation(
  input: HookInput,
  file: RoleRulesFile,
  action: string,
  location: PathLocation,
): Promise<HookVerdict> {
  if (input.toolName === GLOB_TOOL) {
    return judgeGlob(input, file, location)
  }
  return judgePath(input, file, action, location)
}

export type { HookInput, HookVerdict }
export { ALLOW, decideFileUse, MAX_GLOB_EXPANSIONS, refuse }
