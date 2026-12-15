import { basename, relative, resolve } from "node:path"
import { canonicalPath } from "@makina/core/fsCanonicalPath.ts"
import { hostConfigurationRefusal } from "@makina/core/hostConfigurationPaths.ts"
import { inPathTree } from "@makina/core/planPaths.ts"
import {
  confinesToCheckout,
  inReadableTree,
  outsideCheckoutRefusal,
} from "@makina/core/roleCheckoutOnly.ts"
import {
  confinementRefusal,
  gitConfigurationRefusal,
  sharedGitRefusal,
} from "@makina/core/roleConfinement.ts"
import {
  ALLOW,
  type HookInput,
  type HookVerdict,
  type PathLocation,
  refuse,
} from "./roleFileVerdict.ts"
import { type RoleRulesFile, ruleVerdict } from "./roleRules.ts"

/** The byte that ends a path for the system, whatever follows it in the text. */
const NUL_CHARACTER = "\0"
/** The leading character Claude Code's file tools read as the home directory. */
const HOME_SHORTHAND = "~"
/** The narrow no-break space macOS writes before AM or PM in a screenshot's name on some systems. */
const NARROW_SPACE = "\u202f"
/** A screenshot's file name, as Claude Code's Read knows it: a space of either kind, AM or PM, and `.png`. */
const SCREENSHOT_NAME = /^.+(?<space>[ \u202f])(?<period>AM|PM)\.png$/u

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
 * The refusal the write confinement gives an edit of `target`, the canonical path of the `path` a call names, or
 * undefined when the edit may go on to the rules. A role with no confinement has no checkout to write under,
 * so its edit is refused, as its Bash is. A confined role edits only inside its checkout, and there neither a
 * file that decides which Git configuration is read (gitConfigurationRefusal: a linked checkout's `.git` entry)
 * nor host configuration (hostConfigurationRefusal). A main working tree's checkout holds the shared Git
 * directory, which Bash writes through that checkout (bashWritesSharedGit) while edits never do; a linked
 * worktree's own Git directory lies outside its checkout, so the first check already refuses it.
 */
function editRefusal(
  path: string,
  target: string,
  confinement: RoleRulesFile["confinement"],
): string | undefined {
  if (confinement === null) {
    return `${path} has no confinement for this role, so it cannot be edited`
  }
  if (!inPathTree(target, confinement.checkout)) {
    return confinementRefusal(path, confinement)
  }
  if (inPathTree(target, confinement.commonDirectory)) {
    return sharedGitRefusal(path, confinement)
  }
  return (
    gitConfigurationRefusal(path, [target], confinement) ??
    hostConfigurationRefusal(path, [target], confinement.checkout)
  )
}

type JudgedRulesFile = RoleRulesFile & { readonly canonicalProtected?: readonly string[] }

/**
 * What lets a tool read a path text, named against `cwd`, as another path than `path.resolve` gives the hook to
 * judge, or undefined when the text has one reading. Claude Code's file tools take a leading `~` for the home
 * directory and drop the white space around a path, also around the absolute path an allowed call is held to,
 * and a NUL ends a path where the system reads it.
 */
export function unpinnedDefect(text: string, cwd: string): string | undefined {
  if (text.includes(NUL_CHARACTER)) {
    return "holds a NUL byte"
  }
  if (text !== text.trim()) {
    return "starts or ends with white space"
  }
  if (text.startsWith(HOME_SHORTHAND)) {
    return "starts with ~"
  }
  const absolute = resolve(cwd, text)
  if (absolute !== absolute.trim()) {
    return "ends with white space once its . and .. segments are taken"
  }
  return undefined
}

/**
 * The other path Claude Code's Read opens when `path` names no file, or undefined for a path it reads one way.
 * A screenshot's name is tried again with its other space, plain or narrow, and the swap is made as Read makes
 * it: at the first place the whole path holds the name's ending, which a directory above the file may hold too.
 */
export function alternateReadPath(path: string): string | undefined {
  const { space, period } = SCREENSHOT_NAME.exec(basename(path))?.groups ?? {}
  if (space === undefined || period === undefined) {
    return undefined
  }
  let other = " "
  if (space === other) {
    other = NARROW_SPACE
  }
  return path.replace(`${space}${period}.png`, `${other}${period}.png`)
}

/**
 * Judges one path a file tool reaches: protected state first, then the write-confinement refusals, then the
 * rules. The rules match a path inside the role's checkout by its checkout-relative name, so a leading `**`
 * cannot reach outside the checkout; a path outside it is covered only by a blanket rule. The role's own
 * checkout may sit inside protected state (a planning worktree does), so protected state that encloses the
 * checkout stays reachable from it; protected state nested inside the checkout never is.
 */
export async function judgePath(
  input: HookInput,
  file: JudgedRulesFile,
  action: string,
  { absolute, path }: PathLocation,
): Promise<HookVerdict> {
  const target = await canonicalPath(absolute)
  const protectedPaths =
    file.canonicalProtected ?? (await Promise.all(file.protectedPaths.map((p) => canonicalPath(p))))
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
  const readable = action !== "edit" && (await inReadableTree(target, file.environment))
  if (confinesToCheckout(file.rules) && !ownCheckout && !readable) {
    return refuse(checkoutOnlyPathRefusal(path, file.confinement))
  }
  if (action === "edit") {
    const refusal = editRefusal(path, target, file.confinement)
    if (refusal !== undefined) {
      return refuse(refusal)
    }
  }
  const root = checkout ?? (await canonicalPath(input.cwd))
  if (ruleVerdict(file.rules, action, ruleCandidates(target, root)) === "deny") {
    return refuse(`${input.toolName} on ${path} is not allowed for this role`)
  }
  return ALLOW
}
