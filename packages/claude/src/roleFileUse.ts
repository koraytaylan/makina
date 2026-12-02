/**
 * The role hook's judgement of file tools (Read, Grep, Glob, Edit, Write, NotebookEdit): protected state,
 * then the write-confinement refusals, then the rules. A Glob is judged on its search path and on its
 * pattern's static prefix, so a pattern cannot name state the search path does not.
 */

import { resolve } from "node:path"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { judgeGlob } from "./roleFileGlob.ts"
import { judgePath } from "./roleFilePaths.ts"
import {
  ALLOW,
  type HookInput,
  type HookVerdict,
  type PathLocation,
  refuse,
} from "./roleFileVerdict.ts"
import { GLOB_TOOL, GREP_TOOL, type RoleRulesFile } from "./roleRules.ts"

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

/**
 * Judges a read, search or edit of the file tools on every path field the call names; a Glob is also judged
 * on its pattern. Two different paths in one call must both lie inside the role's checkout, since the tool may
 * act on either one, so one that does not is refused before any of them is judged.
 */
export async function decideFileUse(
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
