import { relative } from "node:path"
import { env as processEnvironment } from "node:process"
import { canonicalPath } from "../fsCanonicalPath.ts"
import { inPathTree } from "../planPaths.ts"
import { confinesToCheckout, inReadableTree, outsideCheckoutRefusal } from "../roleCheckoutOnly.ts"
import { confinementRefusal, sharedGitRefusal } from "../roleConfinement.ts"
import {
  ALLOW,
  type HookInput,
  type HookVerdict,
  type PathLocation,
  refuse,
} from "./roleFileVerdict.ts"
import { type RoleRulesFile, ruleVerdict } from "./roleRules.ts"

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
export async function judgePath(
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
