/**
 * The role hook's judgement of file tools (Read, Grep, Glob, Edit, Write, NotebookEdit): protected state,
 * then the rules, then write confinement. A Glob is judged on its search path and on its pattern's static
 * prefix, so a pattern cannot name state the search path does not.
 */

import { relative, resolve } from "node:path"
import { asRefusal } from "../errorMessage.ts"
import { canonicalPath } from "../fsPath.ts"
import { inPathTree } from "../planPaths.ts"
import { confinedWriteAllowed, confinementRefusal } from "../roleConfinement.ts"
import { type RoleRulesFile, ruleVerdict } from "./roleRules.ts"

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

/**
 * The path a file tool names: file_path or notebook_path, else for a search (Grep, Glob) its
 * optional path, which defaults to the working directory.
 */
function pathArgument(toolName: string, input: Record<string, unknown>, cwd: string): string {
  let candidate = input.file_path ?? input.notebook_path
  if (candidate === undefined && (toolName === "Grep" || toolName === "Glob")) {
    candidate = input.path ?? cwd
  }
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new Error(asRefusal(`${toolName} call names no path`))
  }
  return candidate
}

/** A glob segment holding any wildcard metacharacter; the segments before the first such one are static. */
const GLOB_WILDCARD = /[*?[\]{}]/

/** The literal leading path of a glob pattern. An absolute pattern with no static segment is the filesystem root. */
function staticPrefix(pattern: string): string {
  const fixed: string[] = []
  for (const segment of pattern.split("/")) {
    if (GLOB_WILDCARD.test(segment)) {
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
 * Judges one path a file tool reaches: protected state first, then the rules, then write confinement.
 * The role's own checkout may sit inside protected state (a planning worktree does), so protected state
 * that encloses the checkout stays reachable from it; protected state nested inside the checkout never is.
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
  const root = checkout ?? (await canonicalPath(input.cwd))
  const candidates = [target]
  if (inPathTree(target, root)) {
    candidates.push(relative(root, target) || ".")
  }
  if (ruleVerdict(file.rules, action, candidates) === "deny") {
    return refuse(`${input.toolName} on ${path} is not allowed for this role`)
  }
  if (
    action === "edit" &&
    file.confinement !== null &&
    !(await confinedWriteAllowed(target, input.cwd, file.confinement))
  ) {
    return refuse(confinementRefusal(path, file.confinement))
  }
  return ALLOW
}

/**
 * Judges a Glob call: its search path as a search, and its pattern's static prefix as a path of its own.
 * A prefix that climbs out of the searched path is refused by name.
 */
async function judgeGlob(input: HookInput, file: RoleRulesFile): Promise<HookVerdict> {
  const path = pathArgument(input.toolName, input.toolInput, input.cwd)
  const base = resolve(input.cwd, path)
  const searched = await judgePath(input, file, "glob", { absolute: base, path })
  if (searched.decision === "deny") {
    return searched
  }
  const { pattern } = input.toolInput
  if (typeof pattern !== "string" || pattern.length === 0) {
    return refuse("Glob call names no pattern")
  }
  const prefix = staticPrefix(pattern)
  const absolute = resolve(base, prefix)
  const prefixed = await judgePath(input, file, "glob", { absolute, path: prefix || path })
  if (prefixed.decision === "deny") {
    return prefixed
  }
  if (!inPathTree(await canonicalPath(absolute), await canonicalPath(base))) {
    return refuse(`Glob pattern ${pattern} escapes the searched path ${path}`)
  }
  return ALLOW
}

/** Judges a read, search or edit of the file tools; a Glob is also judged on its pattern. */
function decideFileUse(
  input: HookInput,
  file: RoleRulesFile,
  action: string,
): Promise<HookVerdict> {
  if (input.toolName === "Glob") {
    return judgeGlob(input, file)
  }
  const path = pathArgument(input.toolName, input.toolInput, input.cwd)
  return judgePath(input, file, action, { absolute: resolve(input.cwd, path), path })
}

export type { HookInput, HookVerdict }
export { ALLOW, decideFileUse, refuse }
