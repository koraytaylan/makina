/**
 * The role hook's judgement of file tools (Read, Grep, Glob, Edit, Write, NotebookEdit): protected state,
 * then the write-confinement refusals (outside the checkout, Git's configuration, host configuration), then the
 * rules. A Glob is judged on its search path and on its
 * pattern's static prefix, so a pattern cannot name state the search path does not. An allowed call is answered
 * with the absolute paths that were judged in place of its own, so the tool acts on those; the one reading a tool
 * still has of such a path, the other name Read opens for a missing screenshot, is judged with it. The path the
 * system would open for each name as the call gives it is judged as well, so nothing rests on that answer alone.
 */

import { resolve } from "node:path"
import { asRefusal } from "@makina/core/errorMessage.ts"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import { namedPathTargets } from "@makina/core/roleConfinement.ts"
import { judgeGlob } from "./roleFileGlob.ts"
import { alternateReadPath, judgePath, unpinnedDefect } from "./roleFilePaths.ts"
import { type HookInput, type HookVerdict, type PathLocation, refuse } from "./roleFileVerdict.ts"
import type { RoleRulesFile } from "./roleRules.ts"
import { GLOB_TOOL, GREP_TOOL, READ_TOOL } from "./roleToolNames.ts"

/** The input fields a file tool may act on: a file, a notebook, or a search's root. */
const PATH_FIELDS = ["file_path", "notebook_path", "path"] as const
/** The field a search names its root in. */
const SEARCH_ROOT_FIELD = "path"
/** The Unicode form a path is held in, so a tool that composes a path before it opens it opens the held one. */
const COMPOSED_FORM = "NFC"

/** One path field of a call, and the path as the call names it. */
interface NamedPath {
  readonly field: string
  readonly path: string
}

/** A named path with the path its tool is held to and every reading of the name that is judged. */
interface HeldPath extends NamedPath {
  /** The normalized absolute path in Unicode's composed form, which an allowed call carries in place of `path`. */
  readonly held: string
  /** `held`, each other place the system may open the name as the call gives it, and the tool's own other name for it. */
  readonly readings: readonly string[]
}

/**
 * Every path field the call names, as the call names it. A search that names no root searches its working
 * directory, whatever other field it names; any other call with no path, or a path field that is not a non-empty
 * string, is refused.
 */
function pathArguments(toolName: string, input: Record<string, unknown>, cwd: string): NamedPath[] {
  const named: NamedPath[] = []
  for (const field of PATH_FIELDS) {
    const candidate = input[field]
    if (candidate !== undefined) {
      if (typeof candidate !== "string" || candidate.length === 0) {
        throw new Error(asRefusal(`${toolName} call names no path`))
      }
      named.push({ field, path: candidate })
    }
  }
  const searches = toolName === GREP_TOOL || toolName === GLOB_TOOL
  if (searches && input[SEARCH_ROOT_FIELD] === undefined) {
    named.push({ field: SEARCH_ROOT_FIELD, path: cwd })
  }
  if (named.length === 0) {
    throw new Error(asRefusal(`${toolName} call names no path`))
  }
  return named
}

/** The refusal of a path a tool could read as another path than the one the hook judges, or undefined for any other. */
function unpinnedRefusal(
  toolName: string,
  cwd: string,
  { path }: NamedPath,
): HookVerdict | undefined {
  const defect = unpinnedDefect(path, cwd)
  if (defect === undefined) {
    return undefined
  }
  return refuse(
    `${toolName} path ${JSON.stringify(path)} ${defect}, so a tool could read it as another path than the one judged; name it by its exact path, starting with ./ or /`,
  )
}

/**
 * The path a tool is held to for one named path, and the readings of that name to judge: the held path, each
 * place the system may open the name as the call gives it ({@link namedPathTargets}), where a `..` after a link
 * steps from the link's target, and for Read the other path it opens when the held one names no file
 * ({@link alternateReadPath}).
 */
async function heldPath(
  toolName: string,
  cwd: string,
  { field, path }: NamedPath,
): Promise<HeldPath> {
  const held = resolve(cwd, path).normalize(COMPOSED_FORM)
  const readings = new Set([held, ...(await namedPathTargets(path, cwd))])
  if (toolName === READ_TOOL) {
    const alternate = alternateReadPath(held)
    if (alternate !== undefined) {
      readings.add(alternate)
    }
  }
  return { field, path, held, readings: [...readings] }
}

/** Judges one path a file tool names: a Glob by its search and pattern, any other call as its action. */
function judgeLocation(
  input: HookInput,
  file: RoleRulesFile & { readonly canonicalProtected?: readonly string[] },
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
 * on its pattern. Each path is judged as a normalized absolute path in Unicode's composed form, and an allowed call
 * carries those paths in place of its own, so the tool opens what was judged whether or not it expands, trims or
 * composes a path itself; a path no rewrite holds to one reading is refused first. The path the system opens for
 * a name as the call gives it is judged too, and a refusal of either reading refuses the call, so a tool that
 * took the name unchanged would still open only what was judged. Two different paths in one call must both lie
 * inside the role's checkout in every reading, since the tool may act on either one, so one that does not is
 * refused before any of them is judged.
 */
export async function decideFileUse(
  input: HookInput,
  file: RoleRulesFile,
  action: string,
): Promise<HookVerdict> {
  const named = pathArguments(input.toolName, input.toolInput, input.cwd)
  const unpinned = named
    .map((path) => unpinnedRefusal(input.toolName, input.cwd, path))
    .find((refusal) => refusal !== undefined)
  if (unpinned !== undefined) {
    return unpinned
  }
  const held = await Promise.all(named.map((path) => heldPath(input.toolName, input.cwd, path)))
  const locations: PathLocation[] = held.flatMap(({ path, readings }) =>
    readings.map((absolute) => ({ absolute, path })),
  )
  if (new Set(held.map((path) => path.held)).size > 1) {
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
  const canonicalProtected = await Promise.all(file.protectedPaths.map((p) => canonicalPath(p)))
  const judgedFile = { ...file, canonicalProtected }
  const verdicts = await Promise.all(
    locations.map((location) => judgeLocation(input, judgedFile, action, location)),
  )
  const denied = verdicts.find((verdict) => verdict.decision === "deny")
  if (denied !== undefined) {
    return denied
  }
  return {
    decision: "allow",
    updatedInput: {
      ...input.toolInput,
      ...Object.fromEntries(held.map((path) => [path.field, path.held])),
    },
  }
}
